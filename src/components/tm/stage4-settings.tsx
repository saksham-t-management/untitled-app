import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock, Play, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { fmtTime, Panel, Pill } from "@/components/tm/shell";
import { api, chipCls, inputCls } from "@/components/tm/stage4";
import type { PayrollSettings } from "@/lib/stage4/payroll";
import { type Cadence, METRICS, type MetricId } from "@/lib/stage4/playbooks";
import type { SnapshotSettings } from "@/lib/stage4/snapshot";

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const rid = () => Math.random().toString(36).slice(2);
const label = "flex flex-col gap-1 text-xs text-[var(--tm-muted)]";

// ---------- Daily SnapShot settings ----------

type SnapResp = {
  settings: SnapshotSettings;
  timing: Record<string, number>;
  cutoffs: Array<{
    report_date: string;
    cutoff_at: string;
    state: string;
    attempts: number;
    artifact_id: number | null;
  }>;
  timezone: string;
};
type PyRow = {
  rid: string;
  office: string;
  month: string;
  production: string;
  workingDays: string;
  dailyAverage: string;
};

export function SnapshotSettingsPanel({
  offices,
}: {
  offices: Array<{ slug: string; name: string }>;
}) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["snapshot-settings"],
    queryFn: () => api<SnapResp>("/api/daily-snapshot/settings"),
  });
  const [wd, setWd] = useState<
    Array<{ rid: string; month: string; days: string }>
  >([]);
  const [closed, setClosed] = useState("");
  const [py, setPy] = useState<PyRow[]>([]);
  useEffect(() => {
    const s = q.data?.settings;
    if (!s) return;
    setWd(
      Object.entries(s.workingDays).map(([month, days]) => ({
        rid: rid(),
        month,
        days: String(days),
      })),
    );
    setClosed(s.closedDates.join("\n"));
    setPy(
      Object.entries(s.priorYear).flatMap(([office, months]) =>
        Object.entries(months).map(([month, v]) => ({
          rid: rid(),
          office,
          month,
          production: v.production?.toString() ?? "",
          workingDays: v.workingDays?.toString() ?? "",
          dailyAverage: v.dailyAverage?.toString() ?? "",
        })),
      ),
    );
  }, [q.data]);
  const save = useMutation({
    mutationFn: () => {
      const priorYear: Record<
        string,
        Record<string, Record<string, number | null>>
      > = {};
      for (const r of py) {
        if (!r.office || !r.month) continue;
        priorYear[r.office] ??= {};
        const n = (v: string) => (v.trim() === "" ? null : Number(v));
        priorYear[r.office][r.month] = {
          production: n(r.production),
          workingDays: n(r.workingDays),
          dailyAverage: n(r.dailyAverage),
        };
      }
      return api<SnapResp>("/api/daily-snapshot/settings", {
        method: "PUT",
        body: JSON.stringify({
          workingDays: Object.fromEntries(
            wd.filter((r) => r.month).map((r) => [r.month, Number(r.days)]),
          ),
          closedDates: closed.split(/[\s,]+/).filter(Boolean),
          priorYear,
        }),
      });
    },
    onSuccess: () =>
      void qc.invalidateQueries({ queryKey: ["snapshot-settings"] }),
  });
  if (q.isLoading) return <Skeleton className="h-40 w-full" />;
  if (q.error)
    return (
      <p className="text-[13px] text-red-600">{(q.error as Error).message}</p>
    );
  const t = q.data?.timing ?? {};
  return (
    <Panel title="Daily SnapShot settings" className="mb-3">
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="flex flex-col gap-2">
          <p className="text-[13px] font-medium">Working days per month</p>
          <p className="text-xs text-[var(--tm-muted)]">
            Months without an entry count weekdays, excluding closed dates.
            Prior-year months can be set too.
          </p>
          {wd.map((r, i) => (
            <div key={r.rid} className="flex items-center gap-2">
              <input
                type="month"
                aria-label="Month"
                className={inputCls}
                value={r.month}
                onChange={(e) =>
                  setWd(
                    wd.map((x, j) =>
                      j === i ? { ...x, month: e.target.value } : x,
                    ),
                  )
                }
              />
              <input
                type="number"
                aria-label="Working days"
                min={0}
                max={31}
                className={`${inputCls} w-20`}
                value={r.days}
                onChange={(e) =>
                  setWd(
                    wd.map((x, j) =>
                      j === i ? { ...x, days: e.target.value } : x,
                    ),
                  )
                }
              />
              <button
                type="button"
                className={chipCls}
                aria-label="Remove"
                onClick={() => setWd(wd.filter((_, j) => j !== i))}
              >
                <Trash2 className="size-3.5" />
              </button>
            </div>
          ))}
          <button
            type="button"
            className={`${chipCls} self-start`}
            onClick={() => setWd([...wd, { rid: rid(), month: "", days: "" }])}
          >
            <Plus className="size-3.5" /> Add month
          </button>
        </div>
        <label className={label}>
          Closed dates / holidays (one per line, YYYY-MM-DD)
          <textarea
            className="min-h-32 rounded-md border border-[var(--tm-border)] bg-[var(--tm-card)] p-2 text-[13px] text-[var(--tm-text)]"
            value={closed}
            onChange={(e) => setClosed(e.target.value)}
          />
        </label>
        <div className="flex flex-col gap-2">
          <p className="text-[13px] font-medium">Cutoff timing (environment)</p>
          <ul className="text-xs text-[var(--tm-muted)]">
            <li>
              Preparation starts {t.prepHours} h before cutoff, retries every{" "}
              {t.prepRetryMinutes} min, waits up to {t.prepMaxWaitMinutes} min.
            </li>
            <li>
              At cutoff, unavailable offices retried every{" "}
              {t.cutoffRetryMinutes} min for {t.cutoffRetryWindowMinutes} min.
            </li>
            <li>
              New patients refresh every {t.newPatientsCurrentMinutes} min;
              scheduled production every {t.scheduledProductionMinutes} min;
              prior-year cache {t.priorYearCacheDays} days.
            </li>
          </ul>
          <p className="text-[13px] font-medium">Recent cutoffs</p>
          <ul className="text-xs">
            {(q.data?.cutoffs ?? []).map((c) => (
              <li key={c.report_date}>
                {c.report_date} · {fmtTime(c.cutoff_at)} ·{" "}
                <Pill tone={c.state === "captured" ? "ok" : "muted"}>
                  {c.state}
                </Pill>
                {c.artifact_id ? ` #${c.artifact_id}` : ""}
              </li>
            ))}
            {!q.data?.cutoffs.length && (
              <li className="text-[var(--tm-muted)]">
                None yet — cutoffs come from Daily SnapShot schedules.
              </li>
            )}
          </ul>
        </div>
      </div>
      <p className="mt-4 text-[13px] font-medium">
        Prior-year overrides (take priority over cached prior-year production)
      </p>
      <div className="mt-1 flex flex-col gap-2">
        {py.map((r, i) => (
          <div key={r.rid} className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Office"
              className={chipCls}
              value={r.office}
              onChange={(e) =>
                setPy(
                  py.map((x, j) =>
                    j === i ? { ...x, office: e.target.value } : x,
                  ),
                )
              }
            >
              <option value="">Office…</option>
              {offices.map((o) => (
                <option key={o.slug} value={o.slug}>
                  {o.name}
                </option>
              ))}
            </select>
            <input
              type="month"
              aria-label="Prior-year month"
              className={inputCls}
              value={r.month}
              onChange={(e) =>
                setPy(
                  py.map((x, j) =>
                    j === i ? { ...x, month: e.target.value } : x,
                  ),
                )
              }
            />
            {(["production", "workingDays", "dailyAverage"] as const).map(
              (k) => (
                <input
                  key={k}
                  type="number"
                  step="0.01"
                  min={0}
                  placeholder={
                    k === "production"
                      ? "Production"
                      : k === "workingDays"
                        ? "Working days"
                        : "Daily average"
                  }
                  aria-label={k}
                  className={`${inputCls} w-32`}
                  value={r[k]}
                  onChange={(e) =>
                    setPy(
                      py.map((x, j) =>
                        j === i ? { ...x, [k]: e.target.value } : x,
                      ),
                    )
                  }
                />
              ),
            )}
            <button
              type="button"
              className={chipCls}
              aria-label="Remove override"
              onClick={() => setPy(py.filter((_, j) => j !== i))}
            >
              <Trash2 className="size-3.5" />
            </button>
          </div>
        ))}
        <button
          type="button"
          className={`${chipCls} self-start`}
          onClick={() =>
            setPy([
              ...py,
              {
                rid: rid(),
                office: "",
                month: "",
                production: "",
                workingDays: "",
                dailyAverage: "",
              },
            ])
          }
        >
          <Plus className="size-3.5" /> Add override
        </button>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <button
          type="button"
          className={chipCls}
          disabled={save.isPending}
          onClick={() => save.mutate()}
        >
          Save SnapShot settings
        </button>
        {save.error && (
          <span className="text-xs text-red-600">
            {(save.error as Error).message}
          </span>
        )}
        {save.isSuccess && (
          <span className="text-xs text-[var(--tm-muted)]">Saved.</span>
        )}
      </div>
    </Panel>
  );
}

