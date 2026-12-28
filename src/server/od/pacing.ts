/**
 * Request pacing per Open Dental customer key, shared by every lane, office
 * and process. Open Dental throttles by CustomerKey: one request per five
 * seconds with ApiReadAll only, one per second with any other permission, and
 * 429 + Retry-After when too many requests are queued.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "@/server/sync/store";

/** Lower runs first when several lanes wait for the same key. */
export const LANE = { cutoff: 0, report: 1, sync: 2 } as const;

/** Longest wait inside one request; a longer cooldown fails it for a later retry. */
export const MAX_PACE_WAIT_MS = 15 * 60_000;
const MAX_COOLDOWN_MS = 24 * 3600_000;

/** One-way identity of a customer key, safe for coordination rows. */
export const paceKey = (customerKey: string) =>
  createHash("sha256")
    .update(`od-pace:${customerKey}`)
    .digest("hex")
    .slice(0, 32);

export type PaceStore = {
  /** Take the next slot; returns ms until it, or null when a cooldown exceeds maxWaitMs. */
  reserve(
    key: string,
    intervalMs: number,
    maxWaitMs: number,
  ): Promise<number | null>;
  /** Ms left of the key's cooldown (0 when none). */
  cooldownLeft(key: string): Promise<number>;
  /** Extend the key's cooldown; never shortens one. */
  cooldown(key: string, ms: number): Promise<void>;
};

export function memoryPaceStore(now: () => number = Date.now): PaceStore {
  const next = new Map<string, number>();
  const cool = new Map<string, number>();
  return {
    async reserve(key, intervalMs, maxWaitMs) {
      const t = now();
      const until = cool.get(key) ?? 0;
      if (until - t > maxWaitMs) return null;
      const slot = Math.max(t, next.get(key) ?? 0, until);
      next.set(key, slot + intervalMs);
      return slot - t;
    },
    async cooldownLeft(key) {
      return Math.max(0, (cool.get(key) ?? 0) - now());
    },
    async cooldown(key, ms) {
      const until = now() + Math.min(ms, MAX_COOLDOWN_MS);
      cool.set(key, Math.max(cool.get(key) ?? 0, until));
    },
  };
}

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

/** Slots and cooldowns in Postgres, timed by the database clock. */
export function dbPaceStore(db: Db): PaceStore {
  return {
    async reserve(key, intervalMs, maxWaitMs) {
      const step = sql`make_interval(secs => ${intervalMs / 1000}::double precision)`;
      const r = await db.execute(sql`
        INSERT INTO od_request_pace AS p (key_hash, next_at) VALUES (${key}, clock_timestamp() + ${step})
        ON CONFLICT (key_hash) DO UPDATE SET
          next_at = GREATEST(p.next_at, clock_timestamp(), COALESCE(p.cooldown_until, '-infinity'::timestamptz)) + ${step}
        WHERE COALESCE(p.cooldown_until, '-infinity'::timestamptz)
          <= clock_timestamp() + make_interval(secs => ${maxWaitMs / 1000}::double precision)
        RETURNING (EXTRACT(EPOCH FROM (p.next_at - ${step} - clock_timestamp())) * 1000)::double precision AS wait`);
      const row = rowsOf<{ wait: number | string }>(r)[0];
      return row ? Math.max(0, Number(row.wait)) : null;
    },
    async cooldownLeft(key) {
      const r = await db.execute(sql`
        SELECT (EXTRACT(EPOCH FROM (cooldown_until - clock_timestamp())) * 1000)::double precision AS ms
        FROM od_request_pace WHERE key_hash = ${key} AND cooldown_until > clock_timestamp()`);
      return Math.max(0, Number(rowsOf<{ ms: number }>(r)[0]?.ms ?? 0));
    },
    async cooldown(key, ms) {
      const until = sql`clock_timestamp() + make_interval(secs => ${Math.min(ms, MAX_COOLDOWN_MS) / 1000}::double precision)`;
      await db.execute(sql`
        INSERT INTO od_request_pace AS p (key_hash, next_at, cooldown_until) VALUES (${key}, clock_timestamp(), ${until})
        ON CONFLICT (key_hash) DO UPDATE SET cooldown_until = GREATEST(p.cooldown_until, EXCLUDED.cooldown_until)`);
    },
  };
}

type Waiter = { lane: number; grant: () => void };

/**
 * One waiter per key at a time in this process, most urgent lane first. Slots
 * are taken only at the front, so a long sync never books slots ahead of a cutoff.
 */
class Gate {
  private busy = false;
  private waiters: Waiter[] = [];

  async enter(
    lane: number,
    signal: AbortSignal | undefined,
    abort: () => Error,
  ) {
    if (signal?.aborted) throw abort();
    if (!this.busy) this.busy = true;
    else
      await new Promise<void>((resolve, reject) => {
        const w: Waiter = {
          lane,
          grant: () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          },
        };
        const onAbort = () => {
          this.waiters = this.waiters.filter((x) => x !== w);
          reject(abort());
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        const at = this.waiters.findIndex((x) => x.lane > lane);
        if (at < 0) this.waiters.push(w);
        else this.waiters.splice(at, 0, w);
      });
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const w = this.waiters.shift();
      if (w) w.grant();
      else this.busy = false;
    };
  }
}

const gates = new Map<string, Gate>();
export function paceGate(key: string): Gate {
  let g = gates.get(key);
  if (!g) {
    g = new Gate();
    gates.set(key, g);
  }
  return g;
}

export type Pacer = { store: PaceStore; intervalMs: number };

const localStore = memoryPaceStore();

/** Unthrottled local endpoints (interval 0) keep cooldowns in this process only. */
export const pacerFor = (db: Db, intervalSec: number): Pacer => ({
  store: intervalSec > 0 ? dbPaceStore(db) : localStore,
  intervalMs: intervalSec * 1000,
});

/** Retry-After as milliseconds: delta-seconds or an HTTP-date. Null when absent or invalid. */
export function parseRetryAfter(
  value: string | null,
  nowMs: number,
): number | null {
  const v = value?.trim();
  if (!v) return null;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  if (!/^[A-Za-z]{3,9},? .*\d{2}:\d{2}:\d{2}/.test(v)) return null;
  const t = Date.parse(/GMT$/.test(v) ? v : `${v} GMT`);
  return Number.isNaN(t) ? null : Math.max(0, t - nowMs);
}

/** Exponential backoff with jitter (50–100%), bounded by capMs. */
export const backoffMs = (
  baseMs: number,
  attempt: number,
  random: () => number,
  capMs = 60_000,
) => Math.min(capMs, baseMs * 2 ** (attempt - 1)) * (0.5 + random() / 2);
