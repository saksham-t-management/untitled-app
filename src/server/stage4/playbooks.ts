/**
 * Report schedules: storage, the per-minute scheduler step, delivery with a
 * per-period duplicate guard, and metric-specific runners (each metric keeps
 * its own fetch policy).
 */
import { sql } from "drizzle-orm";
import { cents, csvCell } from "@/lib/reports/csv";
import {
  type Cadence,
  deliveryList,
  METRICS,
  nextDue,
  type PlaybookInput,
  snapshotReportDate,
} from "@/lib/stage4/playbooks";
import { payrollDailyCsv, payrollSummaryCsv } from "@/lib/stage4/payroll";
import {
  addDays,
  addMonths,
  fmtLongDate,
  monthBounds,
  monthOf,
  practiceClock,
  zonedInstant,
} from "@/lib/stage4/time";
import { readAr } from "@/server/reports/ar";
import { clientFor } from "@/server/reports/worker";
import { registerCutoff } from "@/server/stage4/cutoff";
import { nowOf, type OpsDeps } from "@/server/stage4/deps";
import type { MailMessage } from "@/server/stage4/mail";
import {
  type MorningOfficeResult,
  readOfficeSchedule,
  renderMorningPdf,
} from "@/server/stage4/morning";
import { PAYROLL_KIND, readFrozenPayroll } from "@/server/stage4/payroll";
import {
  getSheet,
  insertArtifact,
  officeFinancials,
  readFrozen,
  SNAPSHOT_KIND,
  sheetFromArtifact,
  sheetOffices,
} from "@/server/stage4/snapshot";
import {
  renderSnapshotPdf,
  sheetStatusLine,
  usdCents,
} from "@/server/stage4/snapshotPdf";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export type PlaybookRow = {
  id: number;
  name: string;
  metric: PlaybookInput["metric"];
  cadence: Cadence;
  send_time: string;
  weekday: number | null;
  month_day: number | null;
  figures_as_of: string | null;
  offices: string[];
  options: PlaybookInput["options"];
  creator_email: string;
  recipients: string[];
  enabled: boolean;
  next_due_at: string | null;
  prep_state: string | null;
  cutoff_at: string | null;
  sending_state: string | null;
  attempts: number;
  last_result: unknown;
  last_error: string | null;
  last_run_at: string | null;
  last_sent_at: string | null;
  last_period_key: string | null;
  last_artifact_id: number | null;
  created_at: string;
  updated_at: string;
};

const sched = (p: {
  cadence: Cadence;
  send_time: string;
  weekday: number | null;
  month_day: number | null;
}) => ({
  cadence: p.cadence,
  sendTime: p.send_time,
  weekday: p.weekday,
  monthDay: p.month_day,
});

export async function listPlaybooks(db: Db): Promise<PlaybookRow[]> {
  return rowsOf<PlaybookRow>(
    await db.execute(sql`SELECT * FROM playbooks ORDER BY id`),
  );
}
export async function getPlaybook(
  db: Db,
  id: number,
): Promise<PlaybookRow | null> {
  return (
    rowsOf<PlaybookRow>(
      await db.execute(sql`SELECT * FROM playbooks WHERE id = ${id}`),
    )[0] ?? null
  );
}

/** Creator email comes from the signed-in account (server-side), never from input. */
export async function createPlaybook(
  db: Db,
  v: PlaybookInput,
  creator: string,
  now: Date,
  tz: string,
) {
  const due = v.enabled
    ? nextDue(
        {
          cadence: v.cadence,
          sendTime: v.sendTime,
          weekday: v.weekday,
          monthDay: v.monthDay,
        },
        now,
        tz,
      )
    : null;
  const r = await db.execute(sql`
    INSERT INTO playbooks (name, metric, cadence, send_time, weekday, month_day, figures_as_of, offices, options,
      creator_email, recipients, enabled, next_due_at)
    VALUES (${v.name}, ${v.metric}, ${v.cadence}, ${v.sendTime}, ${v.weekday}, ${v.monthDay}, ${v.figuresAsOf},
      ${JSON.stringify(v.offices)}::jsonb, ${JSON.stringify(v.options)}::jsonb, ${creator.toLowerCase()},
      ${JSON.stringify(v.recipients)}::jsonb, ${v.enabled}, ${due ? due.toISOString() : null})
    RETURNING *`);
  return rowsOf<PlaybookRow>(r)[0];
}

