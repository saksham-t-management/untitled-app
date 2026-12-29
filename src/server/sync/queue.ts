import { sql } from "drizzle-orm";
import type { Db } from "@/server/sync/store";

export type SyncMode = "auto" | "full" | "incremental";

export type JobRow = {
  id: number;
  kind: string;
  office: string | null;
  status: string;
  payload: { mode?: SyncMode; reason?: string };
  attempts: number;
  max_attempts: number;
  priority: number;
  worker_id: string | null;
  lease_until: string | null;
  run_after: string;
  error: string | null;
};

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export const PRIORITY = { office: 0, overview: 10, scheduled: 100 } as const;
/**
 * Pulls that continue where they stopped. Workers of earlier versions only look
 * for 'sync' jobs, so one still running cannot take a pull and start it over.
 */
const KIND = "pull";
const LOCK_KEY = 727201;
/** Interruptions one job may survive; stops a pull that itself kills the worker. */
const MAX_INTERRUPTIONS = 50;

/**
 * Full pulls take hours, updates of an office that already has a snapshot take
 * minutes. Each kind has its own places, so neither waits for the other.
 */
const isFull = (t: "jobs" | "b") => {
  const j = sql.raw(t);
  return sql`(COALESCE(${j}.payload->>'mode', 'auto') = 'full'
  OR NOT EXISTS (SELECT 1 FROM od_live l WHERE l.office = ${j}.office))`;
};
const FULL_LAST = isFull("jobs");

