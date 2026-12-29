import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, Download, FileText } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { count, money, percent } from "@/components/tm/report-ui";
import { fmtTime, Panel, Pill } from "@/components/tm/shell";
import {
  nextSort,
  PREPARING,
  SNAPSHOT_COLUMNS,
  type SnapshotSheet,
  type SortDir,
  type SortKey,
  snapshotCsv,
  sortOffices,
} from "@/lib/stage4/snapshot";
import { cn } from "@/lib/utils";

export const chipCls =
  "inline-flex h-7 items-center gap-1 rounded-md border border-[var(--tm-border)] bg-[var(--tm-card)] px-2.5 text-[13px] text-[var(--tm-text)] transition-colors hover:border-[var(--tm-brand)] disabled:cursor-not-allowed disabled:opacity-50";
export const inputCls =
  "h-7 rounded-md border border-[var(--tm-border)] bg-[var(--tm-card)] px-2 text-[13px] text-[var(--tm-text)]";

/** The app server did not answer; the hosting layer replied in its place. */
export class ServerUnavailableError extends Error {}

/** JSON request to the Stage 4 API (same-origin, platform session cookie). */
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await r.text();
  let body = {} as T & { error?: string };
  try {
    if (text) body = JSON.parse(text);
  } catch {
    // Gateways answer in plain text or HTML while the app is unreachable.
    if (r.ok || r.status >= 500)
      throw new ServerUnavailableError(
        "The server is temporarily unavailable. Please try again in a moment.",
      );
  }
  if (!r.ok) throw new Error(body.error ?? `Request failed (${r.status})`);
  return body;
}

export function download(
  name: string,
  text: string,
  type = "text/csv;charset=utf-8",
) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const SORT_KEY = "tm.dailySnapshot.sort";
function useRememberedSort() {
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({
    key: "mtdProduction",
    dir: "desc",
  });
  useEffect(() => {
    try {
      const v = JSON.parse(localStorage.getItem(SORT_KEY) ?? "null");
      if (
        v &&
        SNAPSHOT_COLUMNS.some((c) => c.key === v.key) &&
        (v.dir === "asc" || v.dir === "desc")
      )
        setSort(v);
    } catch {
      // ignore unreadable preference
    }
  }, []);
  const update = (s: { key: SortKey; dir: SortDir }) => {
    setSort(s);
    try {
      localStorage.setItem(SORT_KEY, JSON.stringify(s));
    } catch {
      // preference is optional
    }
  };
  return [sort, update] as const;
}

type SnapshotResponse = {
  sheet: SnapshotSheet;
  today: string;
  cutoff: { state: string; cutoff_at: string } | null;
};

const fmtCell = (kind: string, v: number | string | null) =>
  typeof v === "string"
    ? v
    : kind === "money"
      ? money(v)
      : kind === "pct"
        ? percent(v)
        : count(v);

const STATE_LABEL: Record<
  string,
  { label: string; tone: "ok" | "warn" | "bad" | "muted" }
> = {
  ok: { label: "OK", tone: "ok" },
  partial: { label: "Partial", tone: "warn" },
  unavailable: { label: "Unavailable", tone: "bad" },
  unconfigured: { label: "Not configured", tone: "muted" },
  pending: { label: "Awaiting keys", tone: "muted" },
};