/** Edits never touch creator_email; recipients exclude the creator, who is always added at delivery. */
export async function updatePlaybook(
  db: Db,
  id: number,
  v: PlaybookInput,
  now: Date,
  tz: string,
) {
  const due = v.enabled
    ? nextDue(
        {
          cadence: v.cadence,
          sendTime: v.sendTime,
          weekday: v.weekday,
          monthDay: v.monthDay,
        },
        now,
        tz,
      )
    : null;
  const r = await db.execute(sql`
    UPDATE playbooks SET name = ${v.name}, metric = ${v.metric}, cadence = ${v.cadence}, send_time = ${v.sendTime},
      weekday = ${v.weekday}, month_day = ${v.monthDay}, figures_as_of = ${v.figuresAsOf},
      offices = ${JSON.stringify(v.offices)}::jsonb, options = ${JSON.stringify(v.options)}::jsonb,
      recipients = ${JSON.stringify(v.recipients)}::jsonb, enabled = ${v.enabled},
      next_due_at = ${due ? due.toISOString() : null}, updated_at = now()
    WHERE id = ${id} RETURNING *`);
  return rowsOf<PlaybookRow>(r)[0] ?? null;
}

export async function deletePlaybook(db: Db, id: number) {
  const r = await db.execute(
    sql`DELETE FROM playbooks WHERE id = ${id} RETURNING id`,
  );
  return rowsOf(r).length > 0;
}

// ---------- duplicate-send guard ----------

/**
 * Claim a period for sending. Returns null when it was already sent, skipped,
 * is being sent right now, or has used all attempts.
 */
export async function claimSend(
  db: Db,
  pb: number,
  periodKey: string,
  manual: boolean,
  maxAttempts: number,
) {
  const r = await db.execute(sql`
    INSERT INTO playbook_sends (playbook_id, period_key, status, attempts, manual)
    VALUES (${pb}, ${periodKey}, 'sending', 1, ${manual})
    ON CONFLICT (playbook_id, period_key) DO UPDATE SET status = 'sending', attempts = playbook_sends.attempts + 1,
      started_at = now(), error = NULL
    WHERE playbook_sends.attempts < ${maxAttempts} AND (playbook_sends.status = 'failed'
      OR (playbook_sends.status = 'sending' AND playbook_sends.started_at < now() - interval '20 minutes'))
    RETURNING id, attempts`);
  return rowsOf<{ id: number; attempts: number }>(r)[0] ?? null;
}

async function finishSend(
  db: Db,
  id: number,
  status: "sent" | "failed" | "skipped",
  f: {
    error?: string | null;
    artifactId?: number | null;
    recipients?: string[];
    subject?: string;
  },
) {
  await db.execute(sql`
    UPDATE playbook_sends SET status = ${status}, finished_at = now(), error = ${f.error ?? null},
      artifact_id = ${f.artifactId ?? null}, recipients = ${JSON.stringify(f.recipients ?? [])}::jsonb, subject = ${f.subject ?? null}
    WHERE id = ${id}`);
}

export async function sendHistory(db: Db, pb: number, limit = 10) {
  return rowsOf<Record<string, unknown>>(
    await db.execute(sql`SELECT id, period_key, status, attempts, manual, artifact_id, subject, started_at, finished_at, error
      FROM playbook_sends WHERE playbook_id = ${pb} ORDER BY started_at DESC LIMIT ${limit}`),
  );
}

// ---------- alerts ----------

/** Operational alerts (technical detail) to DATA_ALERT_EMAILS; never to report recipients. */
export async function sendAlert(deps: OpsDeps, subject: string, text: string) {
  const to = deps.s4.alertEmails;
  if (!to.length || !deps.mailer.configured) {
    deps.log?.(
      `[alert] (not emailed: ${to.length ? "SMTP not configured" : "DATA_ALERT_EMAILS empty"}) ${subject}`,
    );
    return { sent: false };
  }
  try {
    await deps.mailer.send({
      to,
      subject: `[T Management alert] ${subject}`,
      text,
    });
    return { sent: true };
  } catch (e) {
    deps.log?.(`[alert] send failed: ${(e as Error).message}`);
    return { sent: false };
  }
}

// ---------- scheduler ----------

