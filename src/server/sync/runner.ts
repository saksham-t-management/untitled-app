import type { Office } from "@/lib/offices";
import type { SyncSettings } from "@/lib/syncSettings";
import { OdClient, type FetchLike } from "@/server/od/client";
import {
  runFullSync,
  runIncrementalSync,
  type SyncResult,
} from "@/server/sync/engine";
import { randomUUID } from "node:crypto";
import { databaseProblem, safeMessage } from "@/server/db/problem";
import { LANE, pacerFor } from "@/server/od/pacing";
import {
  type JobRow,
  type Queue,
  PRIORITY,
  type SyncMode,
} from "@/server/sync/queue";
import type { SyncStore } from "@/server/sync/store";
import { sql } from "drizzle-orm";

export type RunnerDeps = {
  store: SyncStore;
  queue: Queue;
  offices: Office[];
  settings: SyncSettings;
  tz: string;
  fetch?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  workerId: string;
  log?: (msg: string) => void;
  /** Called after a snapshot is published (queues report upkeep). */
  onPublished?: (office: string) => Promise<void>;
};

type State = {
  office: string;
  last_success_at: string | null;
  last_full_at: string | null;
  last_attempt_at: string | null;
  last_error_at: string | null;
  last_error: string | null;
  verified_at: string | null;
};

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export async function syncStates(
  deps: Pick<RunnerDeps, "store">,
): Promise<Map<string, State>> {
  const r = await deps.store.db.execute(sql`SELECT * FROM od_sync_state`);
  return new Map(rowsOf<State>(r).map((s) => [s.office, s]));
}

/** When each office is next due and in which mode. */
export function dueInfo(
  s: State | undefined,
  settings: SyncSettings,
  now: Date,
) {
  const t = (v: string | null | undefined) =>
    v ? new Date(v).getTime() : null;
  const inc = settings.intervalMin * 60000;
  const full = settings.fullIntervalHours * 3600000;
  const lastSuccess = t(s?.last_success_at);
  const lastFull = t(s?.last_full_at);
  const lastErr = t(s?.last_error_at);
  // After a failure, wait one interval before the scheduler tries again.
  const failGate =
    lastErr && (!lastSuccess || lastErr > lastSuccess) ? lastErr + inc : 0;
  const fullDue = lastFull === null ? 0 : lastFull + full;
  const incDue = lastSuccess === null ? 0 : lastSuccess + inc;
  const mode: SyncMode =
    fullDue <= Math.max(incDue, now.getTime()) ? "full" : "incremental";
  const nextDue = Math.max(Math.min(fullDue, incDue), failGate);
  return { mode, nextDue: new Date(nextDue), due: nextDue <= now.getTime() };
}

/** Scheduled enqueue: configured offices only; missed schedules catch up once. */
export async function scheduleDue(deps: RunnerDeps) {
  const now = (deps.now ?? (() => new Date()))();
  const states = await syncStates(deps);
  const active = new Set((await deps.queue.active()).map((j) => j.office));
  const queued: string[] = [];
  for (const o of deps.offices) {
    if (o.status !== "configured" || active.has(o.slug)) continue;
    const d = dueInfo(states.get(o.slug), deps.settings, now);
    if (!d.due) continue;
    await deps.queue.enqueue(
      o.slug,
      d.mode,
      PRIORITY.scheduled,
      deps.settings.jobMaxAttempts,
      "schedule",
    );
    queued.push(o.slug);
  }
  return queued;
}

async function runJob(
  deps: RunnerDeps,
  office: Office,
  mode: SyncMode,
  signal: AbortSignal,
  lease: { jobId: number; workerId: string },
  /** Throws once the lease is gone: a new pull would fail the new owner's. */
  assertHeld: () => Promise<void>,
): Promise<SyncResult> {
  if (!office.credentials) throw new Error("Office has no credentials");
  const client = new OdClient({
    office: office.slug,
    developerKey: office.credentials.developerKey,
    customerKey: office.credentials.customerKey,
    baseUrl: deps.settings.baseUrl,
    fetch: deps.fetch,
    timeoutMs: deps.settings.odTimeoutMs,
    retries: deps.settings.odRetries,
    concurrency: deps.settings.odConcurrency,
    pageLimit: deps.settings.odPageLimit,
    signal,
    pacer: pacerFor(deps.store.db, deps.settings.odIntervalSec),
    lane: LANE.sync,
  });
  const ctx = {
    office: office.slug,
    client,
    store: deps.store,
    settings: deps.settings,
    tz: deps.tz,
    now: deps.now,
    signal,
    lease,
    sleep: deps.sleep,
    log: deps.log,
  };
  let resolved = mode;
  if (mode === "auto") {
    const now = (deps.now ?? (() => new Date()))();
    const st = (await syncStates(deps)).get(office.slug);
    const live = await deps.store.live(office.slug);
    resolved = !live ? "full" : dueInfo(st, deps.settings, now).mode;
  }
  await assertHeld();
  await deps.store.markAttempt(office.slug, resolved);
  let res =
    resolved === "full"
      ? await runFullSync(ctx)
      : await runIncrementalSync(ctx);
  if (
    res.status !== "published" &&
    res.status !== "stale" &&
    res.needsFull &&
    resolved === "incremental"
  ) {
    deps.log?.(
      `[sync] ${office.slug}: incremental needs a full rebuild; running full`,
    );
    await assertHeld();
    await deps.store.markAttempt(office.slug, "full");
    res = await runFullSync(ctx);
  }
  return res;
}

