export const DEFAULT_TZ = "America/New_York";

export type PresetId =
  | "all"
  | "last-month"
  | "last-30"
  | "last-90"
  | "ytd"
  | "last-12m"
  | "today"
  | "yesterday"
  | "custom";

export const PRESETS: ReadonlyArray<{ id: PresetId; label: string }> = [
  { id: "all", label: "All time" },
  { id: "last-month", label: "Last month" },
  { id: "last-30", label: "Last 30 days" },
  { id: "last-90", label: "Last 90 days" },
  { id: "ytd", label: "Year to date" },
  { id: "last-12m", label: "Last 12 months" },
  { id: "today", label: "Today" },
  { id: "yesterday", label: "Yesterday" },
  { id: "custom", label: "Custom" },
];

/** Inclusive ISO dates; null = open bound. */
export type DateRange = { from: string | null; to: string | null };

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(s: string | null | undefined): s is string {
  if (!s || !ISO.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Calendar date (YYYY-MM-DD) in the practice timezone. */
export function practiceToday(now: Date = new Date(), tz = DEFAULT_TZ): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function resolvePreset(
  preset: PresetId,
  opts: {
    now?: Date;
    tz?: string;
    from?: string | null;
    to?: string | null;
  } = {},
): DateRange {
  const today = practiceToday(opts.now, opts.tz);
  const [y, m] = today.split("-").map(Number);
  switch (preset) {
    case "all":
      return { from: null, to: null };
    case "today":
      return { from: today, to: today };
    case "yesterday": {
      const y = addDays(today, -1);
      return { from: y, to: y };
    }
    case "last-month": {
      const first = new Date(Date.UTC(y, m - 2, 1));
      const last = new Date(Date.UTC(y, m - 1, 0));
      return {
        from: first.toISOString().slice(0, 10),
        to: last.toISOString().slice(0, 10),
      };
    }
    case "last-30":
      return { from: addDays(today, -30), to: null };
    case "last-90":
      return { from: addDays(today, -90), to: null };
    case "last-12m":
      return { from: addDays(today, -365), to: null };
    case "ytd":
      return { from: `${y}-01-01`, to: null };
    case "custom": {
      const from = isIsoDate(opts.from) ? opts.from : null;
      const to = isIsoDate(opts.to) ? opts.to : null;
      if (from && to && from > to) return { from: to, to: from };
      return { from, to };
    }
  }
}

export function describeRange(r: DateRange): string {
  if (!r.from && !r.to) return "All time";
  return `${r.from ?? "…"} → ${r.to ?? "today"}`;
}