/** Register cutoffs for upcoming daily sheets and queue due deliveries (missed ones catch up once). */
export async function advancePlaybooks(deps: OpsDeps) {
  const now = nowOf(deps);
  const actions: string[] = [];
  for (const pb of await listPlaybooks(deps.db)) {
    if (!pb.enabled) continue;
    let due = pb.next_due_at ? new Date(pb.next_due_at) : null;
    if (!due) {
      due = nextDue(sched(pb), now, deps.tz);
      await deps.db.execute(
        sql`UPDATE playbooks SET next_due_at = ${due.toISOString()} WHERE id = ${pb.id}`,
      );
    }
    const sendDate = practiceClock(due, deps.tz).date;
    if (
      pb.metric === "daily-snapshot" &&
      snapshotReportDate(pb.cadence, sendDate) === sendDate
    ) {
      const cutoff = pb.figures_as_of
        ? zonedInstant(sendDate, pb.figures_as_of, deps.tz)
        : due;
      if (cutoff.getTime() - now.getTime() <= 26 * 3600000) {
        await registerCutoff(deps.db, sendDate, cutoff, deps.s4.prepHours);
        if (
          pb.cutoff_at === null ||
          Date.parse(pb.cutoff_at) !== cutoff.getTime()
        )
          await deps.db.execute(sql`UPDATE playbooks SET cutoff_at = ${cutoff.toISOString()},
            prep_state = ${now.getTime() >= cutoff.getTime() - deps.s4.prepHours * 3600000 ? "preparing" : "scheduled"} WHERE id = ${pb.id}`);
      }
    }
    if (now.getTime() < due.getTime()) continue;
    const periodKey = sendDate;
    await deps.ops.enqueue(
      "playbook",
      `${pb.id}:${periodKey}`,
      { id: pb.id, periodKey, dueAt: due.toISOString(), manual: false },
      15,
      {
        maxAttempts: deps.s4.sendMaxAttempts + 30,
      },
    );
    const next = nextDue(sched(pb), now, deps.tz);
    await deps.db.execute(
      sql`UPDATE playbooks SET next_due_at = ${next.toISOString()}, sending_state = 'queued', updated_at = now() WHERE id = ${pb.id}`,
    );
    actions.push(`playbook:${pb.id}:${periodKey}`);
  }
  return actions;
}

/** Manual Run now: queued immediately under a unique manual period key. */
export async function queueRunNow(deps: OpsDeps, pb: PlaybookRow) {
  const key = `manual:${nowOf(deps).toISOString()}`;
  await deps.ops.enqueue(
    "playbook",
    `${pb.id}:${key}`,
    { id: pb.id, periodKey: key, manual: true },
    0,
    { maxAttempts: 2 },
  );
  await deps.db.execute(
    sql`UPDATE playbooks SET sending_state = 'queued (manual)', updated_at = now() WHERE id = ${pb.id}`,
  );
  return { queued: true, periodKey: key };
}

export type RunResult =
  | {
      status: "sent";
      subject: string;
      recipients: string[];
      artifactId: number | null;
    }
  | { status: "skipped"; reason: string }
  | { status: "deferred"; retryInSec: number; reason: string }
  | { status: "failed"; error: string; retryInSec: number | null };

type Composed =
  | {
      message: Omit<MailMessage, "to">;
      artifactId: number | null;
      alert?: { subject: string; text: string };
    }
  | { skip: string }
  | { defer: number; reason: string };

