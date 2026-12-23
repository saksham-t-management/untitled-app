import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Download, Lock } from "lucide-react";
import { useMemo, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { money } from "@/components/tm/report-ui";
import {
  fmtTime,
  Panel,
  Pill,
  TmShell,
  validateRangeSearch,
} from "@/components/tm/shell";
import { api, chipCls, inputCls } from "@/components/tm/stage4";
import type { PayrollDelta, PayrollReport } from "@/lib/stage4/payroll";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/_protected/payroll")({
  validateSearch: validateRangeSearch,
  component: PayrollPage,
});

type PeriodRow = {
  kind: "month" | "payperiod" | "custom";
  key: string;
  from: string;
  to: string;
  label: string;
  freezeAt: string | null;
  status: string;
  frozen: {
    artifactId: number;
    capturedAt: string;
    late: boolean;
    label: string | null;
  } | null;
};
type Periods = {
  months: PeriodRow[];
  payPeriods: PeriodRow[];
  earlier: PeriodRow[];
};
type ReportResponse = {
  report: PayrollReport;
  frozenAvailable: boolean;
  compare: PayrollDelta[] | null;
  dailyNotice: string | null;
};

const COLS = [
  ["production", "Production"],
  ["adjustments", "Adjustments"],
  ["writeoff", "Write-off"],
  ["totProd", "Tot Prod"],
  ["ptIncome", "Pt Income"],
  ["unearned", "Unearned"],
  ["insIncome", "Ins Income"],
  ["totalIncome", "Total Income"],
] as const;

function PayrollPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [kind, setKind] = useState<"month" | "payperiod" | "custom">("month");
  const [key, setKey] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [source, setSource] = useState<"current" | "frozen">("current");
  const [compare, setCompare] = useState(false);
  const [days, setDays] = useState(false);
  const [hidden, setHidden] = useState<Set<string>>(new Set());

  const periods = useQuery({
    queryKey: ["payroll-periods"],
    queryFn: () => api<Periods>("/api/payroll/periods"),
  });
  const list =
    kind === "month"
      ? (periods.data?.months ?? [])
      : [
          ...(periods.data?.payPeriods ?? []),
          ...(periods.data?.earlier ?? []).filter(
            (e) => e.kind === "payperiod",
          ),
        ];
  const selected =
    kind === "custom"
      ? null
      : (list.find((p) => p.key === key) ??
        list.find((p) => p.status !== "open") ??
        list[0] ??
        null);

  const params = useMemo(() => {
    const p = new URLSearchParams();
    if (kind === "month" && selected) {
      p.set("kind", "month");
      p.set("key", selected.from.slice(0, 7));
    } else if (kind === "payperiod" && selected) {
      p.set("kind", "payperiod");
      p.set("from", selected.from);
      p.set("to", selected.to);
    } else if (kind === "custom" && from && to) {
      p.set("kind", "custom");
      p.set("from", from);
      p.set("to", to);
    } else return null;
    if (source === "frozen") p.set("source", "frozen");
    if (compare) p.set("compare", "1");
    if (days) p.set("view", "days");
    return p;
  }, [kind, selected, from, to, source, compare, days]);

  const report = useQuery({
    queryKey: ["payroll-report", params?.toString()],
    queryFn: () => api<ReportResponse>(`/api/payroll/report?${params}`),
    enabled: !!params,
  });
  const freeze = useMutation({
    mutationFn: () =>
      api<{ label: string; staleOffices: string[] }>(
        `/api/payroll/freeze?${params}`,
        { method: "POST" },
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["payroll-periods"] });
      void qc.invalidateQueries({ queryKey: ["payroll-report"] });
    },
  });

  const r = report.data?.report;
  const providerParam = (() => {
    if (!r || !hidden.size) return "";
    const keep = r.offices
      .flatMap((o) => o.rows.map((x) => `${o.slug}:${x.provNum}`))
      .filter((k) => !hidden.has(k));
    return keep.join(",");
  })();
  const csvHref = (view: "summary" | "days") => {
    if (!params) return "#";
    const p = new URLSearchParams(params);
    p.delete("compare");
    if (view === "days") p.set("view", "days");
    else p.delete("view");
    if (providerParam) p.set("providers", providerParam);
    return `/api/payroll/report.csv?${p}`;
  };
  const delta = (slug: string, prov: number) =>
    report.data?.compare?.find((d) => d.office === slug && d.provNum === prov);
  const canFreeze =
    selected &&
    !selected.frozen &&
    selected.status !== "open" &&
    kind !== "custom";

  return (
    <TmShell
      search={search}
      onSearch={(s) => navigate({ to: "/payroll", search: s })}
    >
      <h1 className="mb-1 text-lg font-semibold">Payroll</h1>
      <p className="mb-3 text-xs text-[var(--tm-muted)]">
        Provider Production & Income as reporting inputs for payroll. This page
        does not calculate compensation or submit payroll.
      </p>
      <Panel className="mb-3">
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <select
            aria-label="Report type"
            className={chipCls}
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as typeof kind);
              setKey("");
              setSource("current");
              setCompare(false);
            }}
          >
            <option value="month">Monthly report</option>
            <option value="payperiod">Pay period</option>
            <option value="custom">Custom range</option>
          </select>
          {kind !== "custom" ? (
            <select
              aria-label="Period"
              className={chipCls}
              value={selected?.key ?? ""}
              onChange={(e) => {
                setKey(e.target.value);
                setSource("current");
                setCompare(false);
              }}
            >
              {list.length === 0 && (
                <option value="">
                  {kind === "payperiod"
                    ? "No pay periods configured (see Settings)"
                    : "—"}
                </option>
              )}
              {list.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label} · {p.status}
                </option>
              ))}
            </select>
          ) : (
            <>
              <input
                type="date"
                aria-label="From"
                className={inputCls}
                value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
              <span>to</span>
              <input
                type="date"
                aria-label="To"
                className={inputCls}
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </>
          )}
          <select
            aria-label="Source"
            className={chipCls}
            value={source}
            disabled={!selected?.frozen}
            onChange={(e) => setSource(e.target.value as typeof source)}
          >
            <option value="current">Current figures</option>
            <option value="frozen">Frozen report</option>
          </select>
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={compare}
              disabled={!selected?.frozen}
              onChange={(e) => setCompare(e.target.checked)}
            />
            Changes since frozen
          </label>
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={days}
              onChange={(e) => setDays(e.target.checked)}
            />
            Daily detail
          </label>
          <a
            className={cn(chipCls, !params && "pointer-events-none opacity-50")}
            href={csvHref("summary")}
          >
            <Download className="size-3.5" /> Summary CSV
          </a>
          <a
            className={cn(
              chipCls,
              (!params || r?.dailyAllowed === false) &&
                "pointer-events-none opacity-50",
            )}
            href={csvHref("days")}
          >
            <Download className="size-3.5" /> Daily CSV
          </a>
          {canFreeze && (
            <button
              type="button"
              className={chipCls}
              disabled={freeze.isPending}
              onClick={() => freeze.mutate()}
            >
              <Lock className="size-3.5" /> Freeze now
            </button>
          )}
        </div>
        {selected && (
          <p className="mt-2 text-xs text-[var(--tm-muted)]">
            {selected.frozen
              ? `Frozen ${fmtTime(selected.frozen.capturedAt)}${selected.frozen.label ? ` · ${selected.frozen.label}` : ""}`
              : selected.freezeAt
                ? `Scheduled freeze ${fmtTime(selected.freezeAt)} · ${selected.status}`
                : selected.status}
          </p>
        )}
        {freeze.error && (
          <p className="mt-1 text-xs text-red-600">
            {(freeze.error as Error).message}
          </p>
        )}
        {freeze.data && (
          <p className="mt-1 text-xs">
            {freeze.data.label} saved
            {freeze.data.staleOffices.length
              ? ` · not refreshed after period end: ${freeze.data.staleOffices.join(", ")}`
              : ""}
            .
          </p>
        )}
      </Panel>
      {(periods.isLoading || report.isLoading) && (
        <Skeleton className="h-64 w-full" />
      )}
      {report.error && (
        <p className="text-[13px] text-red-600">
          {(report.error as Error).message}
        </p>
      )}
      {r && (
        <>
          {r.frozen && (
            <p className="mb-3 rounded-md border border-[var(--tm-border)] bg-[var(--tm-card)] px-3 py-2 text-xs">
              <Pill tone="ok">Frozen</Pill> artifact #{r.frozen.artifactId} ·
              captured {fmtTime(r.frozen.capturedAt)}
              {r.frozen.manual
                ? r.frozen.late
                  ? " · manual late capture"
                  : " · manual capture"
                : ""}
              {r.frozen.staleOffices.length > 0 &&
                ` · offices without a post-period refresh: ${r.frozen.staleOffices.join(", ")}`}
            </p>
          )}
          {report.data?.dailyNotice && days && (
            <p className="mb-3 text-xs text-[var(--tm-muted)]">
              {report.data.dailyNotice}
            </p>
          )}
          {r.offices.map((o) => (
            <Panel
              key={o.slug}
              title={`${o.code} · ${o.name}`}
              className="mb-3"
            >
              {!o.available ? (
                <p className="text-[13px] text-[var(--tm-muted)]">
                  Unavailable: {o.reason}
                </p>
              ) : (
                <>
                  <p className="mb-1 text-xs text-[var(--tm-muted)]">
                    Source:{" "}
                    {o.source === "ledger"
                      ? "complete ledger"
                      : "raw synced data (fallback)"}{" "}
                    · {fmtTime(o.sourceAt)}
                    {o.stale
                      ? " · not refreshed after period end at freeze"
                      : ""}
                  </p>
                  {o.warnings.length > 0 && (
                    <p className="mb-1 text-xs text-amber-700 dark:text-amber-300">
                      {o.warnings.join(" ")}
                    </p>
                  )}
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="text-xs">Include</TableHead>
                          <TableHead className="text-xs">Provider</TableHead>
                          {COLS.map(([, l]) => (
                            <TableHead key={l} className="text-right text-xs">
                              {l}
                            </TableHead>
                          ))}
                          <TableHead className="text-right text-xs">
                            Days worked
                          </TableHead>
                          {report.data?.compare && (
                            <TableHead className="text-right text-xs">
                              Δ Tot Prod
                            </TableHead>
                          )}
                          {report.data?.compare && (
                            <TableHead className="text-right text-xs">
                              Δ Total Income
                            </TableHead>
                          )}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {o.rows.map((p) => {
                          const k = `${o.slug}:${p.provNum}`;
                          const d = delta(o.slug, p.provNum);
                          return (
                            <TableRow
                              key={k}
                              className={cn(hidden.has(k) && "opacity-50")}
                            >
                              <TableCell>
                                <input
                                  type="checkbox"
                                  aria-label={`Include ${p.label}`}
                                  checked={!hidden.has(k)}
                                  onChange={() =>
                                    setHidden((h) => {
                                      const n = new Set(h);
                                      if (n.has(k)) n.delete(k);
                                      else n.add(k);
                                      return n;
                                    })
                                  }
                                />
                              </TableCell>
                              <TableCell className="text-[13px]">
                                {p.label}
                                {p.hidden ? " (hidden)" : ""}
                              </TableCell>
                              {COLS.map(([c]) => (
                                <TableCell
                                  key={c}
                                  className="text-right tabular-nums text-[13px]"
                                >
                                  {money(p[c])}
                                </TableCell>
                              ))}
                              <TableCell className="text-right tabular-nums text-[13px]">
                                {p.daysWorked ?? "—"}
                              </TableCell>
                              {report.data?.compare && (
                                <TableCell className="text-right tabular-nums text-[13px]">
                                  {money(d?.totProd ?? null)}
                                </TableCell>
                              )}
                              {report.data?.compare && (
                                <TableCell className="text-right tabular-nums text-[13px]">
                                  {money(d?.totalIncome ?? null)}
                                </TableCell>
                              )}
                            </TableRow>
                          );
                        })}
                        {o.totals && (
                          <TableRow className="font-semibold">
                            <TableCell />
                            <TableCell className="text-[13px]">
                              Office total
                            </TableCell>
                            {COLS.map(([c]) => (
                              <TableCell
                                key={c}
                                className="text-right tabular-nums text-[13px]"
                              >
                                {money(o.totals?.[c] ?? null)}
                              </TableCell>
                            ))}
                            <TableCell className="text-right tabular-nums text-[13px]">
                              {o.totals.daysWorked ?? "—"}
                            </TableCell>
                            {report.data?.compare && <TableCell />}
                            {report.data?.compare && <TableCell />}
                          </TableRow>
                        )}
                      </TableBody>
                    </Table>
                  </div>
                  {days && o.daily && o.daily.length > 0 && (
                    <details className="mt-2 text-[13px]">
                      <summary className="cursor-pointer text-xs text-[var(--tm-muted)]">
                        Daily detail ({o.daily.length} rows)
                      </summary>
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="text-xs">Date</TableHead>
                            <TableHead className="text-xs">Provider</TableHead>
                            <TableHead className="text-right text-xs">
                              Production
                            </TableHead>
                            <TableHead className="text-right text-xs">
                              Pt Income
                            </TableHead>
                            <TableHead className="text-right text-xs">
                              Ins Income
                            </TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {o.daily
                            .filter((x) => !hidden.has(`${o.slug}:${x.prov}`))
                            .map((x) => (
                              <TableRow key={`${x.day}-${x.prov}`}>
                                <TableCell className="text-[13px]">
                                  {String(x.day)}
                                </TableCell>
                                <TableCell className="text-[13px]">
                                  {o.rows.find(
                                    (p) => p.provNum === Number(x.prov),
                                  )?.label ?? `#${x.prov}`}
                                </TableCell>
                                <TableCell className="text-right tabular-nums text-[13px]">
                                  {money(x.production as number | null)}
                                </TableCell>
                                <TableCell className="text-right tabular-nums text-[13px]">
                                  {money(x.ptIncome as number | null)}
                                </TableCell>
                                <TableCell className="text-right tabular-nums text-[13px]">
                                  {money(x.insIncome as number | null)}
                                </TableCell>
                              </TableRow>
                            ))}
                        </TableBody>
                      </Table>
                    </details>
                  )}
                </>
              )}
            </Panel>
          ))}
        </>
      )}
    </TmShell>
  );
}
