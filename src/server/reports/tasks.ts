/**
 * Durable background report tasks (views, ledger, AR) on the shared jobs
 * table. Deduplicated per kind and office; leased; retried with backoff.
 * Separate from the one-at-a-time sync lane so report upkeep never waits on
 * a long pull, and page requests never wait on either.
 */
import { sql } from "drizzle-orm";
import type { Db } from "@/server/sync/store";

export type TaskKind =
  | "views"
  | "ledger"
  | "ar"
  | "np"
  | "prior"
  | "sched"
  | "totals"
  | "capture"
  | "playbook"
  | "freeze"
  | "check"
  | "mail"
  | "msdir";
/** Report upkeep lane (per office). */
export const TASK_KINDS: TaskKind[] = [
  "views",
  "ledger",
  "ar",
  "np",
  "prior",
  "sched",
  "totals",
];
/** Short refreshes behind the figures on screen; one place is kept for them. */
export const QUICK_KINDS: TaskKind[] = ["ledger", "np", "sched", "totals"];
/** Stage 4 operations lane (cutoff capture, deliveries, freezes, data checks). */
export const OPS_KINDS: TaskKind[] = ["capture", "playbook", "freeze", "check"];

export type TaskRow = {
  id: number;
  kind: TaskKind;
  office: string;
  status: string;
  payload: { force?: boolean; reason?: string; months?: string[] } & Record<
    string,
    unknown
  >;
  attempts: number;
};

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

const kindsSql = (kinds: TaskKind[]) =>
  sql.join(
    kinds.map((k) => sql`${k}`),
    sql`, `,
  );

export function createTaskQueue(db: Db, kinds: TaskKind[] = TASK_KINDS) {
  const kindList = kindsSql(kinds);
  return {
    async enqueue(
      kind: TaskKind,
      office: string,
      payload: TaskRow["payload"] = {},
      priority = 50,
      opts: { runAfter?: Date; maxAttempts?: number } = {},
    ) {
      const runAfter = (opts.runAfter ?? new Date(0)).toISOString();
      const r = await db.execute(sql`
        INSERT INTO jobs (kind, office, dedupe_key, status, payload, priority, max_attempts, run_after)
        VALUES (${kind}, ${office}, ${`${kind}:${office}`}, 'queued', ${JSON.stringify(payload)}::jsonb,
          ${priority}, ${opts.maxAttempts ?? 3}, GREATEST(now(), ${runAfter}::timestamptz))
        ON CONFLICT (dedupe_key) WHERE status IN ('queued', 'running') DO UPDATE SET
          priority = LEAST(jobs.priority, EXCLUDED.priority),
          run_after = CASE WHEN jobs.status = 'queued' THEN LEAST(jobs.run_after, now()) ELSE jobs.run_after END,
          payload = CASE WHEN jobs.status = 'queued' THEN jobs.payload || EXCLUDED.payload ELSE jobs.payload END
        RETURNING id, (xmax = 0) AS inserted`);
      return rowsOf<{ id: number; inserted: boolean }>(r)[0];
    },

    async claim(
      workerId: string,
      leaseSec: number,
      only?: TaskKind[],
    ): Promise<TaskRow | null> {
      const r = await db.execute(sql`
        WITH cand AS (
          SELECT id FROM jobs
          WHERE kind IN (${only ? kindsSql(only) : kindList}) AND attempts < max_attempts AND (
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

    /** Requeue for later without consuming an attempt (e.g. cutoff retry window). */
    async defer(
      id: number,
      workerId: string,
      runAfterSec: number,
      result: unknown,
    ) {
      await db.execute(sql`
        UPDATE jobs SET status = 'queued', attempts = GREATEST(attempts - 1, 0), lease_until = NULL,
          run_after = now() + make_interval(secs => ${runAfterSec}),
          result = ${JSON.stringify(result ?? null)}::jsonb
        WHERE id = ${id} AND worker_id = ${workerId} AND status = 'running'`);
    },

    async recover() {
      await db.execute(sql`
        UPDATE jobs SET status = 'failed', finished_at = now(),
          error = coalesce(error, '') || ' abandoned: lease expired after final attempt'
        WHERE kind IN (${kindList}) AND status = 'running'
          AND lease_until <= now() AND attempts >= max_attempts`);
    },

    async active(office?: string) {
      const r = await db.execute(sql`
        SELECT id, kind, office, status, payload, attempts FROM jobs
        WHERE kind IN (${kindList}) AND status IN ('queued', 'running')
          AND (${office ?? null}::text IS NULL OR office = ${office ?? null})`);
      return rowsOf<TaskRow>(r);
    },
  };
}

export type TaskQueue = ReturnType<typeof createTaskQueue>;
