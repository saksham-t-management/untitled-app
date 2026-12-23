/** Deterministic helpers for report calculations (no I/O). */
export type Row = Record<string, unknown>;

/** Numeric value or 0 for blanks; never NaN. */
export function num(v: unknown): number {
  const x =
    typeof v === "number" ? v : typeof v === "string" ? Number(v.trim()) : NaN;
  return Number.isFinite(x) ? x : 0;
}

/** Numeric value or null when absent / unparseable. */
export function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const x = typeof v === "number" ? v : Number(String(v).trim());
  return Number.isFinite(x) ? x : null;
}

/** Round half away from zero to cents. */
export function round2(x: number): number {
  if (!Number.isFinite(x)) return 0;
  const s = Math.sign(x);
  const r = (s * Math.round(Math.abs(x) * 100 + 1e-9)) / 100;
  return r === 0 ? 0 : r;
}

/** Percentage rounded to 0.01, or null for a zero denominator. */
export function pct(part: number, whole: number): number | null {
  if (!whole || !Number.isFinite(whole)) return null;
  const v = (part / whole) * 100;
  return Number.isFinite(v) ? round2(v) : null;
}

export function ratio(a: number, b: number): number | null {
  if (!b) return null;
  const v = a / b;
  return Number.isFinite(v) ? round2(v) : null;
}

const DAY = /^(\d{4}-\d{2}-\d{2})/;
/** Calendar date part of an Open Dental date/datetime; null for empty or 0001-01-01. */
export function day(v: unknown): string | null {
  const m = typeof v === "string" ? DAY.exec(v) : null;
  if (!m || m[1] < "1900-01-01") return null;
  return m[1];
}
export const month = (v: unknown) => day(v)?.slice(0, 7) ?? null;

export function inRange(
  d: string | null,
  r: { from: string | null; to: string | null },
) {
  if (!d) return !r.from && !r.to;
  return (!r.from || d >= r.from) && (!r.to || d <= r.to);
}

export const truthy = (v: unknown) =>
  v === true || v === 1 || /^(true|1|yes)$/i.test(String(v ?? ""));

export const intKey = (v: unknown): number | null => {
  const n = numOrNull(v);
  return n !== null && Number.isInteger(n) ? n : null;
};

/** Procedure status: TP, C, EC, EO, R, D, Cn, TPi (numeric or text). */
export function procStatus(v: unknown): string {
  const map: Record<string, string> = {
    "1": "TP",
    "2": "C",
    "3": "EC",
    "4": "EO",
    "5": "R",
    "6": "D",
    "7": "Cn",
    "8": "TPi",
    TREATPLAN: "TP",
    COMPLETE: "C",
    EXISTINGCURPROV: "EC",
    EXISTINGOTHERPROV: "EO",
    REFERRED: "R",
    DELETED: "D",
    CONDITION: "Cn",
  };
  const s = String(v ?? "").trim();
  return map[s] ?? map[s.toUpperCase()] ?? (s || "Unknown");
}

/** Claimproc status: received (1) and supplemental (4). */
export function claimprocReceived(v: unknown): boolean {
  const s = String(v ?? "")
    .trim()
    .toLowerCase();
  return s === "1" || s === "4" || s === "received" || s === "supplemental";
}
export function claimprocStatus(v: unknown): string {
  const names = [
    "NotReceived",
    "Received",
    "Preauth",
    "Adjustment",
    "Supplemental",
    "CapClaim",
    "Estimate",
    "CapComplete",
    "CapEstimate",
    "InsHist",
  ];
  const s = String(v ?? "").trim();
  return /^\d+$/.test(s) ? (names[Number(s)] ?? s) : s || "Unknown";
}

/** Appointment status names (numeric or text). */
export function aptStatus(v: unknown): string {
  const names: Record<string, string> = {
    "1": "Scheduled",
    "2": "Complete",
    "3": "UnschedList",
    "4": "ASAP",
    "5": "Broken",
    "6": "Planned",
    "7": "PtNote",
    "8": "PtNoteCompleted",
  };
  const s = String(v ?? "").trim();
  return names[s] ?? (s || "Unknown");
}

export function countBy<T>(
  items: T[],
  key: (x: T) => string | null | undefined,
  limit?: number,
): Array<{ label: string; value: number }> {
  const m = new Map<string, number>();
  for (const x of items) {
    const k = key(x);
    if (k == null || k === "") continue;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  const out = [...m]
    .map(([label, value]) => ({ label, value }))
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
  return limit ? out.slice(0, limit) : out;
}

export function sumBy<T>(
  items: T[],
  key: (x: T) => string | null | undefined,
  val: (x: T) => number,
): Array<{ label: string; value: number }> {
  const m = new Map<string, number>();
  for (const x of items) {
    const k = key(x);
    if (k == null || k === "") continue;
    m.set(k, (m.get(k) ?? 0) + val(x));
  }
  return [...m].map(([label, value]) => ({ label, value: round2(value) }));
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Whole years between an ISO birth date and an ISO as-of date. */
export function ageOn(birth: unknown, asOf: string): number | null {
  const b = day(birth);
  if (!b) return null;
  const [by, bm, bd] = b.split("-").map(Number);
  const [y, m, d] = asOf.split("-").map(Number);
  let a = y - by;
  if (m < bm || (m === bm && d < bd)) a--;
  return a >= 0 && a < 130 ? a : null;
}

export function daysBetween(from: string, to: string): number {
  return (
    Math.round(
      (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
        86400000,
    ) + 1
  );
}