/** Run one playbook period. The duplicate guard is taken only once the message is ready. */
export async function runPlaybook(
  deps: OpsDeps,
  payload: { id: number; periodKey: string; dueAt?: string; manual?: boolean },
): Promise<RunResult> {
  const pb = await getPlaybook(deps.db, payload.id);
  if (!pb) return { status: "skipped", reason: "schedule deleted" };
  if (!payload.manual && !pb.enabled)
    return { status: "skipped", reason: "schedule disabled" };
  const now = nowOf(deps);
  await deps.db.execute(
    sql`UPDATE playbooks SET last_run_at = ${now.toISOString()}, sending_state = 'preparing' WHERE id = ${pb.id}`,
  );
  if (pb.metric === "payroll" && !payload.manual)
    return runPayrollDeliveries(deps, pb);
  let composed: Composed;
  try {
    composed = await compose(deps, pb, payload);
  } catch (e) {
    return record(deps, pb, payload.periodKey, {
      status: "failed",
      error: (e as Error).message,
      retryInSec: deps.s4.sendRetryMin * 60,
    });
  }
  if ("defer" in composed) {
    await deps.db.execute(
      sql`UPDATE playbooks SET sending_state = ${`waiting: ${composed.reason}`} WHERE id = ${pb.id}`,
    );
    return {
      status: "deferred",
      retryInSec: composed.defer,
      reason: composed.reason,
    };
  }
  if ("skip" in composed) {
    const claim = await claimSend(
      deps.db,
      pb.id,
      payload.periodKey,
      !!payload.manual,
      deps.s4.sendMaxAttempts,
    );
    if (claim)
      await finishSend(deps.db, claim.id, "skipped", { error: composed.skip });
    return record(deps, pb, payload.periodKey, {
      status: "skipped",
      reason: composed.skip,
    });
  }
  return deliver(deps, pb, payload.periodKey, !!payload.manual, composed);
}

async function deliver(
  deps: OpsDeps,
  pb: PlaybookRow,
  periodKey: string,
  manual: boolean,
  c: Extract<Composed, { message: unknown }>,
): Promise<RunResult> {
  const claim = await claimSend(
    deps.db,
    pb.id,
    periodKey,
    manual,
    deps.s4.sendMaxAttempts,
  );
  if (!claim)
    return record(deps, pb, periodKey, {
      status: "skipped",
      reason: "already sent (or in progress) for this period",
    });
  const to = deliveryList(pb.creator_email, pb.recipients);
  await deps.db.execute(
    sql`UPDATE playbooks SET sending_state = 'sending', attempts = ${claim.attempts} WHERE id = ${pb.id}`,
  );
  try {
    if (!deps.mailer.configured)
      throw new Error(
        `Email is not configured (${deps.mailer.reason ?? "SMTP settings missing"}).`,
      );
    await deps.mailer.send({ ...c.message, to });
    await finishSend(deps.db, claim.id, "sent", {
      artifactId: c.artifactId,
      recipients: to,
      subject: c.message.subject,
    });
    if (c.alert) await sendAlert(deps, c.alert.subject, c.alert.text);
    return record(deps, pb, periodKey, {
      status: "sent",
      subject: c.message.subject,
      recipients: to,
      artifactId: c.artifactId,
    });
  } catch (e) {
    const error = (e as Error).message.slice(0, 500);
    await finishSend(deps.db, claim.id, "failed", {
      error,
      artifactId: c.artifactId,
      recipients: to,
      subject: c.message.subject,
    });
    const retry =
      claim.attempts < deps.s4.sendMaxAttempts
        ? deps.s4.sendRetryMin * 60
        : null;
    if (!retry)
      await sendAlert(
        deps,
        `Delivery failed: ${pb.name}`,
        `Schedule #${pb.id} (${pb.metric}) period ${periodKey} failed after ${claim.attempts} attempt(s): ${error}`,
      );
    return record(deps, pb, periodKey, {
      status: "failed",
      error,
      retryInSec: retry,
    });
  }
}

async function record(
  deps: OpsDeps,
  pb: PlaybookRow,
  periodKey: string,
  r: RunResult,
): Promise<RunResult> {
  const sent = r.status === "sent";
  await deps.db.execute(sql`
    UPDATE playbooks SET last_result = ${JSON.stringify(r)}::jsonb, last_error = ${r.status === "failed" ? r.error : null},
      sending_state = ${r.status === "failed" && r.retryInSec ? "retry scheduled" : r.status},
      last_period_key = ${periodKey},
      last_sent_at = CASE WHEN ${sent} THEN now() ELSE last_sent_at END,
      last_artifact_id = CASE WHEN ${sent} THEN ${sent ? r.artifactId : null}::int ELSE last_artifact_id END,
      updated_at = now()
    WHERE id = ${pb.id}`);
  return r;
}

const pdfAttachment = (name: string, bytes: Uint8Array) => ({
  filename: name,
  contentType: "application/pdf",
  content: bytes,
});
const csvAttachment = (name: string, text: string) => ({
  filename: name,
  contentType: "text/csv",
  content: text,
});
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

