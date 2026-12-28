/**
 * Daily SnapShot cutoff: preparation before cutoff, capture at cutoff with a
 * bounded retry window, fallbacks with explicit notices, and exactly one saved
 * (frozen) sheet per reporting date.
 */
import { sql } from "drizzle-orm";
import type { Office } from "@/lib/offices";
import { addDays, monthOf, practiceClock } from "@/lib/stage4/time";
import { mustStop } from "@/server/db/problem";
import { LANE } from "@/server/od/pacing";
import {
  fetchLedgerMonth,
  ledgerMonths,
  storeLedgerMonth,
} from "@/server/reports/ledger";
import { clientFor } from "@/server/reports/worker";
import {
  readCache,
  refreshNewPatients,
  refreshScheduled,
} from "@/server/stage4/caches";
import { nowOf, type OpsDeps } from "@/server/stage4/deps";
import {
  computeSheet,
  insertFrozen,
  readFrozen,
  SNAPSHOT_KIND,
  sheetArtifactFields,
  sheetFromArtifact,
} from "@/server/stage4/snapshot";
import { createQueue, PRIORITY } from "@/server/sync/queue";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export type CutoffRow = {
  report_date: string;
  cutoff_at: string;
  prep_start_at: string;
  state: "pending" | "preparing" | "capturing" | "captured";
  prep_rounds: number;
  last_prep_at: string | null;
  capture_started_at: string | null;
  attempts: number;
  last_error: string | null;
  artifact_id: number | null;
  notes: CutoffNotes;
};

export type OfficeCapture = {
  ok: boolean;
  at: string;
  error?: string;
  attempts: number;
};
export type CutoffNotes = {
  prep?: Record<string, string[]>;
  capture?: Record<string, OfficeCapture>;
};

export async function readCutoff(
  db: Db,
  date: string,
): Promise<CutoffRow | null> {
  const r = await db.execute(
    sql`SELECT * FROM snapshot_cutoffs WHERE report_date = ${date}`,
  );
  return rowsOf<CutoffRow>(r)[0] ?? null;
}

/** One cutoff per date; the earliest requested cutoff wins until captured. */
export async function registerCutoff(
  db: Db,
  date: string,
  cutoffAt: Date,
  prepHours: number,
) {
  const prep = new Date(cutoffAt.getTime() - prepHours * 3600000);
  await db.execute(sql`
    INSERT INTO snapshot_cutoffs (report_date, cutoff_at, prep_start_at)
    VALUES (${date}, ${cutoffAt.toISOString()}, ${prep.toISOString()})
    ON CONFLICT (report_date) DO UPDATE SET
      cutoff_at = CASE WHEN snapshot_cutoffs.state IN ('pending', 'preparing') THEN LEAST(snapshot_cutoffs.cutoff_at, EXCLUDED.cutoff_at) ELSE snapshot_cutoffs.cutoff_at END,
      prep_start_at = CASE WHEN snapshot_cutoffs.state IN ('pending', 'preparing') THEN LEAST(snapshot_cutoffs.prep_start_at, EXCLUDED.prep_start_at) ELSE snapshot_cutoffs.prep_start_at END,
      updated_at = now()`);
}

const configured = (deps: OpsDeps) =>
  deps.offices.filter((o) => o.status === "configured");

/** Estimated full-rebuild duration from the office's last full generation (ms). */
async function lastFullDuration(
  db: Db,
  office: string,
): Promise<number | null> {
  const r = await db.execute(sql`
    SELECT EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000 AS ms FROM od_generations
    WHERE office = ${office} AND kind = 'full' AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1`);
  const ms = rowsOf<{ ms: number | string | null }>(r)[0]?.ms;
  return ms === undefined || ms === null ? null : Number(ms);
}