export function createQueue(db: Db) {
  return {
    /**
     * Enqueue (deduplicated per office). An existing active job is promoted to
     * the higher priority / earlier run time, and a "full" request upgrades it.
     */
    async enqueue(
      office: string,
      mode: SyncMode,
      priority: number,
      maxAttempts: number,
      reason: string,
    ) {
      const r = await db.execute(sql`
        INSERT INTO jobs (kind, office, dedupe_key, status, payload, priority, max_attempts, run_after)
        VALUES (${KIND}, ${office}, ${`sync:${office}`}, 'queued',
          ${JSON.stringify({ mode, reason })}::jsonb, ${priority}, ${maxAttempts}, now())
        ON CONFLICT (dedupe_key) WHERE status IN ('queued', 'running') DO UPDATE SET
          priority = LEAST(jobs.priority, EXCLUDED.priority),
          run_after = CASE WHEN jobs.status = 'queued' THEN LEAST(jobs.run_after, now()) ELSE jobs.run_after END,
          payload = CASE WHEN jobs.status = 'queued' AND EXCLUDED.payload->>'mode' = 'full'
            THEN jsonb_set(jobs.payload, '{mode}', '"full"') ELSE jobs.payload END
        RETURNING id, status, (xmax = 0) AS inserted`);
      return rowsOf<{ id: number; status: string; inserted: boolean }>(r)[0];
    },

    /** Mark jobs failed that were interrupted again and again. */
    async recover() {
      const r = await db.execute(sql`
        UPDATE jobs SET status = 'failed', finished_at = now(),
          error = coalesce(error, '') || ' abandoned: interrupted too many times'
        WHERE kind = ${KIND} AND status = 'running' AND lease_until <= now()
          AND COALESCE((payload->>'interruptions')::int, 0) >= ${MAX_INTERRUPTIONS}
        RETURNING id`);
      return rowsOf(r).length;
    },

    /**
     * Atomically claim the next job, highest priority first, then FIFO, while
     * fewer than `limit` full pulls (or `updateLimit` updates) hold a live lease
     * across all workers. The dedupe index keeps one active job per office. An expired lease means the worker
     * stopped, not that the pull failed: it is reclaimed without using an attempt.
     * The lock is its own statement so the count is read after the previous
     * claimer committed.
     */
    async claim(
      workerId: string,
      leaseSec: number,
      limit = 1,
      updateLimit = limit,
    ): Promise<JobRow | null> {
      const [, r] = (await db.batch([
        db.execute(sql`SELECT pg_advisory_xact_lock(${LOCK_KEY})`),
        db.execute(sql`
        WITH cand AS (
          SELECT id FROM jobs
          WHERE kind = ${KIND} AND (
            (status = 'queued' AND attempts < max_attempts AND run_after <= clock_timestamp())
            OR (status = 'running' AND lease_until <= clock_timestamp()))
            AND (SELECT count(*) FROM jobs b WHERE b.kind = ${KIND} AND b.status = 'running'
              AND b.lease_until > clock_timestamp() AND ${isFull("b")} = ${FULL_LAST})
              < CASE WHEN ${FULL_LAST} THEN ${limit}::int ELSE ${updateLimit}::int END
          ORDER BY priority, ${FULL_LAST}, run_after, id LIMIT 1 FOR UPDATE SKIP LOCKED)
        UPDATE jobs SET status = 'running', worker_id = ${workerId},
          attempts = attempts + CASE WHEN status = 'queued' THEN 1 ELSE 0 END,
          payload = CASE WHEN status = 'queued' THEN payload ELSE jsonb_set(payload, '{interruptions}',
            to_jsonb(COALESCE((payload->>'interruptions')::int, 0) + 1)) END,
          lease_until = clock_timestamp() + make_interval(secs => ${leaseSec}), started_at = clock_timestamp()
        WHERE id IN (SELECT id FROM cand)
        RETURNING *`),
      ] as never)) as unknown[];
      return rowsOf<JobRow>(r)[0] ?? null;
    },

    /** Extend a lease that is still live; an expired one is lost, its place may be taken. */
    async heartbeat(
      id: number,
      workerId: string,
      leaseSec: number,
    ): Promise<boolean> {
      const r = await db.execute(sql`
        UPDATE jobs SET lease_until = clock_timestamp() + make_interval(secs => ${leaseSec})
        WHERE id = ${id} AND worker_id = ${workerId} AND status = 'running'
          AND lease_until > clock_timestamp() RETURNING id`);
      return rowsOf(r).length > 0;
    },

    async complete(id: number, workerId: string, result: unknown) {
      await db.execute(sql`
        UPDATE jobs SET status = 'done', finished_at = now(), lease_until = NULL,
          result = ${JSON.stringify(result)}::jsonb, error = NULL
        WHERE id = ${id} AND worker_id = ${workerId} AND status = 'running'`);
    },

    /** Retry with backoff until max attempts, then fail permanently. */
    async fail(
      id: number,
      workerId: string,
      error: string,
      retry: boolean,
      backoffSec: number,
    ) {
      await db.execute(sql`
        UPDATE jobs SET
          status = CASE WHEN ${retry} AND attempts < max_attempts THEN 'queued' ELSE 'failed' END,
          run_after = now() + make_interval(secs => ${backoffSec}),
          finished_at = CASE WHEN ${retry} AND attempts < max_attempts THEN NULL ELSE now() END,
          lease_until = NULL, error = ${error.slice(0, 1000)}
        WHERE id = ${id} AND worker_id = ${workerId} AND status = 'running'`);
    },

    /** Requeue without using up an attempt: the database failed, not the pull. */
    async defer(id: number, workerId: string, afterSec: number, note: string) {
      await db.execute(sql`
        UPDATE jobs SET status = 'queued', attempts = GREATEST(attempts - 1, 0), lease_until = NULL,
          run_after = now() + make_interval(secs => ${afterSec}), error = ${note.slice(0, 1000)}
        WHERE id = ${id} AND worker_id = ${workerId} AND status = 'running'`);
    },

    /** Hand an update that turned out to need a full pull back to the queue as one. */
    async requeueFull(id: number, workerId: string): Promise<boolean> {
      const r = await db.execute(sql`
        UPDATE jobs SET status = 'queued', attempts = GREATEST(attempts - 1, 0), lease_until = NULL,
          run_after = now(), payload = jsonb_set(payload, '{mode}', '"full"')
        WHERE id = ${id} AND worker_id = ${workerId} AND status = 'running' RETURNING id`);
      return rowsOf(r).length > 0;
    },

    /** Active jobs with queue position (1 = next). */
    async active(): Promise<Array<JobRow & { position: number }>> {
      const r = await db.execute(sql`
        SELECT *, row_number() OVER (ORDER BY (status = 'running') DESC, priority, ${FULL_LAST}, run_after, id)::int AS position
        FROM jobs WHERE kind = ${KIND} AND status IN ('queued', 'running')`);
      return rowsOf<JobRow & { position: number }>(r);
    },

    async lastFinished(office: string): Promise<JobRow | null> {
      const r = await db.execute(sql`
        SELECT * FROM jobs WHERE kind = ${KIND} AND office = ${office} AND status IN ('done', 'failed')
        ORDER BY finished_at DESC NULLS LAST, id DESC LIMIT 1`);
      return rowsOf<JobRow>(r)[0] ?? null;
    },
  };
}

export type Queue = ReturnType<typeof createQueue>;