// ---------- Payroll settings ----------

export function PayrollSettingsPanel() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["payroll-settings"],
    queryFn: () => api<{ settings: PayrollSettings }>("/api/payroll/settings"),
  });
  const [s, setS] = useState<PayrollSettings | null>(null);
  const [explicit, setExplicit] = useState("");
  useEffect(() => {
    if (!q.data) return;
    setS(q.data.settings);
    const pp = q.data.settings.payPeriod;
    setExplicit(
      pp.mode === "explicit"
        ? pp.periods.map((p) => `${p.from} ${p.to}`).join("\n")
        : "",
    );
  }, [q.data]);
  const save = useMutation({
    mutationFn: (v: PayrollSettings) =>
      api("/api/payroll/settings", { method: "PUT", body: JSON.stringify(v) }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["payroll-settings"] });
      void qc.invalidateQueries({ queryKey: ["payroll-periods"] });
    },
  });
  if (q.isLoading || !s) return <Skeleton className="h-32 w-full" />;
  const pp = s.payPeriod;
  const setMode = (mode: PayrollSettings["payPeriod"]["mode"]) =>
    setS({
      ...s,
      payPeriod:
        mode === "weekly" || mode === "biweekly"
          ? { mode, anchor: "anchor" in pp ? pp.anchor : "" }
          : mode === "semimonthly"
            ? { mode, days: [1, 16] }
            : mode === "explicit"
              ? { mode, periods: [] }
              : { mode: "none" },
    });
  const submit = () => {
    const v = { ...s };
    if (pp.mode === "explicit")
      v.payPeriod = {
        mode: "explicit",
        periods: explicit
          .split("\n")
          .map((l) => l.trim().split(/[\s,]+/))
          .filter((x) => x.length === 2)
          .map(([from, to]) => ({ from, to })),
      };
    save.mutate(v);
  };
  return (
    <Panel title="Payroll settings" className="mb-3">
      <div className="flex flex-wrap items-end gap-3 text-[13px]">
        <label className={label}>
          Monthly freeze day (next month)
          <input
            type="number"
            min={1}
            max={28}
            className={`${inputCls} w-24`}
            value={s.monthlyFreezeDay}
            onChange={(e) =>
              setS({ ...s, monthlyFreezeDay: Number(e.target.value) })
            }
          />
        </label>
        <label className={label}>
          Monthly freeze time
          <input
            type="time"
            className={inputCls}
            value={s.monthlyFreezeTime}
            onChange={(e) => setS({ ...s, monthlyFreezeTime: e.target.value })}
          />
        </label>
        <label className={label}>
          Pay periods
          <select
            className={chipCls}
            value={pp.mode}
            onChange={(e) =>
              setMode(e.target.value as PayrollSettings["payPeriod"]["mode"])
            }
          >
            <option value="none">None</option>
            <option value="weekly">Weekly (7 days from an anchor)</option>
            <option value="biweekly">Biweekly (14 days from an anchor)</option>
            <option value="semimonthly">Semimonthly (two start days)</option>
            <option value="explicit">Explicit list</option>
          </select>
        </label>
        {(pp.mode === "weekly" || pp.mode === "biweekly") && (
          <label className={label}>
            Anchor (a period start)
            <input
              type="date"
              className={inputCls}
              value={pp.anchor}
              onChange={(e) =>
                setS({ ...s, payPeriod: { ...pp, anchor: e.target.value } })
              }
            />
          </label>
        )}
        {pp.mode === "semimonthly" &&
          ([0, 1] as const).map((i) => (
            <label key={i} className={label}>
              {i === 0 ? "First start day" : "Second start day"}
              <input
                type="number"
                min={1}
                max={28}
                className={`${inputCls} w-24`}
                value={pp.days[i]}
                onChange={(e) => {
                  const d: [number, number] = [...pp.days];
                  d[i] = Number(e.target.value);
                  setS({ ...s, payPeriod: { mode: "semimonthly", days: d } });
                }}
              />
            </label>
          ))}
        <label className={label}>
          Pay-period freeze (days after end, 1–14)
          <input
            type="number"
            min={1}
            max={14}
            className={`${inputCls} w-24`}
            value={s.periodFreezeDays}
            onChange={(e) =>
              setS({ ...s, periodFreezeDays: Number(e.target.value) })
            }
          />
        </label>
        <label className={label}>
          Pay-period freeze time
          <input
            type="time"
            className={inputCls}
            value={s.periodFreezeTime}
            onChange={(e) => setS({ ...s, periodFreezeTime: e.target.value })}
          />
        </label>
      </div>
      {pp.mode === "explicit" && (
        <label className={`${label} mt-2`}>
          Explicit periods — one per line: start end (inclusive, YYYY-MM-DD, at
          most 62 days)
          <textarea
            className="min-h-24 rounded-md border border-[var(--tm-border)] bg-[var(--tm-card)] p-2 text-[13px] text-[var(--tm-text)]"
            value={explicit}
            onChange={(e) => setExplicit(e.target.value)}
          />
        </label>
      )}
      <div className="mt-3 flex items-center gap-2">
        <button
          type="button"
          className={chipCls}
          disabled={save.isPending}
          onClick={submit}
        >
          Save payroll settings
        </button>
        {save.error && (
          <span className="text-xs text-red-600">
            {(save.error as Error).message}
          </span>
        )}
        {save.isSuccess && (
          <span className="text-xs text-[var(--tm-muted)]">
            Saved. Existing frozen reports are unchanged.
          </span>
        )}
      </div>
    </Panel>
  );
}