export function DailySnapshotCard({ configured }: { configured: string[] }) {
  const [date, setDate] = useState<string>("");
  const [live, setLive] = useState(false);
  const [sort, setSort] = useRememberedSort();
  const q = useQuery({
    queryKey: ["daily-snapshot", date, live],
    queryFn: () =>
      api<SnapshotResponse>(
        `/api/daily-snapshot?${new URLSearchParams({ ...(date ? { date } : {}), ...(live ? { live: "1" } : {}) })}`,
      ),
    retry: (failures, e) =>
      failures < (e instanceof ServerUnavailableError ? 5 : 3),
    refetchInterval: (query) =>
      query.state.status === "error" ||
      query.state.data?.sheet.incomplete.some((o) =>
        o.reasons.some((r) => r.startsWith(PREPARING)),
      )
        ? 20_000
        : 5 * 60 * 1000,
  });
  const sheet = q.data?.sheet;
  const ordered = useMemo(
    () => (sheet ? sortOffices(sheet.offices, sort.key, sort.dir) : []),
    [sheet, sort],
  );
  const today = q.data?.today ?? "";
  const pdfHref = sheet
    ? `/api/daily-snapshot.pdf?${new URLSearchParams({ date: sheet.date, ...(live ? { live: "1" } : {}) })}`
    : "#";
  const affected =
    sheet?.incomplete.filter(
      (o) => !o.reasons.some((r) => r.startsWith("Not configured")),
    ) ?? [];
  const unconfigured = (sheet?.incomplete.length ?? 0) - affected.length;

  return (
    <Panel title="Daily SnapShot" className="mb-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-[13px]">
        <label className="flex items-center gap-1.5">
          <span className="text-xs text-[var(--tm-muted)]">Reporting date</span>
          <input
            type="date"
            aria-label="Reporting date"
            className={inputCls}
            value={date || today}
            max={today || undefined}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={live}
            onChange={(e) => setLive(e.target.checked)}
          />
          <span>Show current figures</span>
        </label>
        <a
          className={cn(chipCls, !sheet && "pointer-events-none opacity-50")}
          href={pdfHref}
        >
          <FileText className="size-3.5" /> Download PDF
        </a>
        <button
          type="button"
          className={chipCls}
          disabled={!sheet}
          onClick={() =>
            sheet &&
            download(
              `daily-snapshot-${sheet.date}${sheet.mode === "saved" ? "" : "-current"}.csv`,
              snapshotCsv(sheet, ordered),
            )
          }
        >
          <Download className="size-3.5" /> Export CSV
        </button>
        {sheet && (
          <span className="ml-auto flex items-center gap-2 text-xs text-[var(--tm-muted)]">
            {sheet.mode === "saved" ? (
              <Pill tone="ok">Saved cutoff sheet</Pill>
            ) : sheet.mode === "live" ? (
              <Pill tone="muted">Current figures</Pill>
            ) : (
              <Pill tone="muted">Computed from stored data</Pill>
            )}
            {sheet.saved
              ? `Figures as of ${fmtTime(sheet.saved.cutoffAt)} · captured ${fmtTime(sheet.saved.capturedAt)}${sheet.saved.late ? " (late)" : ""}`
              : `Generated ${fmtTime(sheet.generatedAt)}`}
            {q.data?.cutoff &&
              !sheet.saved &&
              q.data.cutoff.state !== "captured" &&
              ` · cutoff ${fmtTime(q.data.cutoff.cutoff_at)} (${q.data.cutoff.state})`}
          </span>
        )}
      </div>
      {q.isLoading && <Skeleton className="h-64 w-full" />}
      {q.error && (
        <div className="mb-2 flex flex-wrap items-center gap-2 text-[13px]">
          <p className="text-red-600">
            {sheet
              ? "Could not update the Daily SnapShot; showing the last figures loaded."
              : "Could not load the Daily SnapShot."}{" "}
            {q.error.message}
          </p>
          <button
            type="button"
            className={chipCls}
            disabled={q.isFetching}
            onClick={() => q.refetch()}
          >
            {q.isFetching ? "Trying again…" : "Try again"}
          </button>
        </div>
      )}
      {sheet && (
        <>
          {!sheet.complete && (
            <p className="mb-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
              <span className="font-semibold">Data incomplete.</span>{" "}
              {affected.length
                ? affected
                    .map((o) => `${o.code}: ${o.reasons[0] ?? "incomplete"}`)
                    .join(" · ")
                : "No office is reporting yet."}
              {unconfigured > 0 &&
                ` · ${unconfigured} reference office(s) not configured`}
            </p>
          )}
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  {SNAPSHOT_COLUMNS.map((c) => (
                    <TableHead
                      key={c.key}
                      className={cn(
                        "text-xs",
                        c.kind !== "text" && "text-right",
                      )}
                    >
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 transition-colors hover:text-[var(--tm-brand)]"
                        onClick={() => setSort(nextSort(sort, c.key))}
                      >
                        {c.label}
                        {sort.key === c.key &&
                          (sort.dir === "asc" ? (
                            <ArrowUp className="size-3" />
                          ) : (
                            <ArrowDown className="size-3" />
                          ))}
                      </button>
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {ordered.map((o) => {
                  const st = STATE_LABEL[o.state];
                  const reporting = o.state === "ok" || o.state === "partial";
                  return (
                    <TableRow
                      key={o.slug}
                      className={cn(!reporting && "text-[var(--tm-muted)]")}
                    >
                      <TableCell className="text-[13px] font-medium">
                        {configured.includes(o.slug) ? (
                          <Link
                            to="/office/$slug"
                            params={{ slug: o.slug }}
                            search={{}}
                            className="text-[var(--tm-brand)] hover:underline"
                          >
                            {o.code}
                          </Link>
                        ) : (
                          o.code
                        )}
                      </TableCell>
                      <TableCell className="text-[13px]">
                        <span className="mr-1.5">{o.name}</span>
                        {o.state !== "ok" && (
                          <span title={[...o.reasons, ...o.notices].join("\n")}>
                            <Pill tone={st.tone}>{st.label}</Pill>
                          </span>
                        )}
                        {o.state === "ok" && o.notices.length > 0 && (
                          <span title={o.notices.join("\n")}>
                            <Pill tone="muted">notice</Pill>
                          </span>
                        )}
                      </TableCell>
                      {SNAPSHOT_COLUMNS.slice(2).map((c) => (
                        <TableCell
                          key={c.key}
                          className="text-right tabular-nums text-[13px]"
                        >
                          {c.key === "projected" && !sheet.isToday
                            ? "n/a"
                            : fmtCell(c.kind, o[c.key] as number | null)}
                        </TableCell>
                      ))}
                    </TableRow>
                  );
                })}
                <TableRow className="bg-[var(--tm-page)] font-semibold">
                  <TableCell className="text-[13px]">Total</TableCell>
                  <TableCell className="text-[13px]">
                    {sheet.complete ? "Group" : "Reporting offices only"}
                  </TableCell>
                  {SNAPSHOT_COLUMNS.slice(2).map((c) => (
                    <TableCell
                      key={c.key}
                      className="text-right tabular-nums text-[13px]"
                    >
                      {c.key === "projected" && !sheet.isToday
                        ? "n/a"
                        : fmtCell(
                            c.kind,
                            sheet.totals[c.key as keyof typeof sheet.totals],
                          )}
                    </TableCell>
                  ))}
                </TableRow>
              </TableBody>
            </Table>
          </div>
          <SnapshotSummary sheet={sheet} />
        </>
      )}
    </Panel>
  );
}

function SnapshotSummary({ sheet }: { sheet: SnapshotSheet }) {
  const s = sheet.summary;
  const rows: Array<[string, string]> = [
    [
      "Working days",
      `${s.workingDays.elapsed} elapsed of ${s.workingDays.total} in ${s.workingDays.month}`,
    ],
    [
      "Daily average (MTD ÷ elapsed working days)",
      `${money(s.dailyAverage.production)} production · ${money(s.dailyAverage.collections)} collections · ${s.dailyAverage.newPatients ?? "—"} new patients`,
    ],
    [
      "Monthly projection (daily average × working days)",
      `${money(s.monthlyProjection.production)} production · ${money(s.monthlyProjection.collections)} collections`,
    ],
    [
      "Annualized (monthly projection × 12)",
      `${money(s.annualized.production)} production · ${money(s.annualized.collections)} collections`,
    ],
    [
      `Prior year ${s.priorYear.month}`,
      `MTD daily average ${money(s.priorYear.mtdDailyAverage)} · full month ${money(s.priorYear.monthProduction)}${s.priorYear.missingOffices.length ? ` · missing for ${s.priorYear.missingOffices.join(" ")}` : ""}`,
    ],
    [
      "Monthly projection vs prior-year month",
      s.comparison.difference === null
        ? "—"
        : `${s.comparison.difference >= 0 ? "+" : ""}${money(s.comparison.difference)} (${percent(s.comparison.pct)})`,
    ],
  ];
  return (
    <div className="mt-3 grid gap-x-6 gap-y-1 text-[13px] md:grid-cols-2">
      {rows.map(([k, v]) => (
        <div
          key={k}
          className="flex justify-between gap-3 border-b border-[var(--tm-border)] py-1"
        >
          <span className="text-xs text-[var(--tm-muted)]">{k}</span>
          <span className="text-right tabular-nums">{v}</span>
        </div>
      ))}
      <p className="col-span-full mt-1 text-xs text-[var(--tm-muted)]">
        Production = provider-report Tot Prod. Collections = patient splits +
        insurance checks by check date. New patients = first completed
        appointment ever. Projected production (today's sheet) = completed
        month-to-date net production + treatment-planned work on appointments
        still Scheduled this month — separate from the working-day projection
        above. Refreshes every five minutes.
      </p>
    </div>
  );
}

type CheckRun = {
  id: number;
  kind: "report" | "copy";
  status: string;
  trigger: string;
  started_at: string;
  finished_at: string | null;
  offices: Record<
    string,
    {
      status: string;
      findings?: number;
      error?: string;
      resources?: Record<string, { checked: boolean; reason?: string }>;
    } | null
  >;
  findings: Array<Record<string, unknown>>;
  summary: { label?: string; notCovered?: string[] };
  error: string | null;
};

export function DataChecksPanel({ office }: { office?: string }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["data-checks", office ?? ""],
    queryFn: () =>
      api<{
        enabled: boolean;
        schedule: { report: string; copy: string; timezone: string };
        runs: CheckRun[];
        queued: string[];
      }>(
        `/api/data-checks${office ? `?location=${encodeURIComponent(office)}` : ""}`,
      ),
    refetchInterval: 60000,
  });
  const run = useMutation({
    mutationFn: (kind: "report" | "copy") =>
      api(`/api/data-checks/run?kind=${kind}`, { method: "POST" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["data-checks"] }),
  });
  if (q.isLoading) return <Skeleton className="h-24 w-full" />;
  if (q.error)
    return (
      <p className="text-[13px] text-red-600">
        Data checks unavailable: {(q.error as Error).message}
      </p>
    );
  const d = q.data;
  if (!d) return null;
  const label = {
    report: "Report reconciliation",
    copy: "Copy check",
  } as const;
  return (
    <Panel title="Data checks" className="mb-3">
      <p className="mb-2 text-xs text-[var(--tm-muted)]">
        {d.enabled
          ? `Scheduled daily: reconciliation ${d.schedule.report}, copy check ${d.schedule.copy} (${d.schedule.timezone}).`
          : "Scheduled checks are off (DATA_CHECKS=false); manual runs still work."}
      </p>
      <div className="grid gap-3 md:grid-cols-2">
        {(["report", "copy"] as const).map((k) => {
          const r = d.runs.find((x) => x.kind === k);
          const off = office && r ? r.offices[office] : null;
          return (
            <div
              key={k}
              className="rounded-md border border-[var(--tm-border)] p-3 text-[13px]"
            >
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="font-medium">{label[k]}</span>
                {!office && (
                  <button
                    type="button"
                    className={chipCls}
                    disabled={
                      run.isPending ||
                      d.queued.includes(k) ||
                      r?.status === "running"
                    }
                    onClick={() => run.mutate(k)}
                  >
                    {d.queued.includes(k)
                      ? "Queued"
                      : r?.status === "running"
                        ? "Running"
                        : "Run now"}
                  </button>
                )}
              </div>
              {!r ? (
                <p className="text-xs text-[var(--tm-muted)]">Not run yet.</p>
              ) : (
                <>
                  <p className="text-xs text-[var(--tm-muted)]">
                    <Pill
                      tone={
                        r.status === "ok"
                          ? "ok"
                          : r.status === "running"
                            ? "muted"
                            : "warn"
                      }
                    >
                      {r.status}
                    </Pill>{" "}
                    {r.trigger} · {fmtTime(r.finished_at ?? r.started_at)}
                    {office && off
                      ? ` · this office: ${off.status}${off.error ? ` (${off.error})` : ""}`
                      : ""}
                  </p>
                  {r.summary?.label && (
                    <p className="mt-1 text-xs text-[var(--tm-muted)]">
                      {r.summary.label}
                    </p>
                  )}
                  {r.findings.length > 0 && (
                    <ul className="mt-1 max-h-40 overflow-auto text-xs">
                      {r.findings.slice(0, 12).map((f, i) => (
                        <li
                          key={`${r.id}-${String(f.office)}-${String(f.window ?? f.resource)}-${String(f.measure ?? f.kind)}-${String(f.provider ?? f.id ?? i)}`}
                          className="border-t border-[var(--tm-border)] py-0.5"
                        >
                          {k === "report"
                            ? `${f.office} · ${f.window} · ${f.measure}${f.provider ? ` (${f.provider})` : ""}: app ${f.app ?? "unavailable"} vs QR62314 ${f.baseline ?? "unavailable"}${f.note ? ` — ${f.note}` : ""}`
                            : `${f.office} · ${f.resource} ${f.day} · ${f.kind} record #${f.id}`}
                        </li>
                      ))}
                    </ul>
                  )}
                  {!office &&
                    (["unreachable", "could not run"] as const).map((st) =>
                      Object.entries(r.offices).some(
                        ([, o]) => o?.status === st,
                      ) ? (
                        <p key={st} className="mt-1 text-xs text-red-600">
                          {st === "unreachable"
                            ? "Unreachable"
                            : "Report could not run"}
                          :{" "}
                          {Object.entries(r.offices)
                            .filter(([, o]) => o?.status === st)
                            .map(([s]) => s)
                            .join(", ")}
                        </p>
                      ) : null,
                    )}
                  {r.summary?.notCovered && (
                    <p className="mt-1 text-xs text-[var(--tm-muted)]">
                      Not covered: {r.summary.notCovered.join(" ")}
                    </p>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
      {run.error && (
        <p className="mt-2 text-xs text-red-600">
          {(run.error as Error).message}
        </p>
      )}
    </Panel>
  );
}
