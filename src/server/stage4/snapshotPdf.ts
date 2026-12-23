/** Branded one-page group Daily SnapShot PDF (production order). */
import { defaultOrder, type SnapshotSheet } from "@/lib/stage4/snapshot";
import { fmtLongDate, fmtPracticeTime } from "@/lib/stage4/time";
import {
  BORDER,
  BRAND,
  drawWordmark,
  hex,
  MUTED,
  PdfDoc,
  wrapText,
} from "@/server/stage4/pdf";

export const usd = (v: number | null) =>
  v === null
    ? "—"
    : v.toLocaleString("en-US", {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 0,
        minimumFractionDigits: 0,
      });
export const usdCents = (v: number | null) =>
  v === null
    ? "—"
    : v.toLocaleString("en-US", { style: "currency", currency: "USD" });
const pct = (v: number | null) => (v === null ? "—" : `${v.toFixed(1)}%`);
const cnt = (v: number | null) =>
  v === null ? "—" : v.toLocaleString("en-US");

export function sheetStatusLine(sheet: SnapshotSheet): string {
  if (sheet.saved)
    return `Saved cutoff sheet · figures as of ${fmtPracticeTime(sheet.saved.cutoffAt, sheet.tz)} · captured ${fmtPracticeTime(sheet.saved.capturedAt, sheet.tz)}${sheet.saved.late ? " (later than cutoff)" : ""}`;
  return `${sheet.mode === "live" ? "Current figures" : "Computed from stored data"} · generated ${fmtPracticeTime(sheet.generatedAt, sheet.tz)}`;
}