async function officeFresh(
  db: Db,
  office: string,
  month: string,
  since: number,
) {
  const lm = (await ledgerMonths(db, office)).find((m) => m.month === month);
  const np = await readCache(db, "np", office, month);
  const sc = await readCache(db, "sched", office, month);
  const after = (v: string | null | undefined) => !!v && Date.parse(v) >= since;
  return (
    after(lm?.fetched_at ? new Date(lm.fetched_at).toISOString() : null) &&
    after(np?.fetchedAt) &&
    after(sc?.fetchedAt)
  );
}

/**
 * Queue office updates and completeness repairs. Full rebuilds are requested
 * only when the last full rebuild suggests it would finish before cutoff.
 */
export async function prepareCutoff(deps: OpsDeps, row: CutoffRow) {
  const now = nowOf(deps);
  const cutoff = Date.parse(row.cutoff_at);
  const month = monthOf(row.report_date);
  const queue = createQueue(deps.db);
  const prep: Record<string, string[]> = { ...(row.notes.prep ?? {}) };
  for (const o of configured(deps)) {
    if (
      row.prep_rounds > 0 &&
      (await officeFresh(deps.db, o.slug, month, Date.parse(row.prep_start_at)))
    )
      continue;
    const dur = await lastFullDuration(deps.db, o.slug);
    const fullFits = dur !== null && now.getTime() + dur * 1.25 < cutoff;
    await queue.enqueue(
      o.slug,
      fullFits ? "auto" : "incremental",
      PRIORITY.overview,
      deps.sync.jobMaxAttempts,
      "cutoff preparation",
    );
    await deps.tasks.enqueue(
      "ledger",
      o.slug,
      { reason: "cutoff preparation" },
      30,
    );
    await deps.tasks.enqueue(
      "np",
      o.slug,
      { force: true, months: [month], reason: "cutoff recount" },
      31,
    );
    await deps.tasks.enqueue(
      "sched",
      o.slug,
      { force: true, reason: "cutoff preparation" },
      31,
    );
    const stamp = practiceClock(now, deps.tz).hhmm;
    prep[o.slug] = [
      ...(prep[o.slug] ?? []),
      `${stamp}: queued ${fullFits ? "office update (full rebuild allowed: expected to finish before cutoff)" : "incremental update and completeness repairs"}, ledger, new-patient recount and scheduled production`,
    ].slice(-6);
  }
  await deps.db.execute(sql`
    UPDATE snapshot_cutoffs SET state = 'preparing', prep_rounds = prep_rounds + 1, last_prep_at = ${now.toISOString()},
      notes = jsonb_set(notes, '{prep}', ${JSON.stringify(prep)}::jsonb), updated_at = now()
    WHERE report_date = ${row.report_date} AND state IN ('pending', 'preparing')`);
}

/** Advance every open cutoff: prepare, then hand over to the capture job at cutoff. */
export async function advanceCutoffs(deps: OpsDeps) {
  const now = nowOf(deps);
  const today = practiceClock(now, deps.tz).date;
  const r = await deps.db.execute(sql`
    SELECT * FROM snapshot_cutoffs WHERE state <> 'captured' AND report_date >= ${addDays(today, -2)} ORDER BY report_date`);
  const actions: string[] = [];
  for (const row of rowsOf<CutoffRow>(r)) {
    const cutoff = Date.parse(row.cutoff_at);
    const prepStart = Date.parse(row.prep_start_at);
    if (now.getTime() >= cutoff) {
      if (row.state !== "capturing")
        await deps.db.execute(
          sql`UPDATE snapshot_cutoffs SET state = 'capturing', capture_started_at = COALESCE(capture_started_at, ${now.toISOString()}), updated_at = now() WHERE report_date = ${row.report_date}`,
        );
      await deps.ops.enqueue(
        "capture",
        row.report_date,
        { date: row.report_date },
        5,
      );
      actions.push(`capture:${row.report_date}`);
      continue;
    }
    if (now.getTime() < prepStart) continue;
    const waited = now.getTime() - prepStart;
    const sinceLast = row.last_prep_at
      ? now.getTime() - Date.parse(row.last_prep_at)
      : Number.POSITIVE_INFINITY;
    if (
      row.state === "pending" ||
      (sinceLast >= deps.s4.prepRetryMin * 60000 &&
        waited <= deps.s4.prepMaxWaitMin * 60000)
    ) {
      await prepareCutoff(deps, row);
      actions.push(`prepare:${row.report_date}`);
    }
  }
  return actions;
}