async function compose(
  deps: OpsDeps,
  pb: PlaybookRow,
  payload: { periodKey: string; dueAt?: string; manual?: boolean },
): Promise<Composed> {
  const now = nowOf(deps);
  const today = practiceClock(now, deps.tz).date;
  switch (pb.metric) {
    case "daily-snapshot":
      return composeSnapshot(deps, pb, payload, today, now);
    case "morning-schedule":
      return composeMorning(deps, pb, payload, today);
    case "ar-aging":
      return composeAr(deps, pb, today);
    case "production-collections":
      return composeProdColl(deps, pb, payload, today);
    case "payroll":
      return composePayrollManual(deps, pb);
  }
}

async function composeSnapshot(
  deps: OpsDeps,
  pb: PlaybookRow,
  payload: { periodKey: string; dueAt?: string; manual?: boolean },
  today: string,
  now: Date,
): Promise<Composed> {
  // Manual Run now: stored/saved figures only, never a new pull.
  const sendDate = payload.manual ? today : payload.periodKey;
  const date = payload.manual
    ? today
    : snapshotReportDate(pb.cadence, sendDate);
  let sheet = null;
  const saved = await readFrozen(deps.db, SNAPSHOT_KIND, date);
  if (saved) sheet = sheetFromArtifact(saved);
  else if (!payload.manual && date === sendDate) {
    const cut = rowsOf<{ state: string; cutoff_at: string }>(
      await deps.db.execute(
        sql`SELECT state, cutoff_at FROM snapshot_cutoffs WHERE report_date = ${date}`,
      ),
    )[0];
    const waited = payload.dueAt
      ? now.getTime() - Date.parse(payload.dueAt)
      : 0;
    if (cut && waited < 6 * 3600000)
      return { defer: 60, reason: "waiting for the cutoff sheet to be saved" };
  }
  sheet ??= await getSheet({
    db: deps.db,
    date,
    today,
    tz: deps.tz,
    offices: deps.offices,
    rs: deps.report,
    live: false,
    now,
  });
  const pdf = renderSnapshotPdf(sheet);
  const incomplete = !sheet.complete;
  const affected = sheet.incomplete.filter(
    (o) => !o.reasons.some((r) => r.startsWith("Not configured")),
  );
  const subject = `${incomplete ? "[DATA INCOMPLETE] " : ""}Daily SnapShot — ${fmtLongDate(date)}`;
  const t = sheet.totals;
  const text = [
    `Daily SnapShot for ${fmtLongDate(date)} (${sheet.tz}).`,
    sheetStatusLine(sheet),
    "",
    `Group MTD net production: ${usdCents(t.mtdProduction)}`,
    `Group MTD practice collections: ${usdCents(t.mtdCollections)}`,
    `Group MTD new patients: ${t.mtdNewPatients ?? "unavailable"}`,
    `Group net production ${date}: ${t.dayProduction === null ? "unavailable" : usdCents(t.dayProduction)}`,
    `Group practice collections ${date}: ${t.dayCollections === null ? "unavailable" : usdCents(t.dayCollections)}`,
    "",
    incomplete
      ? "DATA INCOMPLETE — affected offices:"
      : "All configured offices reported.",
    ...affected.map((o) => `  ${o.code} ${o.name}: ${o.reasons.join(" ")}`),
    "",
    "The attached PDF is the same saved sheet shown in the app.",
  ].join("\n");
  const artifactId = await insertArtifact(deps.db, {
    kind: `${SNAPSHOT_KIND}-pdf`,
    format: "pdf",
    periodKey: date,
    periodFrom: `${monthOf(date)}-01`,
    periodTo: date,
    content: b64(pdf.bytes),
    meta: {
      playbookId: pb.id,
      sourceArtifactId: sheet.saved?.artifactId ?? null,
      mode: sheet.mode,
      complete: sheet.complete,
    },
    jobRef: `playbook:${pb.id}`,
    capturedAt: sheet.saved?.capturedAt
      ? new Date(sheet.saved.capturedAt)
      : now,
    complete: sheet.complete,
  });
  return {
    message: {
      subject,
      text,
      attachments: [pdfAttachment(`daily-snapshot-${date}.pdf`, pdf.bytes)],
    },
    artifactId,
    alert: incomplete
      ? {
          subject: `Daily SnapShot ${date} incomplete`,
          text: sheet.offices
            .filter((o) => o.state !== "ok" && o.state !== "unconfigured")
            .map(
              (o) =>
                `${o.code} (${o.state}): ${o.reasons.join(" ")}\n  remedies: ${o.remedies.join(" | ") || "none"}\n  notices: ${o.notices.join(" | ") || "none"}\n  sources: ${JSON.stringify(o.sourceTimes)}`,
            )
            .join("\n"),
        }
      : undefined,
  };
}