type DrainResult = { office: string | null; status: string };

async function runClaimed(
  deps: RunnerDeps,
  job: JobRow,
  owner: string,
): Promise<DrainResult> {
  const { leaseSec } = deps.settings;
  const office = deps.offices.find((o) => o.slug === job.office);
  if (!office || office.status !== "configured") {
    await deps.queue.fail(job.id, owner, "Office is not configured", false, 0);
    return { office: job.office, status: "skipped" };
  }
  const ctrl = new AbortController();
  const held = async () => {
    const ok =
      !ctrl.signal.aborted &&
      (await deps.queue.heartbeat(job.id, owner, leaseSec));
    if (!ok) ctrl.abort();
    return ok;
  };
  let renewedAt = Date.now();
  const hb = setInterval(
    async () => {
      const at = Date.now();
      try {
        if (await held()) renewedAt = at;
      } catch {
        // A brief database error is not a lost lease until the lease runs out.
        if (Date.now() - renewedAt >= leaseSec * 1000) ctrl.abort();
      }
    },
    Math.max(1000, (leaseSec * 1000) / 3),
  );
  // The new owner's state is not ours to touch once the lease is gone.
  const deferred = async (e: unknown) => {
    const p = databaseProblem(e);
    if (!p) return false;
    deps.log?.(`[db] sync office=${office.slug} ${p.logLine}`);
    if (!p.shared) return false;
    await deps.queue.defer(job.id, owner, 60, p.message).catch(() => undefined);
    return true;
  };
  const lost = async () => !(await held().catch(() => false));
  try {
    const res = await runJob(
      deps,
      office,
      job.payload.mode ?? "auto",
      ctrl.signal,
      { jobId: job.id, workerId: owner },
      async () => {
        if (!(await held())) throw new Error("Sync lease lost");
      },
    );
    const summary = {
      status: res.status,
      mode: res.mode,
      generationId: res.generationId,
      findings: res.findings.length,
      error: res.error ?? null,
    };
    if (res.status === "published" || res.status === "stale") {
      await deps.store.markResult(office.slug, { ok: true, mode: res.mode });
      await deps.store
        .retention(office.slug, deps.settings.keepGenerations)
        .catch(() => undefined);
      await deps.queue.complete(job.id, owner, summary);
      if (res.status === "published")
        await deps.onPublished?.(office.slug).catch(() => undefined);
      return { office: office.slug, status: res.status };
    }
    if (res.database && (await deferred(res.database)))
      return { office: office.slug, status: "deferred" };
    if (await lost()) return { office: office.slug, status: "lost" };
    await deps.store.markResult(office.slug, {
      ok: false,
      error: res.error ?? res.status,
      verified: res.verified,
    });
    // Rejected pulls are deliberate decisions; don't hammer the API with retries.
    await deps.queue.fail(
      job.id,
      owner,
      res.error ?? res.status,
      res.status === "failed",
      300,
    );
    return { office: office.slug, status: res.status };
  } catch (e) {
    if (await deferred(e)) return { office: office.slug, status: "deferred" };
    if (await lost()) return { office: office.slug, status: "lost" };
    const msg = safeMessage(e);
    await deps.store
      .markResult(office.slug, { ok: false, error: msg })
      .catch(() => undefined);
    await deps.queue.fail(job.id, owner, msg, true, 300).catch(() => undefined);
    return { office: office.slug, status: "error" };
  } finally {
    clearInterval(hb);
  }
}

/**
 * Drain the queue with up to `officeConcurrency` offices at once. The database
 * claim enforces that limit across processes and overlapping drains; a lane
 * that finds no free place just ends. Results are in claim order.
 */
export async function drain(deps: RunnerDeps, maxJobs = 100) {
  const results: DrainResult[] = [];
  await deps.queue.recover();
  let started = 0;
  const lane = async () => {
    while (started < maxJobs) {
      started++;
      // Unique per claim, so a reclaimed job never matches its previous run.
      const owner = `${deps.workerId}#${randomUUID().slice(0, 8)}`;
      const job = await deps.queue.claim(
        owner,
        deps.settings.leaseSec,
        deps.settings.officeConcurrency,
      );
      if (!job) return;
      const result: DrainResult = { office: job.office, status: "running" };
      results.push(result);
      Object.assign(result, await runClaimed(deps, job, owner));
    }
  };
  const lanes = await Promise.allSettled(
    Array.from({ length: deps.settings.officeConcurrency }, lane),
  );
  const failed = lanes.find((l) => l.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
  return results;
}
