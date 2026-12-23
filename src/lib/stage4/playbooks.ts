/** Report schedules ("playbooks"): metric catalog, validation and cadence math. Pure. */
import { isEmail, isHhmm } from "@/lib/stage4Settings";
import {
  addDays,
  monthOf,
  practiceClock,
  weekdayOf,
  zonedInstant,
} from "@/lib/stage4/time";

export type Cadence = "daily" | "weekly" | "monthly";
export type MetricId =
  | "daily-snapshot"
  | "payroll"
  | "ar-aging"
  | "morning-schedule"
  | "production-collections";

export const METRICS: ReadonlyArray<{
  id: MetricId;
  label: string;
  description: string;
  cadences: Cadence[];
  offices: "none" | "optional" | "required";
  figuresAsOf: boolean;
}> = [
  {
    id: "daily-snapshot",
    label: "Daily SnapShot PDF (whole group)",
    description:
      "Branded one-page group sheet. Daily sheets cover the send day (saved at cutoff); weekly/monthly use the period-ending date.",
    cadences: ["daily", "weekly", "monthly"],
    offices: "none",
    figuresAsOf: true,
  },
  {
    id: "payroll",
    label: "Frozen payroll — Provider Production & Income",
    description:
      "Sends each newly frozen month or pay period once (summary CSV, daily CSV when allowed).",
    cadences: ["daily", "weekly", "monthly"],
    offices: "none",
    figuresAsOf: false,
  },
  {
    id: "ar-aging",
    label: "AR Aging across offices",
    description: "Email body table plus CSV, with each office's read date.",
    cadences: ["daily", "weekly", "monthly"],
    offices: "optional",
    figuresAsOf: false,
  },
  {
    id: "morning-schedule",
    label: "Morning schedule PDF",
    description:
      "Appointment book read directly from Open Dental at send time; one page per selected office. Skipped on days with no appointments.",
    cadences: ["daily"],
    offices: "required",
    figuresAsOf: false,
  },
  {
    id: "production-collections",
    label: "Production & Collections per office",
    description:
      "Per-office production and collections from stored ledger data (daily: month-to-date and the day; weekly: last 7 days; monthly: previous month).",
    cadences: ["daily", "weekly", "monthly"],
    offices: "optional",
    figuresAsOf: false,
  },
];

export const MAX_EXTRA_RECIPIENTS = 25;

export type PlaybookInput = {
  name: string;
  metric: MetricId;
  cadence: Cadence;
  sendTime: string;
  weekday: number | null;
  monthDay: number | null;
  figuresAsOf: string | null;
  offices: string[];
  recipients: string[];
  enabled: boolean;
  options: { payrollPeriods?: "month" | "payperiod" | "both" };
};

/** Validate a create/edit request. The creator is never accepted from input. */
export function validatePlaybook(
  input: unknown,
  opts: { creator: string; officeSlugs: string[] },
): PlaybookInput {
  const o = (input ?? {}) as Record<string, unknown>;
  const name = String(o.name ?? "").trim();
  if (!name || name.length > 120)
    throw new Error("Name is required (up to 120 characters).");
  const metric = METRICS.find((m) => m.id === o.metric);
  if (!metric) throw new Error("Unknown metric.");
  const cadence = o.cadence as Cadence;
  if (!metric.cadences.includes(cadence))
    throw new Error(
      `${metric.label} supports ${metric.cadences.join(", ")} only.`,
    );
  if (!isHhmm(o.sendTime))
    throw new Error("Send time must be HH:MM (24-hour, practice time).");
  let weekday: number | null = null;
  let monthDay: number | null = null;
  if (cadence === "weekly") {
    weekday = Number(o.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6)
      throw new Error("Weekly schedules need a weekday.");
  }
  if (cadence === "monthly") {
    monthDay = Number(o.monthDay);
    if (!Number.isInteger(monthDay) || monthDay < 1 || monthDay > 28)
      throw new Error("Monthly schedules need a day from 1 to 28.");
  }
  let figuresAsOf: string | null = null;
  if (
    o.figuresAsOf !== null &&
    o.figuresAsOf !== undefined &&
    o.figuresAsOf !== ""
  ) {
    if (!metric.figuresAsOf)
      throw new Error("Figures-as-of applies to the Daily SnapShot only.");
    if (!isHhmm(o.figuresAsOf)) throw new Error("Figures as of must be HH:MM.");
    if (o.figuresAsOf > (o.sendTime as string))
      throw new Error("Figures as of must not be later than the send time.");
    figuresAsOf = o.figuresAsOf as string;
  }
  const offices = Array.isArray(o.offices)
    ? [...new Set(o.offices.map(String))]
    : [];
  for (const s of offices)
    if (!opts.officeSlugs.includes(s)) throw new Error(`Unknown office ${s}.`);
  if (metric.offices === "required" && !offices.length)
    throw new Error("Select at least one office.");
  const recipients = normalizeRecipients(
    opts.creator,
    Array.isArray(o.recipients) ? o.recipients : [],
  );
  const pp = (o.options as { payrollPeriods?: unknown } | undefined)
    ?.payrollPeriods;
  return {
    name,
    metric: metric.id,
    cadence,
    sendTime: o.sendTime as string,
    weekday,
    monthDay,
    figuresAsOf,
    offices: metric.offices === "none" ? [] : offices,
    recipients,
    enabled: o.enabled !== false,
    options:
      metric.id === "payroll"
        ? { payrollPeriods: pp === "month" || pp === "payperiod" ? pp : "both" }
        : {},
  };
}

/** Additional recipients only: deduplicated, valid, at most 25, never the creator. */
export function normalizeRecipients(
  creator: string,
  extra: unknown[],
): string[] {
  const c = creator.trim().toLowerCase();
  const out: string[] = [];
  for (const e of extra) {
    const s: string = String(e ?? "")
      .trim()
      .toLowerCase();
    if (!s) continue;
    if (!isEmail(s))
      throw new Error(
        `"${String(e).slice(0, 80)}" is not a valid email address.`,
      );
    if (s !== c && !out.includes(s)) out.push(s);
  }
  if (out.length > MAX_EXTRA_RECIPIENTS)
    throw new Error(`At most ${MAX_EXTRA_RECIPIENTS} additional recipients.`);
  return out;
}

/** Delivery list: the creator's account email first (mandatory), then extras. */
export const deliveryList = (creator: string, extra: string[]) => [
  creator.toLowerCase(),
  ...extra.filter((e) => e !== creator.toLowerCase()),
];

export type Schedule = {
  cadence: Cadence;
  sendTime: string;
  weekday: number | null;
  monthDay: number | null;
};

/** Next send instant strictly after `after`, in practice time. */
export function nextDue(s: Schedule, after: Date, tz: string): Date {
  const start = practiceClock(after, tz).date;
  for (let i = 0; i < 70; i++) {
    const d = addDays(start, i);
    if (s.cadence === "weekly" && weekdayOf(d) !== s.weekday) continue;
    if (s.cadence === "monthly" && Number(d.slice(8)) !== s.monthDay) continue;
    const at = zonedInstant(d, s.sendTime, tz);
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error("No upcoming send time");
}

/** Daily: the send day. Weekly: the day before the send. Monthly: end of the previous month. */
export function snapshotReportDate(cadence: Cadence, sendDate: string): string {
  if (cadence === "daily") return sendDate;
  if (cadence === "weekly") return addDays(sendDate, -1);
  return addDays(`${monthOf(sendDate)}-01`, -1);
}
