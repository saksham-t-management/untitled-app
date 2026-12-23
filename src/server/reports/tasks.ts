/**
 * Durable background report tasks (views, ledger, AR) on the shared jobs
 * table. Deduplicated per kind and office; leased; retried with backoff.
 * Separate from the one-at-a-time sync lane so report upkeep never waits on
 * a long pull, and page requests never wait on either.
 */
import { sql } from "drizzle-orm";
import type { Db } from "@/server/sync/store";

export type TaskKind = "views" | "ledger" | "ar";
export const TASK_KINDS: TaskKind[] = ["views", "ledger", "ar"];

export type TaskRow = {
  id: number;
  kind: TaskKind;
  office: string;
  status: string;
  payload: { force?: boolean; reason?: string };
  attempts: number;
};

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export function createTaskQueue(db: Db) {
  return {
    async enqueue(
      kind: TaskKind,
      office: string,
      payload: TaskRow["payload"] = {},
      priority = 50,
    ) {
      const r = await db.execute(sql`
        INSERT INTO jobs (kind, office, dedupe_key, status, payload, priority, max_attempts, run_after)
        VALUES (${kind}, ${office}, ${`${kind}:${office}`}, 'queued', ${JSON.stringify(payload)}::jsonb,
          ${priority}, 3, now())
        ON CONFLICT (dedupe_key) WHERE status IN ('queued', 'running') DO UPDATE SET
          priority = LEAST(jobs.priority, EXCLUDED.priority),
          run_after = CASE WHEN jobs.status = 'queued' THEN LEAST(jobs.run_after, now()) ELSE jobs.run_after END,
          payload = CASE WHEN jobs.status = 'queued' THEN jobs.payload || EXCLUDED.payload ELSE jobs.payload END
        RETURNING id, (xmax = 0) AS inserted`);
      return rowsOf<{ id: number; inserted: boolean }>(r)[0];
    },

    async claim(workerId: string, leaseSec: number): Promise<TaskRow | null> {
      const r = await db.execute(sql`
        WITH cand AS (
          SELECT id FROM jobs
          WHERE kind IN ('views', 'ledger', 'ar') AND attempts < max_attempts AND (
            (status = 'queued' AND run_after <= now()) OR (status = 'running' AND lease_until <= now()))
          ORDER BY priority, run_after, id LIMIT 1 FOR UPDATE SKIP LOCKED)
        UPDATE jobs SET status = 'running', worker_id = ${workerId}, attempts = attempts + 1,
          lease_until = now() + make_interval(secs => ${leaseSec}), started_at = now()
        WHERE id IN (SELECT id FROM cand)
        RETURNING id, kind, office, status, payload, attempts`);
      return rowsOf<TaskRow>(r)[0] ?? null;
    },

    async heartbeat(id: number, workerId: string, leaseSec: number) {
      const r = await db.execute(sql`
        UPDATE jobs SET lease_until = now() + make_interval(secs => ${leaseSec})
        WHERE id = ${id} AND worker_id = ${workerId} AND status = 'running' RETURNING id`);
      return rowsOf(r).length > 0;
    },

    async complete(id: number, workerId: string, result: unknown) {
      await db.execute(sql`
        UPDATE jobs SET status = 'done', finished_at = now(), lease_until = NULL,
          result = ${JSON.stringify(result ?? null)}::jsonb, error = NULL
        WHERE id = ${id} AND worker_id = ${workerId} AND status = 'running'`);
    },

    async fail(id: number, workerId: string, error: string, backoffSec = 120) {
      await db.execute(sql`
        UPDATE jobs SET
          status = CASE WHEN attempts < max_attempts THEN 'queued' ELSE 'failed' END,
          run_after = now() + make_interval(secs => ${backoffSec}),
          finished_at = CASE WHEN attempts < max_attempts THEN NULL ELSE now() END,
          lease_until = NULL, error = ${error.slice(0, 1000)}
        WHERE id = ${id} AND worker_id = ${workerId} AND status = 'running'`);
    },

    async recover() {
      await db.execute(sql`
        UPDATE jobs SET status = 'failed', finished_at = now(),
          error = coalesce(error, '') || ' abandoned: lease expired after final attempt'
        WHERE kind IN ('views', 'ledger', 'ar') AND status = 'running'
          AND lease_until <= now() AND attempts >= max_attempts`);
    },

    async active(office?: string) {
      const r = await db.execute(sql`
        SELECT id, kind, office, status, payload, attempts FROM jobs
        WHERE kind IN ('views', 'ledger', 'ar') AND status IN ('queued', 'running')
          AND (${office ?? null}::text IS NULL OR office = ${office ?? null})`);
      return rowsOf<TaskRow>(r);
    },
  };
}

export type TaskQueue = ReturnType<typeof createTaskQueue>;