// ---------- Playbooks ----------

type Playbook = {
  id: number;
  name: string;
  metric: MetricId;
  cadence: Cadence;
  send_time: string;
  weekday: number | null;
  month_day: number | null;
  figures_as_of: string | null;
  offices: string[];
  options: { payrollPeriods?: string };
  creator_email: string;
  recipients: string[];
  enabled: boolean;
  next_due_at: string | null;
  prep_state: string | null;
  cutoff_at: string | null;
  sending_state: string | null;
  attempts: number;
  last_error: string | null;
  last_sent_at: string | null;
  last_period_key: string | null;
  last_result: { status?: string; reason?: string } | null;
  history: Array<{
    period_key: string;
    status: string;
    attempts: number;
    error: string | null;
    finished_at: string | null;
  }>;
};
type Draft = {
  name: string;
  metric: MetricId;
  cadence: Cadence;
  sendTime: string;
  weekday: number;
  monthDay: number;
  figuresAsOf: string;
  offices: string[];
  recipients: string;
  enabled: boolean;
  payrollPeriods: string;
};
const emptyDraft: Draft = {
  name: "",
  metric: "daily-snapshot",
  cadence: "daily",
  sendTime: "18:00",
  weekday: 1,
  monthDay: 1,
  figuresAsOf: "",
  offices: [],
  recipients: "",
  enabled: true,
  payrollPeriods: "both",
};

