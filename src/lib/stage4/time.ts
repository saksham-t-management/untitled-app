/** Practice-timezone calendar helpers (pure; default America/New_York). */
export { DEFAULT_TZ, practiceToday } from "@/lib/dates";

export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const monthOf = (d: string) => d.slice(0, 7);

export function daysInMonth(month: string): number {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function monthBounds(month: string) {
  return {
    first: `${month}-01`,
    last: `${month}-${String(daysInMonth(month)).padStart(2, "0")}`,
  };
}

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

/** 0 = Sunday … 6 = Saturday. */
export const weekdayOf = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).getUTCDay();

export const daysBetween = (a: string, b: string) =>
  Math.round(
    (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000,
  );

/** Same calendar day one year earlier (29 Feb → 28 Feb). */
export function priorYearDate(iso: string): string {
  const y = Number(iso.slice(0, 4)) - 1;
  const md = iso.slice(5);
  const month = `${y}-${md.slice(0, 2)}`;
  const day = Math.min(Number(md.slice(3)), daysInMonth(month));
  return `${month}-${String(day).padStart(2, "0")}`;
}

/** Milliseconds the zone's wall clock is ahead of UTC at an instant. */
export function tzOffsetMs(at: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const g = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const wall = Date.UTC(
    g("year"),
    g("month") - 1,
    g("day"),
    g("hour") % 24,
    g("minute"),
    g("second"),
  );
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant a practice wall-clock time (date + HH:MM) occurs. */
export function zonedInstant(date: string, hhmm: string, tz: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  let t = wall - tzOffsetMs(new Date(wall), tz);
  t = wall - tzOffsetMs(new Date(t), tz);
  return new Date(t);
}

/** Practice wall clock at an instant. */
export function practiceClock(now: Date, tz: string) {
  const local = new Date(now.getTime() + tzOffsetMs(now, tz));
  const iso = local.toISOString();
  return {
    date: iso.slice(0, 10),
    hhmm: iso.slice(11, 16),
    /** "YYYY-MM-DD HH:MM:SS" in practice time (Open Dental's format). */
    stamp: `${iso.slice(0, 10)} ${iso.slice(11, 19)}`,
    weekday: local.getUTCDay(),
  };
}

export function fmtPracticeTime(iso: string | Date | null, tz: string) {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
}

export function fmtLongDate(iso: string) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(`${iso}T00:00:00Z`));
}