/**
 * Refresh one office's cutoff figures directly (ledger month, new patients,
 * scheduled). Reads run through the actual current day, so a late capture
 * never shrinks the shared cache below coverage it already had; the saved
 * sheet still only reads figures through the reporting date.
 */
async function refreshOfficeAtCutoff(deps: OpsDeps, o: Office, date: string) {
  const client = clientFor(deps, o, undefined, LANE.cutoff);
  const month = monthOf(date);
  const today = practiceClock(nowOf(deps), deps.tz).date;
  const through = today > date ? today : date;
  const startedAt = nowOf(deps);
  const data = await fetchLedgerMonth(
    client,
    month,
    through,
    deps.report.ledgerMaxPages,
  );
  await storeLedgerMonth(deps.db, o.slug, month, data, startedAt);
  const np = await refreshNewPatients(
    deps.db,
    client,
    o.slug,
    [month],
    through,
    deps.report,
    () => nowOf(deps),
  );
  if (np.failed.length) throw new Error("new-patient recount failed");
  const sc = await refreshScheduled(
    deps.db,
    client,
    o.slug,
    month,
    deps.report,
    () => nowOf(deps),
  );
  if (!sc.ok) throw new Error(`scheduled production failed: ${sc.error}`);
}

export type CaptureOutcome =
  | { done: true; artifactId: number; inserted: boolean }
  | { done: false; retryInSec: number; pending: string[] };

/**
 * Capture job. Offices that fail are retried every SNAPSHOT_CUTOFF_RETRY_MINUTES
 * until the window closes; then the sheet is saved with fallbacks and notices.
 * A capture after a restart records its later actual time.
 */