export function PlaybooksPanel({
  offices,
}: {
  offices: Array<{ slug: string; name: string }>;
}) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["playbooks"],
    queryFn: () =>
      api<{ playbooks: Playbook[]; smtpConfigured: boolean; timezone: string }>(
        "/api/playbooks",
      ),
    refetchInterval: 30000,
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["playbooks"] });
  const toBody = (d: Draft) => ({
    name: d.name,
    metric: d.metric,
    cadence: d.cadence,
    sendTime: d.sendTime,
    weekday: d.weekday,
    monthDay: d.monthDay,
    figuresAsOf: d.figuresAsOf || null,
    offices: d.offices,
    recipients: d.recipients.split(/[\s,;]+/).filter(Boolean),
    enabled: d.enabled,
    options: { payrollPeriods: d.payrollPeriods },
  });
  const saveM = useMutation({
    mutationFn: (d: Draft) =>
      editing
        ? api(`/api/playbooks/${editing}`, {
            method: "PUT",
            body: JSON.stringify(toBody(d)),
          })
        : api("/api/playbooks", {
            method: "POST",
            body: JSON.stringify(toBody(d)),
          }),
    onSuccess: () => {
      setDraft(null);
      setEditing(null);
      refresh();
    },
  });
  const del = useMutation({
    mutationFn: (id: number) =>
      api(`/api/playbooks/${id}`, { method: "DELETE" }),
    onSettled: refresh,
  });
  const toggle = useMutation({
    mutationFn: (p: Playbook) =>
      api(`/api/playbooks/${p.id}`, {
        method: "PUT",
        body: JSON.stringify({ ...toBody(fromRow(p)), enabled: !p.enabled }),
      }),
    onSettled: refresh,
  });
  const run = useMutation({
    mutationFn: (id: number) =>
      api(`/api/playbooks/${id}/run`, { method: "POST" }),
    onSettled: refresh,
  });
  const metric = METRICS.find((m) => m.id === draft?.metric);
  return (
    <Panel title="Report schedules" className="mb-3">
      {q.data && !q.data.smtpConfigured && (
        <p className="mb-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
          Email is not configured (SMTP_SERVER, SMTP_PORT, SMTP_USERNAME,
          SMTP_PASSWORD). Schedules run and record their results, but deliveries
          fail until it is.
        </p>
      )}
      <p className="mb-2 text-xs text-[var(--tm-muted)]">
        Times are practice time ({q.data?.timezone ?? "America/New_York"}). Each
        schedule always sends to its creator's account email; up to 25 more
        addresses can be added.
      </p>
      {q.isLoading && <Skeleton className="h-24 w-full" />}
      {q.error && (
        <p className="text-[13px] text-red-600">{(q.error as Error).message}</p>
      )}
      {q.data && (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                {[
                  "Schedule",
                  "When",
                  "Recipients",
                  "Next due",
                  "State",
                  "Last result",
                  "",
                ].map((h) => (
                  <TableHead key={h} className="text-xs">
                    {h}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {q.data.playbooks.map((p) => (
                <TableRow key={p.id}>
                  <TableCell className="text-[13px]">
                    <span className="font-medium">{p.name}</span>
                    <br />
                    <span className="text-xs text-[var(--tm-muted)]">
                      {METRICS.find((m) => m.id === p.metric)?.label}
                      {p.offices.length
                        ? ` · ${p.offices.length} office(s)`
                        : ""}
                    </span>
                  </TableCell>
                  <TableCell className="text-xs">
                    {p.cadence === "weekly"
                      ? `${WEEKDAYS[p.weekday ?? 0]}s`
                      : p.cadence === "monthly"
                        ? `Day ${p.month_day} monthly`
                        : "Daily"}{" "}
                    at {p.send_time}
                    {p.figures_as_of
                      ? ` (figures as of ${p.figures_as_of})`
                      : ""}
                  </TableCell>
                  <TableCell className="text-xs">
                    <span
                      className="inline-flex items-center gap-1"
                      title="Creator (always included)"
                    >
                      <Lock className="size-3" />
                      {p.creator_email}
                    </span>
                    {p.recipients.length > 0 && (
                      <span className="text-[var(--tm-muted)]">
                        {" "}
                        +{p.recipients.length}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    {p.enabled ? (
                      fmtTime(p.next_due_at)
                    ) : (
                      <Pill tone="muted">Disabled</Pill>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    {p.sending_state ?? "—"}
                    {p.prep_state && p.metric === "daily-snapshot"
                      ? ` · prep ${p.prep_state}`
                      : ""}
                    {p.cutoff_at ? ` · cutoff ${fmtTime(p.cutoff_at)}` : ""}
                  </TableCell>
                  <TableCell className="max-w-64 text-xs">
                    {p.last_result?.status ? (
                      <Pill
                        tone={
                          p.last_result.status === "sent"
                            ? "ok"
                            : p.last_result.status === "failed"
                              ? "bad"
                              : "muted"
                        }
                      >
                        {p.last_result.status}
                      </Pill>
                    ) : (
                      "—"
                    )}{" "}
                    {p.last_error ?? p.last_result?.reason ?? ""}
                    {p.last_sent_at && (
                      <span className="block text-[var(--tm-muted)]">
                        Last sent {fmtTime(p.last_sent_at)} ({p.last_period_key}
                        )
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right">
                    <button
                      type="button"
                      className={chipCls}
                      disabled={run.isPending}
                      onClick={() => run.mutate(p.id)}
                      title="Run now"
                    >
                      <Play className="size-3.5" /> Run now
                    </button>{" "}
                    <button
                      type="button"
                      className={chipCls}
                      onClick={() => toggle.mutate(p)}
                    >
                      {p.enabled ? "Disable" : "Enable"}
                    </button>{" "}
                    <button
                      type="button"
                      className={chipCls}
                      onClick={() => {
                        setEditing(p.id);
                        setDraft(fromRow(p));
                      }}
                    >
                      Edit
                    </button>{" "}
                    <button
                      type="button"
                      className={chipCls}
                      aria-label="Delete schedule"
                      onClick={() => {
                        if (window.confirm(`Delete "${p.name}"?`))
                          del.mutate(p.id);
                      }}
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </TableCell>
                </TableRow>
              ))}
              {q.data.playbooks.length === 0 && (
                <TableRow>
                  <TableCell
                    colSpan={7}
                    className="text-center text-xs text-[var(--tm-muted)]"
                  >
                    No report schedules yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}
      {run.error && (
        <p className="mt-1 text-xs text-red-600">
          {(run.error as Error).message}
        </p>
      )}
      {!draft ? (
        <button
          type="button"
          className={`${chipCls} mt-3`}
          onClick={() => {
            setEditing(null);
            setDraft(emptyDraft);
          }}
        >
          <Plus className="size-3.5" /> New schedule
        </button>
      ) : (
        <div className="mt-3 rounded-md border border-[var(--tm-border)] p-3">
          <p className="mb-2 text-[13px] font-medium">
            {editing ? "Edit schedule" : "New schedule"}
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <label className={label}>
              Name
              <input
                className={`${inputCls} w-56`}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label className={label}>
              Report
              <select
                className={chipCls}
                value={draft.metric}
                onChange={(e) => {
                  const m = METRICS.find((x) => x.id === e.target.value);
                  setDraft({
                    ...draft,
                    metric: e.target.value as MetricId,
                    cadence: m?.cadences.includes(draft.cadence)
                      ? draft.cadence
                      : "daily",
                    figuresAsOf: m?.figuresAsOf ? draft.figuresAsOf : "",
                  });
                }}
              >
                {METRICS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={label}>
              Cadence
              <select
                className={chipCls}
                value={draft.cadence}
                onChange={(e) =>
                  setDraft({ ...draft, cadence: e.target.value as Cadence })
                }
              >
                {metric?.cadences.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            {draft.cadence === "weekly" && (
              <label className={label}>
                Weekday
                <select
                  className={chipCls}
                  value={draft.weekday}
                  onChange={(e) =>
                    setDraft({ ...draft, weekday: Number(e.target.value) })
                  }
                >
                  {WEEKDAYS.map((w, i) => (
                    <option key={w} value={i}>
                      {w}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {draft.cadence === "monthly" && (
              <label className={label}>
                Day of month (1–28)
                <input
                  type="number"
                  min={1}
                  max={28}
                  className={`${inputCls} w-20`}
                  value={draft.monthDay}
                  onChange={(e) =>
                    setDraft({ ...draft, monthDay: Number(e.target.value) })
                  }
                />
              </label>
            )}
            <label className={label}>
              Send time
              <input
                type="time"
                className={inputCls}
                value={draft.sendTime}
                onChange={(e) =>
                  setDraft({ ...draft, sendTime: e.target.value })
                }
              />
            </label>
            {metric?.figuresAsOf && (
              <label className={label}>
                Figures as of (optional, earlier)
                <input
                  type="time"
                  className={inputCls}
                  value={draft.figuresAsOf}
                  onChange={(e) =>
                    setDraft({ ...draft, figuresAsOf: e.target.value })
                  }
                />
              </label>
            )}
            {draft.metric === "payroll" && (
              <label className={label}>
                Frozen periods
                <select
                  className={chipCls}
                  value={draft.payrollPeriods}
                  onChange={(e) =>
                    setDraft({ ...draft, payrollPeriods: e.target.value })
                  }
                >
                  <option value="both">Months and pay periods</option>
                  <option value="month">Months only</option>
                  <option value="payperiod">Pay periods only</option>
                </select>
              </label>
            )}
            <label className="flex items-center gap-1.5 text-[13px]">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) =>
                  setDraft({ ...draft, enabled: e.target.checked })
                }
              />{" "}
              Enabled
            </label>
          </div>
          {metric && metric.offices !== "none" && (
            <div className="mt-2 flex flex-wrap gap-3 text-[13px]">
              <span className="text-xs text-[var(--tm-muted)]">
                {metric.offices === "required"
                  ? "Offices (required):"
                  : "Offices (none = all):"}
              </span>
              {offices.map((o) => (
                <label key={o.slug} className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={draft.offices.includes(o.slug)}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        offices: e.target.checked
                          ? [...draft.offices, o.slug]
                          : draft.offices.filter((x) => x !== o.slug),
                      })
                    }
                  />
                  {o.name}
                </label>
              ))}
            </div>
          )}
          <label className={`${label} mt-2`}>
            Additional recipients (up to 25; the creator's account email is
            always included and cannot be removed)
            <textarea
              className="min-h-16 rounded-md border border-[var(--tm-border)] bg-[var(--tm-card)] p-2 text-[13px] text-[var(--tm-text)]"
              value={draft.recipients}
              onChange={(e) =>
                setDraft({ ...draft, recipients: e.target.value })
              }
            />
          </label>
          <p className="mt-1 text-xs text-[var(--tm-muted)]">
            {metric?.description}
          </p>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              className={chipCls}
              disabled={saveM.isPending}
              onClick={() => saveM.mutate(draft)}
            >
              {editing ? "Save changes" : "Create schedule"}
            </button>
            <button
              type="button"
              className={chipCls}
              onClick={() => {
                setDraft(null);
                setEditing(null);
              }}
            >
              Cancel
            </button>
            {saveM.error && (
              <span className="text-xs text-red-600">
                {(saveM.error as Error).message}
              </span>
            )}
          </div>
        </div>
      )}
    </Panel>
  );
}

function fromRow(p: Playbook): Draft {
  return {
    name: p.name,
    metric: p.metric,
    cadence: p.cadence,
    sendTime: p.send_time,
    weekday: p.weekday ?? 1,
    monthDay: p.month_day ?? 1,
    figuresAsOf: p.figures_as_of ?? "",
    offices: p.offices,
    recipients: p.recipients.join("\n"),
    enabled: p.enabled,
    payrollPeriods: p.options?.payrollPeriods ?? "both",
  };
}