async function composeMorning(
  deps: OpsDeps,
  pb: PlaybookRow,
  payload: { manual?: boolean; periodKey: string; dueAt?: string },
  today: string,
): Promise<Composed> {
  const date = payload.manual ? today : payload.periodKey;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const all = sheetOffices(deps.offices);
  const results: MorningOfficeResult[] = [];
  for (const slug of pb.offices) {
    const so = all.find((x) => x.slug === slug);
    const o = so?.office;
    const base = { slug, code: so?.code ?? slug, name: so?.name ?? slug };
    if (!o || o.status !== "configured") {
      results.push({
        ...base,
        ok: false,
        attempts: 0,
        error: "Office is not configured",
      });
      continue;
    }
    let attempts = 0;
    let err = "";
    for (;;) {
      attempts++;
      try {
        // Direct read at send time (read-only ShortQuery).
        const schedule = await readOfficeSchedule(
          clientFor(deps, o),
          date,
          deps.report.ledgerMaxPages,
        );
        results.push({
          ...base,
          ok: true,
          attempts,
          schedule,
          readAt: practiceClock(nowOf(deps), deps.tz).hhmm,
        });
        break;
      } catch (e) {
        err = (e as Error).message;
        if (attempts >= 2) {
          results.push({ ...base, ok: false, attempts, error: err });
          break;
        }
        await sleep(deps.s4.morningRetrySec * 1000);
      }
    }
  }
  const read = results.filter((r) => r.ok);
  const appts = read.reduce((s, r) => s + (r.schedule?.appts.length ?? 0), 0);
  if (
    !payload.manual &&
    results.length > 0 &&
    read.length === results.length &&
    appts === 0
  )
    return { skip: "No appointments in any selected office" };
  const failed = results.filter((r) => !r.ok);
  const pdf = renderMorningPdf(date, results);
  const artifactId = await insertArtifact(deps.db, {
    kind: "morning-schedule-pdf",
    format: "pdf",
    periodKey: date,
    content: b64(pdf.bytes),
    meta: {
      playbookId: pb.id,
      offices: results.map((r) => ({
        slug: r.slug,
        ok: r.ok,
        attempts: r.attempts,
        appointments: r.schedule?.appts.length ?? 0,
      })),
    },
    jobRef: `playbook:${pb.id}`,
    capturedAt: nowOf(deps),
    complete: failed.length === 0,
  });
  return {
    message: {
      subject: `${failed.length ? "[INCOMPLETE] " : ""}Morning schedule — ${fmtLongDate(date)}${failed.length ? ` (${failed.length} office${failed.length > 1 ? "s" : ""} unavailable)` : ""}`,
      text: [
        `Appointment book for ${fmtLongDate(date)}, read from Open Dental at send time.`,
        ...results.map(
          (r) =>
            `  ${r.code}: ${r.ok ? `${r.schedule?.appts.length ?? 0} appointments (read at ${r.readAt ?? "send time"})` : "unavailable — see the PDF page"}`,
        ),
        ...(failed.length
          ? [
              "",
              `This email is incomplete: we could not read the appointment book for ${failed.map((f) => f.code).join(", ")} from Open Dental this morning, even after trying again. Please check ${failed.length > 1 ? "those schedules" : "that schedule"} in Open Dental directly. Our technical team has been notified.`,
            ]
          : []),
      ].join("\n"),
      attachments: [pdfAttachment(`morning-schedule-${date}.pdf`, pdf.bytes)],
    },
    artifactId,
    alert: failed.length
      ? {
          subject: `Morning schedule ${date}: ${failed.length} office(s) unreadable`,
          text: failed
            .map((f) => `${f.slug}: ${f.attempts} attempt(s); ${f.error}`)
            .join("\n"),
        }
      : undefined,
  };
}

