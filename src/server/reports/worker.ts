/** Background report upkeep: views, ledger and AR tasks for configured offices. */
import { practiceToday } from "@/lib/dates";
import type { Office } from "@/lib/offices";
import type { ReportSettings } from "@/lib/reportSettings";
import type { SyncSettings } from "@/lib/syncSettings";
import { parseStage4Settings, type Stage4Settings } from "@/lib/stage4Settings";
import {
  dueNpMonths,
  duePriorMonths,
  dueScheduled,
  readCache,
  readCaches,
  refreshNewPatients,
  refreshPriorYear,
  refreshScheduled,
} from "@/server/stage4/caches";
import { databaseProblem, logMessage, safeMessage } from "@/server/db/problem";
import { type FetchLike, OdClient } from "@/server/od/client";
import { LANE, pacerFor } from "@/server/od/pacing";
import {
  AR_TIMEOUT_MS,
  arIsStale,
  readAr,
  refreshAr,
} from "@/server/reports/ar";
import {
  dueMonths,
  ledgerMonths,
  refreshLedger,
} from "@/server/reports/ledger";
import {
  QUICK_KINDS,
  type TaskQueue,
  type TaskRow,
} from "@/server/reports/tasks";
import { refreshTotals, TOTALS_KEY, totalsDue } from "@/server/reports/totals";
import { viewsNeedUpkeep, viewUpkeep } from "@/server/reports/views";
import type { Db } from "@/server/sync/store";

export type ReportDeps = {
  db: Db;
  tasks: TaskQueue;
  offices: Office[];
  sync: SyncSettings;
  report: ReportSettings;
  tz: string;
  fetch?: FetchLike;
  now?: () => Date;
  workerId: string;
  log?: (m: string) => void;
  s4?: Stage4Settings;
};

const s4Of = (deps: ReportDeps) => deps.s4 ?? parseStage4Settings({}).settings;

export function clientFor(
  deps: ReportDeps,
  office: Office,
  signal?: AbortSignal,
  lane: number = LANE.report,
  minTimeoutMs = 0,
) {
  if (!office.credentials) throw new Error("Office has no credentials");
  return new OdClient({
    office: office.slug,
    developerKey: office.credentials.developerKey,
    customerKey: office.credentials.customerKey,
    baseUrl: deps.sync.baseUrl,
    fetch: deps.fetch,
    timeoutMs: Math.max(deps.sync.odTimeoutMs, minTimeoutMs),
    retries: deps.sync.odRetries,
    concurrency: deps.sync.odConcurrency,
    signal,
    pacer: pacerFor(deps.db, deps.sync.odIntervalSec),
    lane,
  });
}

/**
 * Queue whatever is due. Cheap: database reads only. Only cached views need a
 * published snapshot; the financial tasks query Open Dental on their own.
 */
export async function scheduleReportTasks(
  deps: ReportDeps,
  opts: { arCheck: boolean },
) {
  const now = (deps.now ?? (() => new Date()))();
  const today = practiceToday(now, deps.tz);
  const queued: string[] = [];
  for (const o of deps.offices) {
    if (o.status !== "configured") continue;
    if (await viewsNeedUpkeep(deps.db, o.slug, today)) {
      await deps.tasks.enqueue("views", o.slug, { reason: "schedule" });
      queued.push(`views:${o.slug}`);
    }
    if (
      deps.report.ledgerEnabled &&
      dueMonths(await ledgerMonths(deps.db, o.slug), today, now, deps.report)
        .length
    ) {
      await deps.tasks.enqueue("ledger", o.slug, { reason: "schedule" }, 60);
      queued.push(`ledger:${o.slug}`);
    }
    if (deps.report.ledgerEnabled) {
      if (
        totalsDue(await readCache(deps.db, "totals", o.slug, TOTALS_KEY), now)
      ) {
        await deps.tasks.enqueue("totals", o.slug, { reason: "schedule" }, 55);
        queued.push(`totals:${o.slug}`);
      }
      const s4 = s4Of(deps);
      if (
        dueNpMonths(await readCaches(deps.db, "np", o.slug), today, now, s4)
          .length
      ) {
        await deps.tasks.enqueue("np", o.slug, { reason: "schedule" }, 62);
        queued.push(`np:${o.slug}`);
      }
      if (
        duePriorMonths(
          await readCaches(deps.db, "prior", o.slug),
          today,
          now,
          s4,
        ).length
      ) {
        await deps.tasks.enqueue("prior", o.slug, { reason: "schedule" }, 80);
        queued.push(`prior:${o.slug}`);
      }
      if (
        dueScheduled(
          await readCache(deps.db, "sched", o.slug, today.slice(0, 7)),
          now,
          s4,
        )
      ) {
        await deps.tasks.enqueue("sched", o.slug, { reason: "schedule" }, 61);
        queued.push(`sched:${o.slug}`);
      }
    }
    if (
      opts.arCheck &&
      arIsStale(await readAr(deps.db, o.slug), now, deps.report.arRefreshHours)
    ) {
      await deps.tasks.enqueue("ar", o.slug, { reason: "schedule" }, 70);
      queued.push(`ar:${o.slug}`);
    }
  }
  return queued;
}