export async function runCapture(
  deps: OpsDeps,
  date: string,
  jobRef: string,
): Promise<CaptureOutcome> {
  const existing = await readFrozen(deps.db, SNAPSHOT_KIND, date);
  const row = await readCutoff(deps.db, date);
  if (existing) {
    await deps.db.execute(
      sql`UPDATE snapshot_cutoffs SET state = 'captured', artifact_id = ${existing.id}, updated_at = now() WHERE report_date = ${date}`,
    );
    return { done: true, artifactId: existing.id, inserted: false };
  }
  if (!row) throw new Error(`No cutoff registered for ${date}`);
  const now = nowOf(deps);
  const cutoff = new Date(row.cutoff_at);
  const capture: Record<string, OfficeCapture> = {
    ...(row.notes.capture ?? {}),
  };
  // Offices are read side by side: paced requests of one key must not use up the
  // retry window of the others.
  const captureOffice = async (o: Office) => {
    const prev = capture[o.slug];
    if (prev?.ok) return;
    try {
      await refreshOfficeAtCutoff(deps, o, date);
      capture[o.slug] = {
        ok: true,
        at: nowOf(deps).toISOString(),
        attempts: (prev?.attempts ?? 0) + 1,
      };
    } catch (e) {
      if (mustStop(e)) throw e;
      capture[o.slug] = {
        ok: false,
        at: nowOf(deps).toISOString(),
        attempts: (prev?.attempts ?? 0) + 1,
        error: (e as Error).message.slice(0, 300),
      };
    }
  };
  for (const r of await Promise.allSettled(configured(deps).map(captureOffice)))
    if (r.status === "rejected") throw r.reason;
  await deps.db.execute(sql`
    UPDATE snapshot_cutoffs SET attempts = attempts + 1, notes = jsonb_set(notes, '{capture}', ${JSON.stringify(capture)}::jsonb), updated_at = now()
    WHERE report_date = ${date}`);
  const pending = Object.entries(capture)
    .filter(([, c]) => !c.ok)
    .map(([s]) => s);
  const windowEnd = cutoff.getTime() + deps.s4.cutoffRetryWindowMin * 60000;
  if (
    pending.length &&
    nowOf(deps).getTime() + deps.s4.cutoffRetryMin * 60000 <= windowEnd
  )
    return { done: false, retryInSec: deps.s4.cutoffRetryMin * 60, pending };

  // Finalize with fallbacks and explicit notices.
  const notes: Record<
    string,
    { reasons: string[]; remedies: string[]; notices: string[] }
  > = {};
  const month = monthOf(date);
  for (const o of configured(deps)) {
    const c = capture[o.slug];
    const remedies = [
      ...(row.notes.prep?.[o.slug] ?? []).map((p) => `Preparation ${p}`),
    ];
    const reasons: string[] = [];
    const notices: string[] = [];
    if (c && !c.ok) {
      remedies.push(
        `Cutoff refresh attempted ${c.attempts} time(s); last error: ${c.error}`,
      );
      const lm = (await ledgerMonths(deps.db, o.slug)).find(
        (m) => m.month === month,
      );
      const fetched = lm?.fetched_at ? Date.parse(lm.fetched_at) : null;
      if (
        fetched &&
        fetched >= cutoff.getTime() - deps.s4.fallbackReadMin * 60000
      )
        notices.push(
          `Cutoff refresh failed; figures use the regular financial read from ${practiceClock(new Date(fetched), deps.tz).hhmm} (within ${deps.s4.fallbackReadMin} minutes before cutoff).`,
        );
      else {
        reasons.push(
          `Cutoff refresh failed (${c.error}); figures are the last available pulled data${fetched ? ` from ${new Date(fetched).toISOString()}` : ""}.`,
        );
      }
    }
    notes[o.slug] = { reasons, remedies, notices };
  }
  const sheet = await computeSheet({
    db: deps.db,
    date,
    today: date,
    tz: deps.tz,
    offices: deps.offices,
    rs: deps.report,
    now,
    capture: notes,
    mode: "saved",
  });
  for (const o of sheet.offices) {
    const n = notes[o.slug];
    if (n?.reasons.length && o.state === "ok") o.state = "partial";
  }
  const capturedAt = nowOf(deps);
  const late = capturedAt.getTime() > windowEnd + 5 * 60000;
  if (late)
    sheet.notices.push(
      `Captured at ${capturedAt.toISOString()}, later than the ${cutoff.toISOString()} cutoff (service was unavailable).`,
    );
  sheet.complete =
    sheet.complete &&
    sheet.offices.every((o) => o.state === "ok" || o.state === "unconfigured");
  const f = sheetArtifactFields(sheet);
  const res = await insertFrozen(deps.db, {
    kind: SNAPSHOT_KIND,
    format: "json",
    periodKey: date,
    periodFrom: `${month}-01`,
    periodTo: date,
    content: JSON.stringify(sheet),
    meta: {
      reportType: "Daily SnapShot",
      reportingPeriod: { date, month },
      intendedCutoff: cutoff.toISOString(),
      actualCapture: capturedAt.toISOString(),
    },
    jobRef,
    cutoffAt: cutoff,
    capturedAt,
    ...f,
    complete: sheet.complete,
    late,
  });
  await deps.db.execute(
    sql`UPDATE snapshot_cutoffs SET state = 'captured', artifact_id = ${res.id}, updated_at = now() WHERE report_date = ${date}`,
  );
  return { done: true, artifactId: res.id, inserted: res.inserted };
}

export async function savedSheet(db: Db, date: string) {
  const a = await readFrozen(db, SNAPSHOT_KIND, date);
  return a ? sheetFromArtifact(a) : null;
}
