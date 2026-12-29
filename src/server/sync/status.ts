import { createServerOnlyFn } from "@tanstack/react-start";
import type { SyncFinding } from "@/server/db/schema";

import type { OfficeSyncStatus } from "@/lib/syncTypes";

export type { OfficeSyncStatus };

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

/** True when the stored error does not describe the latest attempt. */
export const isPreviousError = (
  errorAt: string | null,
  attemptAt: string | null,
  active: boolean,
) => !!errorAt && (active || (!!attemptAt && attemptAt > errorAt));

/** Errors stored before database causes were classified hold raw SQL. */
const shownError = (m: string | null | undefined) =>
  m && /Failed query:/.test(m)
    ? "Database problem during this attempt (not an Open Dental error)."
    : (m ?? null);

/** Throws on database failure — callers must not turn that into "no snapshot". */
export const collectStatuses = createServerOnlyFn(
  async (): Promise<OfficeSyncStatus[]> => {
    const { getDeps } = await import("@/server/sync/runtime");
    const { syncStates, dueInfo } = await import("@/server/sync/runner");
    const { publicOffice } = await import("@/lib/offices");
    const { sql } = await import("drizzle-orm");
    const deps = await getDeps();
    const [states, active, liveRows] = await Promise.all([
      syncStates(deps),
      deps.queue.active(),
      deps.store.db.execute(sql`
      SELECT l.office, g.id, g.kind, l.published_at, g.started_at, g.complete, g.counts, g.findings
      FROM od_live l JOIN od_generations g ON g.id = l.generation_id AND g.office = l.office`),
    ]);
    const live = new Map(
      rowsOf<{
        office: string;
        id: number;
        kind: string;
        published_at: string;
        started_at: string;
        complete: boolean;
        counts: Record<string, number>;
        findings: SyncFinding[];
      }>(liveRows).map((r) => [r.office, r]),
    );
    const now = new Date();
    return deps.offices.map((o) => {
      const p = publicOffice(o);
      const st = states.get(o.slug);
      const job = active.find((j) => j.office === o.slug);
      const l = live.get(o.slug);
      const verified = !!st?.verified_at;
      const lastSuccess = iso(st?.last_success_at);
      const lastErrAt = iso(st?.last_error_at);
      const failed = !!lastErrAt && (!lastSuccess || lastErrAt > lastSuccess);
      let health: OfficeSyncStatus["health"] = "none";
      if (failed) health = "failed";
      else if (l && !l.complete) health = "incomplete";
      else if (
        l &&
        lastSuccess &&
        now.getTime() - new Date(lastSuccess).getTime() >
          deps.settings.staleMin * 60000
      )
        health = "stale";
      else if (l) health = "ok";
      return {
        slug: o.slug,
        name: p.name,
        code: p.code,
        keys: o.status,
        label:
          o.status === "pending"
            ? "pending"
            : o.status === "error"
              ? "config-error"
              : verified
                ? "verified"
                : "keys-configured",
        configError: o.error ?? null,
        activity: job
          ? job.status === "running"
            ? "running"
            : "queued"
          : "idle",
        queuePosition: job ? job.position : null,
        jobMode: job?.payload?.mode ?? null,
        lastSuccessAt: lastSuccess,
        lastAttemptAt: iso(st?.last_attempt_at),
        lastError: failed ? shownError(st?.last_error) : null,
        lastErrorAt: failed ? lastErrAt : null,
        lastErrorPrevious:
          failed && isPreviousError(lastErrAt, iso(st?.last_attempt_at), !!job),
        lastFullAt: iso(st?.last_full_at),
        nextDue:
          o.status === "configured" && deps.settings.enabled
            ? dueInfo(st, deps.settings, now, deps.tz).nextDue.toISOString()
            : null,
        health,
        snapshot: l
          ? {
              generationId: l.id,
              kind: l.kind,
              publishedAt: iso(l.published_at) as string,
              startedAt: iso(l.started_at) as string,
              complete: l.complete,
              counts: l.counts,
              findings: l.findings,
            }
          : null,
      };
    });
  },
);

/** Queue a refresh. Office: front of queue. All: configured offices in order. */
export const requestRefresh = createServerOnlyFn(
  async (target: { office?: string }) => {
    const { getDeps, kick } = await import("@/server/sync/runtime");
    const { PRIORITY } = await import("@/server/sync/queue");
    const deps = await getDeps();
    const targets = target.office
      ? deps.offices.filter((o) => o.slug === target.office)
      : deps.offices;
    const queued: string[] = [];
    const skipped: Array<{ office: string; reason: string }> = [];
    for (const o of targets) {
      if (o.status !== "configured") {
        skipped.push({
          office: o.slug,
          reason:
            o.status === "pending" ? "awaiting keys" : "configuration error",
        });
        continue;
      }
      await deps.queue.enqueue(
        o.slug,
        "auto",
        target.office ? PRIORITY.office : PRIORITY.overview,
        deps.settings.jobMaxAttempts,
        "refresh",
      );
      queued.push(o.slug);
    }
    if (queued.length) kick();
    return { queued, skipped };
  },
);

export type GenerationDetail = {
  id: number;
  kind: string;
  started_at: string;
  published_at: string | null;
  complete: boolean;
  counts: Record<string, number>;
  coverage: Record<string, { from: string | null; to: string | null }>;
  failures: Array<{ resource: string; error: string }>;
  findings: SyncFinding[];
};
export type PullDetail = {
  resource: string;
  status: string;
  rows: number;
  pages: number;
  range_from: string | null;
  range_to: string | null;
  started_at: string;
  finished_at: string | null;
  error: string | null;
};

export const snapshotDetail = createServerOnlyFn(async (office: string) => {
  const { getDeps } = await import("@/server/sync/runtime");
  const { sql } = await import("drizzle-orm");
  const deps = await getDeps();
  const r = await deps.store.db.execute(sql`
    SELECT g.id, g.kind, g.started_at, g.published_at, g.complete, g.counts, g.coverage, g.failures, g.findings
    FROM od_live l JOIN od_generations g ON g.id = l.generation_id AND g.office = l.office
    WHERE l.office = ${office}`);
  const g = rowsOf<GenerationDetail>(r)[0];
  if (!g) return null;
  const pulls = await deps.store.db.execute(sql`
    SELECT resource, status, rows, pages, range_from, range_to, started_at, finished_at, error
    FROM od_pulls WHERE generation_id = ${g.id} ORDER BY id`);
  return {
    generation: {
      ...g,
      started_at: String(g.started_at),
      published_at: g.published_at ? String(g.published_at) : null,
    },
    pulls: rowsOf<PullDetail>(pulls).map((p) => ({
      ...p,
      started_at: String(p.started_at),
      finished_at: p.finished_at ? String(p.finished_at) : null,
    })),
  };
});