async function runTask(deps: ReportDeps, t: TaskRow, signal: AbortSignal) {
  const now = (deps.now ?? (() => new Date()))();
  const today = practiceToday(now, deps.tz);
  const office = deps.offices.find((o) => o.slug === t.office);
  if (!office || office.status !== "configured")
    return { skipped: "office not configured" };
  if (t.kind === "views") return viewUpkeep(deps.db, t.office, today);
  if (t.kind === "ledger") {
    if (!deps.report.ledgerEnabled) return { skipped: "ledger disabled" };
    return refreshLedger(
      deps.db,
      clientFor(deps, office, signal),
      t.office,
      today,
      now,
      deps.report,
      { force: t.payload.force, months: t.payload.months, clock: deps.now },
    );
  }
  if (t.kind === "totals") {
    if (!deps.report.ledgerEnabled) return { skipped: "ledger disabled" };
    return refreshTotals(
      deps.db,
      clientFor(deps, office, signal),
      t.office,
      deps.now,
    );
  }
  if (t.kind === "np" || t.kind === "prior" || t.kind === "sched") {
    const s4 = s4Of(deps);
    const client = clientFor(deps, office, signal);
    if (t.kind === "sched")
      return refreshScheduled(
        deps.db,
        client,
        t.office,
        today.slice(0, 7),
        deps.report,
        deps.now,
      );
    if (t.kind === "np") {
      const months = t.payload.force
        ? (t.payload.months ?? [today.slice(0, 7)])
        : dueNpMonths(
            await readCaches(deps.db, "np", t.office),
            today,
            now,
            s4,
          );
      return refreshNewPatients(
        deps.db,
        client,
        t.office,
        months,
        today,
        deps.report,
        deps.now,
      );
    }
    const months = t.payload.force
      ? (t.payload.months ?? [])
      : duePriorMonths(
          await readCaches(deps.db, "prior", t.office),
          today,
          now,
          s4,
        );
    return refreshPriorYear(
      deps.db,
      client,
      t.office,
      months,
      deps.report,
      deps.now,
    );
  }
  if (t.kind !== "ar") return { skipped: `unknown task ${t.kind}` };
  return refreshAr(
    deps.db,
    clientFor(deps, office, signal, LANE.report, AR_TIMEOUT_MS),
    t.office,
    today,
    now,
    {
      force: t.payload.force,
      refreshHours: deps.report.arRefreshHours,
    },
  );
}

/** Places in use, shared by overlapping drains in one process. */
export type ReportPlaces = { any: number; quick: number };

/**
 * Drain report tasks with a few lanes, plus one that takes only quick
 * refreshes. Drains may overlap: each fills the places still free, so a long
 * task never holds up the others. Results are in claim order.
 */
export async function drainTasks(
  deps: ReportDeps,
  maxJobs = 50,
  places: ReportPlaces = { any: 0, quick: 0 },
) {
  const results: Array<{ kind: string; office: string; ok: boolean }> = [];
  await deps.tasks.recover();
  let started = 0;
  const lane = async (place: keyof ReportPlaces) => {
    places[place]++;
    try {
      while (started < maxJobs) {
        started++;
        const t = await deps.tasks.claim(
          deps.workerId,
          deps.sync.leaseSec,
          place === "quick" ? QUICK_KINDS : undefined,
        );
        if (!t) return;
        const result = { kind: t.kind, office: t.office, ok: false };
        results.push(result);
        result.ok = await runClaimedTask(deps, t);
      }
    } finally {
      places[place]--;
    }
  };
  const running: Promise<void>[] = [];
  while (places.any < deps.sync.officeConcurrency) running.push(lane("any"));
  if (places.quick < 1) running.push(lane("quick"));
  const lanes = await Promise.allSettled(running);
  const failed = lanes.find((l) => l.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
  return results;
}

async function runClaimedTask(deps: ReportDeps, t: TaskRow): Promise<boolean> {
  const ctrl = new AbortController();
  const hb = setInterval(
    async () => {
      const ok = await deps.tasks
        .heartbeat(t.id, deps.workerId, deps.sync.leaseSec)
        .catch(() => false);
      if (!ok) ctrl.abort();
    },
    Math.max(1000, (deps.sync.leaseSec * 1000) / 3),
  );
  try {
    const res = await runTask(deps, t, ctrl.signal);
    await deps.tasks.complete(t.id, deps.workerId, res);
    return true;
  } catch (e) {
    deps.log?.(`[reports] ${t.kind} ${t.office} failed: ${logMessage(e)}`);
    // A database outage is not this task's failure: keep its attempts.
    if (databaseProblem(e)?.shared) {
      await deps.tasks
        .defer(t.id, deps.workerId, 60, { deferred: safeMessage(e) })
        .catch(() => undefined);
      return false;
    }
    await deps.tasks
      .fail(t.id, deps.workerId, safeMessage(e))
      .catch(() => undefined);
    return false;
  } finally {
    clearInterval(hb);
  }
}