async function composeAr(
  deps: OpsDeps,
  pb: PlaybookRow,
  today: string,
): Promise<Composed> {
  const offices = sheetOffices(deps.offices).filter(
    (o) => o.office && (pb.offices.length ? pb.offices.includes(o.slug) : true),
  );
  const rows: unknown[][] = [
    [
      "Office",
      "Office name",
      "Read date",
      "As of",
      "0-30",
      "31-60",
      "61-90",
      "Over 90",
      "Total",
      "Status",
    ],
  ];
  const lines: string[] = [];
  for (const o of offices) {
    const ar = await readAr(deps.db, o.slug);
    const t = ar.totals as unknown as Record<string, number> | null;
    const read = ar.fetchedAt ? new Date(ar.fetchedAt).toISOString() : "";
    if (!t) {
      rows.push([
        o.code,
        o.name,
        read,
        ar.asOf ?? "",
        "",
        "",
        "",
        "",
        "",
        `unavailable${ar.lastError ? `: ${ar.lastError}` : ""}`,
      ]);
      lines.push(`${o.code}: unavailable`);
      continue;
    }
    const v = (k: string) =>
      typeof t[k] === "number" ? cents(t[k]) : "unavailable";
    rows.push([
      o.code,
      o.name,
      read,
      ar.asOf ?? "",
      v("bal0_30"),
      v("bal31_60"),
      v("bal61_90"),
      v("balOver90"),
      v("balTotal"),
      ar.lastError ? `stale: ${ar.lastError}` : "ok",
    ]);
    lines.push(
      `${o.code}: total ${v("balTotal")} (read ${read.slice(0, 16).replace("T", " ")} UTC, as of ${ar.asOf})`,
    );
  }
  const csv = `${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
  return {
    message: {
      subject: `AR Aging — ${fmtLongDate(today)}`,
      text: [
        "AR aging by office (each office's read date shown):",
        ...lines,
      ].join("\n"),
      attachments: [csvAttachment(`ar-aging-${today}.csv`, csv)],
    },
    artifactId: await insertArtifact(deps.db, {
      kind: "ar-aging-csv",
      format: "csv",
      periodKey: today,
      content: csv,
      jobRef: `playbook:${pb.id}`,
      capturedAt: nowOf(deps),
    }),
  };
}

export function prodCollRange(
  cadence: Cadence,
  sendDate: string,
  manual: boolean,
): { from: string; to: string; label: string } {
  if (cadence === "daily" || manual)
    return {
      from: monthBounds(monthOf(sendDate)).first,
      to: sendDate,
      label: `month to date through ${sendDate}`,
    };
  if (cadence === "weekly")
    return {
      from: addDays(sendDate, -7),
      to: addDays(sendDate, -1),
      label: `${addDays(sendDate, -7)} – ${addDays(sendDate, -1)}`,
    };
  const m = addMonths(monthOf(sendDate), -1);
  return {
    ...monthBounds(m),
    from: monthBounds(m).first,
    to: monthBounds(m).last,
    label: m,
  };
}

async function composeProdColl(
  deps: OpsDeps,
  pb: PlaybookRow,
  payload: { periodKey: string; manual?: boolean },
  today: string,
): Promise<Composed> {
  const sendDate = payload.manual ? today : payload.periodKey;
  const range = prodCollRange(pb.cadence, sendDate, !!payload.manual);
  const offices = sheetOffices(deps.offices).filter(
    (o) =>
      o.office?.status === "configured" &&
      (pb.offices.length ? pb.offices.includes(o.slug) : true),
  );
  const rows: unknown[][] = [
    [
      "Office",
      "Office name",
      "From",
      "To",
      "Net production",
      "Practice collections",
      "Collections/production %",
      "Source",
      "Source time",
      "Notes",
    ],
  ];
  const lines: string[] = [];
  for (const o of offices) {
    const f = await officeFinancials(
      deps.db,
      o.slug,
      { from: range.from, to: range.to },
      today,
      deps.report,
      deps.tz,
    );
    const pct =
      f.production && f.collections !== null
        ? ((f.collections / f.production) * 100).toFixed(2)
        : "unavailable";
    const c = (v: number | null) => (v === null ? "unavailable" : cents(v));
    rows.push([
      o.code,
      o.name,
      range.from,
      range.to,
      c(f.production),
      c(f.collections),
      pct,
      f.source,
      f.sourceAt ?? "",
      f.notices.join(" "),
    ]);
    lines.push(
      `${o.code}: production ${usdCents(f.production)}, collections ${usdCents(f.collections)} (${f.source})${f.freshness?.reason ? ` — ${f.freshness.reason}` : ""}`,
    );
  }
  const csv = `${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
  return {
    message: {
      subject: `Production & Collections — ${range.label}`,
      text: [
        `Production & Collections per office, ${range.label}:`,
        ...lines,
      ].join("\n"),
      attachments: [
        csvAttachment(`production-collections-${range.to}.csv`, csv),
      ],
    },
    artifactId: await insertArtifact(deps.db, {
      kind: "production-collections-csv",
      format: "csv",
      periodKey: `${range.from}..${range.to}`,
      content: csv,
      jobRef: `playbook:${pb.id}`,
      capturedAt: nowOf(deps),
    }),
  };
}

async function payrollMessage(deps: OpsDeps, key: string) {
  const r = await readFrozenPayroll(deps.db, key);
  if (!r) return null;
  const atts = [
    csvAttachment(
      `payroll-${r.period.from}-${r.period.to}-summary.csv`,
      payrollSummaryCsv(r),
    ),
  ];
  if (r.dailyAllowed)
    atts.push(
      csvAttachment(
        `payroll-${r.period.from}-${r.period.to}-daily.csv`,
        payrollDailyCsv(r),
      ),
    );
  const stale = r.frozen?.staleOffices ?? [];
  return {
    message: {
      subject: `Payroll inputs (frozen) — ${r.period.label}${stale.length ? " [DATA INCOMPLETE]" : ""}`,
      text: [
        `Frozen Provider Production & Income for ${r.period.label} (reporting inputs, not a payroll calculation).`,
        `Frozen ${r.frozen?.capturedAt}${r.frozen?.late ? " (late capture)" : ""}.`,
        ...(stale.length
          ? [
              `Offices without a post-period refresh at freeze: ${stale.join(", ")}`,
            ]
          : []),
        ...r.offices
          .filter((o) => !o.available)
          .map((o) => `${o.code}: unavailable (${o.reason})`),
      ].join("\n"),
      attachments: atts,
    },
    artifactId: r.frozen?.artifactId ?? null,
  };
}

async function composePayrollManual(
  deps: OpsDeps,
  pb: PlaybookRow,
): Promise<Composed> {
  const keys = await frozenPayrollKeys(deps.db, pb, null);
  const last = keys[keys.length - 1];
  if (!last) return { skip: "No frozen payroll period yet" };
  const m = await payrollMessage(deps, last.period_key);
  return m ?? { skip: "Frozen payroll artifact missing" };
}

async function frozenPayrollKeys(
  db: Db,
  pb: PlaybookRow,
  since: string | null,
) {
  const pref = pb.options?.payrollPeriods ?? "both";
  const r = await db.execute(sql`
    SELECT period_key, created_at FROM report_artifacts WHERE kind = ${PAYROLL_KIND} AND format = 'json' AND frozen
      AND (${since}::timestamptz IS NULL OR created_at >= ${since}::timestamptz) ORDER BY created_at`);
  return rowsOf<{ period_key: string; created_at: string }>(r).filter(
    (x) =>
      pref === "both" ||
      x.period_key.startsWith(pref === "month" ? "month:" : "payperiod:"),
  );
}

/** Each newly frozen period (frozen after the schedule was created) is sent once. */
async function runPayrollDeliveries(
  deps: OpsDeps,
  pb: PlaybookRow,
): Promise<RunResult> {
  const keys = await frozenPayrollKeys(deps.db, pb, pb.created_at);
  let last: RunResult = {
    status: "skipped",
    reason: "No newly frozen payroll periods",
  };
  for (const k of keys) {
    const periodKey = `payroll:${k.period_key}`;
    const exists = rowsOf<{ status: string }>(
      await deps.db.execute(
        sql`SELECT status FROM playbook_sends WHERE playbook_id = ${pb.id} AND period_key = ${periodKey}`,
      ),
    )[0];
    if (exists && exists.status !== "failed") continue;
    const m = await payrollMessage(deps, k.period_key);
    if (!m) continue;
    last = await deliver(deps, pb, periodKey, false, m);
    if (last.status === "failed") return last;
  }
  if (last.status === "skipped") await record(deps, pb, "payroll", last);
  return last;
}

export const metricLabel = (id: string) =>
  METRICS.find((m) => m.id === id)?.label ?? id;
