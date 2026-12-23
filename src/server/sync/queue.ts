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
const LOCK_KEY = 727201;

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
        VALUES ('sync', ${office}, ${`sync:${office}`}, 'queued',
          ${JSON.stringify({ mode, reason })}::jsonb, ${priority}, ${maxAttempts}, now())
        ON CONFLICT (dedupe_key) WHERE status IN ('queued', 'running') DO UPDATE SET
          priority = LEAST(jobs.priority, EXCLUDED.priority),
          run_after = CASE WHEN jobs.status = 'queued' THEN LEAST(jobs.run_after, now()) ELSE jobs.run_after END,
          payload = CASE WHEN jobs.status = 'queued' AND EXCLUDED.payload->>'mode' = 'full'
            THEN jsonb_set(jobs.payload, '{mode}', '"full"') ELSE jobs.payload END
        RETURNING id, status, (xmax = 0) AS inserted`);
      return rowsOf<{ id: number; status: string; inserted: boolean }>(r)[0];
    },

    /** Mark exhausted abandoned jobs failed. */
    async recover() {
      const r = await db.execute(sql`
        UPDATE jobs SET status = 'failed', finished_at = now(),
          error = coalesce(error, '') || ' abandoned: lease expired after final attempt'
        WHERE kind = 'sync' AND status = 'running' AND lease_until <= now() AND attempts >= max_attempts
        RETURNING id`);
      return rowsOf(r).length;
    },

    /**
     * Atomically claim the next job: one sync at a time across all workers
     * (advisory lock + no live lease), highest priority first, then FIFO.
     * Expired leases are reclaimed (abandoned-job recovery).
     */
    async claim(workerId: string, leaseSec: number): Promise<JobRow | null> {
      const r = await db.execute(sql`
        WITH lk AS (SELECT pg_try_advisory_xact_lock(${LOCK_KEY}) AS ok),
        cand AS (
          SELECT id FROM jobs
          WHERE kind = 'sync' AND attempts < max_attempts AND (
            (status = 'queued' AND run_after <= now()) OR (status = 'running' AND lease_until <= now()))
          ORDER BY priority, run_after, id LIMIT 1 FOR UPDATE SKIP LOCKED)
        UPDATE jobs SET status = 'running', worker_id = ${workerId}, attempts = attempts + 1,
          lease_until = now() + make_interval(secs => ${leaseSec}), started_at = now()
        WHERE id IN (SELECT id FROM cand) AND (SELECT ok FROM lk)
          AND NOT EXISTS (SELECT 1 FROM jobs b WHERE b.kind = 'sync' AND b.status = 'running'
            AND b.lease_until > now() AND b.id NOT IN (SELECT id FROM cand))
        RETURNING *`);
      return rowsOf<JobRow>(r)[0] ?? null;
    },

    async heartbeat(
      id: number,
      workerId: string,
      leaseSec: number,
    ): Promise<boolean> {
      const r = await db.execute(sql`
        UPDATE jobs SET lease_until = now() + make_interval(secs => ${leaseSec})
        WHERE id = ${id} AND worker_id = ${workerId} AND status = 'running' RETURNING id`);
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

    /** Active jobs with queue position (1 = next). */
    async active(): Promise<Array<JobRow & { position: number }>> {
      const r = await db.execute(sql`
        SELECT *, row_number() OVER (ORDER BY (status = 'running') DESC, priority, run_after, id)::int AS position
        FROM jobs WHERE kind = 'sync' AND status IN ('queued', 'running')`);
      return rowsOf<JobRow & { position: number }>(r);
    },

    async lastFinished(office: string): Promise<JobRow | null> {
      const r = await db.execute(sql`
        SELECT * FROM jobs WHERE kind = 'sync' AND office = ${office} AND status IN ('done', 'failed')
        ORDER BY finished_at DESC NULLS LAST, id DESC LIMIT 1`);
      return rowsOf<JobRow>(r)[0] ?? null;
    },
  };
}

export type Queue = ReturnType<typeof createQueue>;