export function renderSnapshotPdf(sheet: SnapshotSheet): {
  bytes: Uint8Array;
  text: string;
} {
  const doc = new PdfDoc(`Daily SnapShot ${sheet.date}`);
  const W = 792;
  const H = 612;
  const p = doc.addPage(W, H);
  const M = 28;
  drawWordmark(p, M, 20);
  p.text("Daily SnapShot", W - M, 32, {
    size: 16,
    bold: true,
    color: BRAND,
    align: "right",
  });
  p.text(fmtLongDate(sheet.date), W - M, 45, { size: 9.5, align: "right" });
  p.text(sheetStatusLine(sheet), W - M, 56, {
    size: 7,
    color: MUTED,
    align: "right",
    maxWidth: 460,
  });
  let y = 70;
  if (!sheet.complete) {
    const affected = sheet.incomplete.filter(
      (o) => !o.reasons.some((r) => r.startsWith("Not configured")),
    );
    const unconf = sheet.incomplete.length - affected.length;
    const msg = `DATA INCOMPLETE — ${affected.map((o) => `${o.code}: ${o.reasons[0] ?? "incomplete"}`).join(" ") || "no reporting offices"}${unconf ? ` · ${unconf} reference office(s) not configured` : ""}`;
    const lines = wrapText(msg, W - 2 * M - 12, 7.5, true).slice(0, 3);
    const h = 6 + lines.length * 9.5;
    p.rect(M, y, W - 2 * M, h, {
      fill: hex("#fff4d6"),
      stroke: hex("#d99a00"),
      lineWidth: 0.6,
    });
    lines.forEach((l, i) => {
      p.text(l, M + 6, y + 11 + i * 9.5, {
        size: 7.5,
        bold: true,
        color: hex("#7a4b00"),
      });
    });
    y += h + 6;
  }
  const cols = [
    { label: "Office", w: 40, align: "left" as const },
    { label: "Office name", w: 166, align: "left" as const },
    { label: "MTD net prod.", w: 70, align: "right" as const },
    { label: "MTD collections", w: 72, align: "right" as const },
    { label: "MTD %", w: 44, align: "right" as const },
    { label: "MTD new pts", w: 68, align: "right" as const },
    { label: "Day net prod.", w: 66, align: "right" as const },
    { label: "Day collections", w: 70, align: "right" as const },
    { label: "Day %", w: 44, align: "right" as const },
    { label: "Projected prod.", w: 96, align: "right" as const },
  ];
  const offices = defaultOrder(sheet.offices);
  const footRoom = 150;
  const avail = H - y - footRoom - 32;
  const rowH = Math.max(10, Math.min(16, avail / (offices.length + 2)));
  const size = rowH >= 14 ? 8 : 7;
  let x = M;
  p.rect(M, y, W - 2 * M, rowH + 2, { fill: BRAND });
  for (const c of cols) {
    const tx = c.align === "right" ? x + c.w - 4 : x + 4;
    p.text(c.label, tx, y + rowH - 3, {
      size: size - 0.5,
      bold: true,
      color: [1, 1, 1],
      align: c.align,
      maxWidth: c.w - 6,
    });
    x += c.w;
  }
  y += rowH + 2;
  const drawRow = (
    vals: string[],
    o: { bold?: boolean; muted?: boolean; fill?: [number, number, number] },
  ) => {
    if (o.fill) p.rect(M, y, W - 2 * M, rowH, { fill: o.fill });
    let cx = M;
    cols.forEach((c, i) => {
      const tx = c.align === "right" ? cx + c.w - 4 : cx + 4;
      p.text(vals[i], tx, y + rowH - 3.5, {
        size,
        bold: o.bold,
        color: o.muted ? MUTED : undefined,
        align: c.align,
        maxWidth: c.w - 6,
      });
      cx += c.w;
    });
    y += rowH;
    p.line(M, y, W - M, y, BORDER, 0.4);
  };
  offices.forEach((o, i) => {
    const okRow = o.state === "ok" || o.state === "partial";
    const label =
      o.state === "unconfigured"
        ? "Not configured"
        : o.state === "pending"
          ? "Awaiting keys"
          : o.state === "unavailable"
            ? "Unavailable"
            : null;
    drawRow(
      [
        `${o.code}${o.state === "partial" ? " *" : ""}`,
        label ? `${o.name} — ${label}` : o.name,
        usd(o.mtdProduction),
        usd(o.mtdCollections),
        pct(o.mtdPct),
        cnt(o.mtdNewPatients),
        usd(o.dayProduction),
        usd(o.dayCollections),
        pct(o.dayPct),
        sheet.isToday ? usd(o.projected) : "n/a",
      ],
      { muted: !okRow, fill: i % 2 ? hex("#f6f6f3") : undefined },
    );
  });
  const t = sheet.totals;
  drawRow(
    [
      "Total",
      sheet.complete ? "Group" : "Group (reporting offices only)",
      usd(t.mtdProduction),
      usd(t.mtdCollections),
      pct(t.mtdPct),
      cnt(t.mtdNewPatients),
      usd(t.dayProduction),
      usd(t.dayCollections),
      pct(t.dayPct),
      sheet.isToday ? usd(t.projected) : "n/a",
    ],
    { bold: true, fill: hex("#e8edf4") },
  );
  // Summary block.
  y += 10;
  const s = sheet.summary;
  const left = [
    [
      "Working days",
      `${s.workingDays.elapsed} elapsed of ${s.workingDays.total} (${s.workingDays.month})`,
    ],
    [
      "Daily average (MTD ÷ elapsed days)",
      `${usd(s.dailyAverage.production)} prod · ${usd(s.dailyAverage.collections)} coll · ${s.dailyAverage.newPatients ?? "—"} new pts`,
    ],
    [
      "Monthly projection (avg × working days)",
      `${usd(s.monthlyProjection.production)} prod · ${usd(s.monthlyProjection.collections)} coll · ${s.monthlyProjection.newPatients === null ? "—" : Math.round(s.monthlyProjection.newPatients)} new pts`,
    ],
    [
      "Annualized (monthly × 12)",
      `${usd(s.annualized.production)} prod · ${usd(s.annualized.collections)} coll`,
    ],
  ];
  const right = [
    [
      `Prior year ${s.priorYear.month}: MTD daily average`,
      usd(s.priorYear.mtdDailyAverage),
    ],
    [
      `Prior year ${s.priorYear.month}: full-month production`,
      usd(s.priorYear.monthProduction),
    ],
    [
      "Monthly projection vs prior-year month",
      s.comparison.difference === null
        ? "—"
        : `${s.comparison.difference >= 0 ? "+" : ""}${usd(s.comparison.difference)} (${pct(s.comparison.pct)})`,
    ],
    [
      "Prior-year data missing for",
      s.priorYear.missingOffices.join(" ") || "none",
    ],
  ];
  const half = (W - 2 * M) / 2;
  left.forEach(([k, v], i) => {
    p.text(k, M, y + i * 12, { size: 7.5, color: MUTED });
    p.text(v, M + half - 8, y + i * 12, {
      size: 7.5,
      bold: true,
      align: "right",
      maxWidth: 200,
    });
  });
  right.forEach(([k, v], i) => {
    p.text(k, M + half + 8, y + i * 12, {
      size: 7.5,
      color: MUTED,
      maxWidth: 210,
    });
    p.text(v, W - M, y + i * 12, {
      size: 7.5,
      bold: true,
      align: "right",
      maxWidth: 140,
    });
  });
  y += 4 * 12 + 4;
  const notes = [
    "Production = provider-report Tot Prod (completed fees incl. units + adjustments − received write-offs). Collections = patient splits + insurance checks by CheckDate. New patients = first completed appointment ever. Projected = completed net production for the whole month (including later-dated entries) + treatment-planned work on appointments still Scheduled this month. “—” = unavailable (never shown as zero). * = partial data.",
    ...sheet.offices
      .filter((o) => o.state === "partial" || o.state === "unavailable")
      .map(
        (o) =>
          `${o.code}: ${[...o.reasons, ...o.remedies.map((r) => `Remedy: ${r}`)].join(" ")}`,
      ),
  ];
  const lines = notes.flatMap((n) => wrapText(n, W - 2 * M, 6.5));
  const maxLines = Math.max(0, Math.floor((H - 24 - y) / 8));
  lines.slice(0, maxLines).forEach((l, i) => {
    p.text(l, M, y + i * 8, { size: 6.5, color: MUTED });
  });
  if (lines.length > maxLines && maxLines > 0)
    p.text(
      `(${lines.length - maxLines} more note lines in the app)`,
      W - M,
      H - 24,
      { size: 6, color: MUTED, align: "right" },
    );
  p.line(M, H - 20, W - M, H - 20, BORDER, 0.5);
  p.text(
    `T Management · ${sheet.tz} · ${sheet.saved ? `artifact #${sheet.saved.artifactId}` : "not a saved sheet"}`,
    M,
    H - 10,
    { size: 6.5, color: MUTED },
  );
  p.text("Page 1 of 1", W - M, H - 10, {
    size: 6.5,
    color: MUTED,
    align: "right",
  });
  return { bytes: doc.toBytes(), text: doc.allText() };
}
