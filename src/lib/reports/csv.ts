/** RFC 4180 CSV builders for dashboard exports (pure, browser-safe). */
import type { FinanceReport } from "@/lib/reports/finance";
import { type ProviderRow, selectionTotals } from "@/lib/reports/provider";

export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s =
    typeof v === "number" ? (Number.isFinite(v) ? String(v) : "") : String(v);
  // Neutralize spreadsheet formula injection.
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const cents = (n: number | null | undefined) =>
  n === null || n === undefined ? "" : (Math.round(n * 100) / 100).toFixed(2);

export function toCsv(rows: unknown[][]): string {
  return `${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export const FINANCE_COLUMNS = [
  "Section",
  "Date",
  "Carrier",
  "Patient #",
  "Provider",
  "Check #",
  "Amount",
  "Row type",
] as const;

export function financeCsv(r: FinanceReport): string {
  const out: unknown[][] = [[...FINANCE_COLUMNS]];
  for (const g of r.groups) {
    for (const x of g.rows)
      out.push([
        g.label,
        x.date ?? "",
        x.carrier,
        x.patNum ?? "",
        x.provider,
        x.checkNum,
        cents(x.amount),
        x.kind === "split"
          ? "Split"
          : x.kind === "payment_without_splits"
            ? "Payment without splits"
            : "Split detail unavailable",
      ]);
    out.push([
      `Subtotal: ${g.label}`,
      "",
      "",
      "",
      "",
      "",
      cents(g.subtotal),
      "",
    ]);
  }
  out.push(["Grand total", "", "", "", "", "", cents(r.total), ""]);
  return toCsv(out);
}

export const PROVIDER_COLUMNS = [
  "Provider",
  "Production",
  "Adjustments",
  "Write-off",
  "Tot Prod",
  "Pt Income",
  "Unearned Pt Income",
  "Ins Income",
  "Total Income",
] as const;

export function providerCsv(
  rows: ProviderRow[],
  selected: Set<number>,
): string {
  const out: unknown[][] = [[...PROVIDER_COLUMNS]];
  type V = number | null;
  /** Unavailable source data is written as "unavailable", never as 0. */
  const c = (v: V) => (v === null ? "unavailable" : cents(v));
  const vals = (x: {
    production: V;
    adjustments: V;
    writeoff: V;
    totProd: V;
    ptIncome: V;
    unearned: V;
    insIncome: V;
    totalIncome: V;
  }) => [
    c(x.production),
    c(x.adjustments),
    c(x.writeoff),
    c(x.totProd),
    c(x.ptIncome),
    c(x.unearned),
    c(x.insIncome),
    c(x.totalIncome),
  ];
  for (const r of rows)
    if (selected.has(r.provNum)) out.push([r.label, ...vals(r)]);
  out.push(["Total (selected)", ...vals(selectionTotals(rows, selected))]);
  return toCsv(out);
}
