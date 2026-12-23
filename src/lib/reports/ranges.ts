/** Report ranges: concrete, inclusive practice-calendar dates. */
import {
  isIsoDate,
  type PresetId,
  practiceToday,
  resolvePreset,
} from "@/lib/dates";

export type ReportPreset = Exclude<PresetId, "custom"> | "today" | "yesterday";

/** Views precomputed in the background for every office. */
export const PRECOMPUTED: ReportPreset[] = [
  "all",
  "last-month",
  "last-30",
  "last-90",
  "ytd",
  "last-12m",
  "today",
  "yesterday",
];

export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export type Range = { from: string | null; to: string | null };

/** Resolve a preset to concrete bounds on a given practice day. */
export function presetRange(preset: ReportPreset, today: string): Range {
  if (preset === "all") return { from: null, to: null };
  if (preset === "today") return { from: today, to: today };
  if (preset === "yesterday") {
    const y = addDays(today, -1);
    return { from: y, to: y };
  }
  const now = new Date(`${today}T12:00:00Z`);
  const r = resolvePreset(preset, { now, tz: "UTC" });
  return { from: r.from, to: r.to ?? today };
}

export type RangeRequest =
  | { kind: "preset"; preset: ReportPreset; range: Range }
  | { kind: "custom"; range: Range };

/**
 * Interpret request parameters. Explicit from/to win (custom); otherwise a
 * preset (default all-time). Invalid dates are rejected, swapped bounds fixed.
 */
export function parseRangeRequest(
  p: { preset?: string | null; from?: string | null; to?: string | null },
  now: Date,
  tz: string,
): RangeRequest | { error: string } {
  const today = practiceToday(now, tz);
  const from = p.from?.trim() || null;
  const to = p.to?.trim() || null;
  if (from || to) {
    if ((from && !isIsoDate(from)) || (to && !isIsoDate(to)))
      return { error: "from/to must be YYYY-MM-DD dates" };
    const a = from;
    const b = to;
    if (a && b && a > b) return { kind: "custom", range: { from: b, to: a } };
    return { kind: "custom", range: { from: a, to: b } };
  }
  const preset = (p.preset ?? "all") as ReportPreset;
  if (!PRECOMPUTED.includes(preset))
    return { error: `Unknown preset ${String(p.preset)}` };
  return { kind: "preset", preset, range: presetRange(preset, today) };
}
