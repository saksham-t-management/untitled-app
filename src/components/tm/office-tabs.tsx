import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Download, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import {
  Bars,
  Charts,
  type Col,
  count,
  DataTable,
  downloadCsv,
  Missing,
  money,
  MultiBars,
  percent,
  Stat,
  StatGrid,
} from "@/components/tm/report-ui";
import { chip, fmtTime, Panel, Pill } from "@/components/tm/shell";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { financeCsv, providerCsv } from "@/lib/reports/csv";
import { selectionTotals } from "@/lib/reports/provider";
import { type getOfficeReport, refreshArAging } from "@/services/appService";

export type Report = NonNullable<Awaited<ReturnType<typeof getOfficeReport>>>;
type S<K extends keyof Report> = NonNullable<Report[K]>;

const yes = (b: boolean) => (b ? "Yes" : "No");

export function PatientsTab({ r }: { r: S<"patients"> }) {
  type Row = S<"patients">["roster"][number];
  const cols: Col<Row>[] = [
    { label: "Patient #", cell: (x) => x.patNum ?? "—" },
    { label: "Status", cell: (x) => x.status || "—" },
    { label: "Age", cell: (x) => x.age ?? "—", right: true },
    { label: "Provider", cell: (x) => x.provider },
    { label: "City", cell: (x) => x.city },
    { label: "State", cell: (x) => x.state },
    { label: "Phone", cell: (x) => x.phone },
    { label: "Billing type", cell: (x) => x.billingType },
  ];
  return (
    <>
      <Missing resources={r.missing} />
      <StatGrid>
        <Stat label="Patients" value={count(r.count)} />
        <Stat
          label="Median age"
          value={r.medianAge === null ? "—" : String(r.medianAge)}
          hint={r.ageMin !== null ? `range ${r.ageMin}–${r.ageMax}` : undefined}
        />
        <Stat label="With email" value={count(r.withEmail)} />
        <Stat label="With wireless phone" value={count(r.withMobile)} />
        <Stat label="With home phone" value={count(r.withHomePhone)} />
        <Stat
          label="Assigned providers"
          value={count(r.providerCount)}
          hint="distinct primary providers on patients"
        />
        <Stat
          label="Active providers"
          value={count(r.activeProviders)}
          hint="in the provider directory"
        />
      </StatGrid>
      <Charts>
        <Bars title="Age bands" data={r.ageBands} />
        <Bars title="Primary-provider load" data={r.providerLoad} horizontal />
        <Bars title="Contact details on file" data={r.contactFields} />
        <Bars title="Contactability" data={r.contactability} horizontal />
        <Bars title="State" data={r.states} />
      </Charts>
      <DataTable
        title="Patient roster"
        rows={r.roster}
        cols={cols}
        shown={50}
        available={r.rosterAvailable}
      />
    </>
  );
}

export function SchedulingTab({ r }: { r: S<"scheduling"> }) {
  type Row = S<"scheduling">["newest"][number];
  const cols: Col<Row>[] = [
    { label: "Appt ID", cell: (x) => x.aptNum ?? "—" },
    { label: "Patient #", cell: (x) => x.patNum ?? "—" },
    { label: "Date/time", cell: (x) => x.dateTime },
    { label: "Status", cell: (x) => x.status },
    { label: "Provider", cell: (x) => x.provider },
    { label: "Operatory", cell: (x) => x.operatory },
    { label: "Confirmation", cell: (x) => x.confirmation },
    { label: "Procedures", cell: (x) => x.procedures },
  ];
  return (
    <>
      <Missing resources={r.missing} />
      <StatGrid>
        <Stat
          label="Booked appointments"
          value={count(r.count)}
          hint="excludes planned / unscheduled"
        />
        <Stat label="Completion" value={percent(r.completionPct)} />
        <Stat label="Broken / no-show" value={percent(r.brokenPct)} />
        <Stat label="Hygiene visits" value={count(r.hygiene)} />
        <Stat
          label="New-patient flags"
          value={count(r.newPatientFlags)}
          hint="appointment flag, not first visits"
        />
        <Stat label="Operatories" value={count(r.operatories)} />
      </StatGrid>
      <Charts>
        <Bars title="Status (all appointments)" data={r.status} />
        <Bars title="Booked by month" data={r.bookedMonth} />
        <Bars title="Start hour" data={r.startHour} />
        <Bars title="Confirmation" data={r.confirmation} horizontal />
        <Bars title="Provider" data={r.provider} horizontal />
        <Bars title="Operatory" data={r.operatory} horizontal />
      </Charts>
      <DataTable title="Newest appointments" rows={r.newest} cols={cols} />
    </>
  );
}

export function ClinicalTab({ r }: { r: S<"clinical"> }) {
  type Row = S<"clinical">["recallTable"][number];
  const cols: Col<Row>[] = [
    { label: "Patient #", cell: (x) => x.patNum ?? "—" },
    { label: "Due", cell: (x) => x.due ?? "—" },
    { label: "Previous visit", cell: (x) => x.previous ?? "—" },
    { label: "Interval", cell: (x) => x.interval },
    { label: "Scheduled", cell: (x) => x.scheduled ?? "—" },
  ];
  return (
    <>
      <Missing resources={r.missing} />
      <StatGrid>
        <Stat label="Procedures" value={count(r.procedures)} />
        <Stat label="Completed (C)" value={count(r.completed)} />
        <Stat label="Treatment planned (TP)" value={count(r.planned)} />
        <Stat label="Treatment plans" value={count(r.treatPlans)} />
        <Stat label="Recalls" value={count(r.recalls)} />
        <Stat label="Medications" value={count(r.medications)} />
      </StatGrid>
      <p className="mb-2 text-xs text-[var(--tm-muted)]">
        Status codes: TP planned · C complete · EC/EO existing · D deleted · R
        referred.
      </p>
      <Charts>
        <Bars title="Procedure status" data={r.status} />
        <Bars title="Top procedure codes" data={r.topCodes} horizontal />
        <Bars title="Provider volume" data={r.providerVolume} horizontal />
        <Bars title="Procedures by month" data={r.byMonth} />
        <Bars title="Recall status" data={r.recallStatus} />
        <Bars title="Charted teeth" data={r.teeth} />
      </Charts>
      <DataTable
        title="Recalls"
        rows={r.recallTable}
        cols={cols}
        shown={25}
        available={r.recallAvailable}
      />
    </>
  );
}

export function FinancialTab({ r }: { r: S<"financial"> }) {
  type Fee = S<"financial">["feeSchedules"][number];
  type Top = S<"financial">["topProcedures"][number];
  return (
    <>
      <Missing resources={r.missing} />
      <p className="mb-2 text-xs text-[var(--tm-muted)]">
        Dashboard measures: fee minus procedure discount. These are not the
        provider report’s net production.
      </p>
      <StatGrid>
        <Stat
          label="Completed production"
          value={money(r.completedProduction)}
        />
        <Stat label="Treatment-plan value" value={money(r.plannedValue)} />
        <Stat label="Acceptance" value={percent(r.acceptancePct)} />
        <Stat label="Average completed fee" value={money(r.averageFee)} />
        <Stat label="Payments" value={count(r.paymentCount)} />
        <Stat label="Adjustments" value={count(r.adjustmentCount)} />
      </StatGrid>
      <Charts>
        <Bars
          title="Production by provider"
          data={r.productionByProvider}
          currency
          horizontal
        />
        <Bars title="Production by month" data={r.productionByMonth} currency />
        <MultiBars
          title="Completed vs planned"
          data={r.completedVsPlanned}
          x="month"
          series={[
            { key: "completed", label: "Completed", tone: 0 },
            { key: "planned", label: "Planned", tone: 1 },
          ]}
        />
        <Bars
          title="Collections by payment month"
          data={r.collectionsByMonth}
          currency
        />
      </Charts>
      <div className="grid gap-3 lg:grid-cols-2">
        <DataTable<Fee>
          title="Fee schedules"
          rows={r.feeSchedules}
          cols={[
            {
              label: "Description",
              cell: (x) => x.description || `#${x.feeSchedNum}`,
            },
            { label: "Type", cell: (x) => x.type },
            { label: "Hidden", cell: (x) => yes(x.hidden) },
            { label: "Fees", cell: (x) => count(x.fees), right: true },
          ]}
        />
        <DataTable<Top>
          title="Highest-value procedures (all statuses, by fee)"
          rows={r.topProcedures}
          cols={[
            { label: "Patient #", cell: (x) => x.patNum ?? "—" },
            { label: "Code", cell: (x) => x.code },
            { label: "Description", cell: (x) => x.description },
            { label: "Status", cell: (x) => x.status },
            { label: "Date", cell: (x) => x.date ?? "—" },
            { label: "Fee", cell: (x) => money(x.fee), right: true },
          ]}
        />
      </div>
    </>
  );
}

/** AR aging has its own background read, so it also shows without a snapshot. */
export function ArPanel({
  ar,
  office,
}: {
  ar: S<"finance">["arAging"];
  office: string;
}) {
  const qc = useQueryClient();
  const refresh = useMutation({
    mutationFn: () => refreshArAging({ data: office }),
    onSuccess: () => {
      setTimeout(
        () =>
          void qc.invalidateQueries({ queryKey: ["office-report", office] }),
        3000,
      );
    },
  });
  const t = ar.totals;
  return (
    <Panel title="AR aging" className="mb-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-[var(--tm-muted)]">
        <span>
          As of <span className="font-mono">{ar.asOf ?? "—"}</span> · fetched{" "}
          <span className="font-mono">{fmtTime(ar.fetchedAt)}</span> ·{" "}
          {count(ar.patientCount)} patients
        </span>
        {ar.lastError && (
          <Pill tone="bad">
            Last refresh failed {fmtTime(ar.lastErrorAt)} — showing the last
            complete report
          </Pill>
        )}
        <button
          type="button"
          className={`${chip} ml-auto gap-1`}
          disabled={refresh.isPending}
          onClick={() => refresh.mutate()}
        >
          <RefreshCw className="size-3.5" />
          {refresh.data?.queued ? "Refresh queued" : "Refresh AR"}
        </button>
      </div>
      {ar.lastError && (
        <p className="mb-2 break-words text-xs text-red-600">{ar.lastError}</p>
      )}
      {!t ? (
        <p className="text-xs text-[var(--tm-muted)]">
          No complete AR aging report has been retrieved yet. It is fetched in
          the background (or with Refresh AR).
        </p>
      ) : (
        <>
          <StatGrid>
            <Stat label="0–30 days" value={money(t.bal0_30)} />
            <Stat label="31–60 days" value={money(t.bal31_60)} />
            <Stat label="61–90 days" value={money(t.bal61_90)} />
            <Stat label="Over 90 days" value={money(t.balOver90)} />
            <Stat
              label="Patient portion"
              value={money(t.patientPortion)}
              hint="sum of the four buckets"
            />
            <Stat label="Total balance" value={money(t.balTotal)} />
            <Stat label="Ins. pay estimate" value={money(t.insPayEst)} />
            <Stat label="Ins. write-off estimate" value={money(t.insWoEst)} />
          </StatGrid>
          {ar.trend.length > 1 && (
            <MultiBars
              title="AR trend (one entry per month)"
              data={ar.trend.map((x) => ({
                month: x.month,
                total: x.totals.balTotal,
                over90: x.totals.balOver90,
              }))}
              x="month"
              series={[
                { key: "total", label: "Total", tone: 0 },
                { key: "over90", label: "Over 90", tone: 1 },
              ]}
              line
            />
          )}
        </>
      )}
    </Panel>
  );
}

export function FinanceTab({
  r,
  office,
  rangeLabel,
}: {
  r: S<"finance">;
  office: string;
  rangeLabel: string;
}) {
  return (
    <>
      <Missing resources={r.missing} />
      <ArPanel ar={r.arAging} office={office} />
      <Panel title="Payment reconciliation">
        <div className="mb-2 flex items-center gap-2 text-xs text-[var(--tm-muted)]">
          <span>
            {count(r.rowCount)} rows ({count(r.fallbackCount)} payment-level
            fallback rows) · one row per payment split
          </span>
          <button
            type="button"
            className={`${chip} ml-auto gap-1`}
            disabled={!r.rowCount}
            onClick={() =>
              downloadCsv(`finance-${office}-${rangeLabel}.csv`, financeCsv(r))
            }
          >
            <Download className="size-3.5" /> CSV
          </button>
        </div>
        {r.groups.length === 0 ? (
          <p className="py-4 text-center text-xs text-[var(--tm-muted)]">
            No payment splits are stored for this range. Splits are synced for
            payments entered within the payment window.
          </p>
        ) : (
          <div className="max-h-[560px] overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  {[
                    "Date",
                    "Carrier",
                    "Patient #",
                    "Provider",
                    "Check #",
                    "Amount",
                  ].map((h) => (
                    <TableHead
                      key={h}
                      className={
                        h === "Amount" ? "text-right text-xs" : "text-xs"
                      }
                    >
                      {h}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {r.groups.flatMap((g) => [
                  <TableRow
                    key={`h-${g.label}`}
                    className="bg-[var(--tm-page)]"
                  >
                    <TableCell
                      colSpan={6}
                      className="py-1 text-[13px] font-semibold"
                    >
                      {g.label}
                    </TableCell>
                  </TableRow>,
                  ...g.rows.map((x) => (
                    <TableRow
                      key={`${g.label}-${x.splitNum ?? `p${x.payNum}`}`}
                    >
                      <TableCell className="py-1 text-[13px]">
                        {x.date ?? "—"}
                      </TableCell>
                      <TableCell className="py-1 text-[13px]">
                        {x.carrier}
                      </TableCell>
                      <TableCell className="py-1 text-[13px]">
                        {x.patNum ?? "—"}
                      </TableCell>
                      <TableCell className="py-1 text-[13px]">
                        {x.kind === "split" ? (
                          x.provider
                        ) : (
                          <Pill tone="warn">{x.provider}</Pill>
                        )}
                      </TableCell>
                      <TableCell className="py-1 text-[13px]">
                        {x.checkNum}
                      </TableCell>
                      <TableCell className="py-1 text-right text-[13px] tabular-nums">
                        {money(x.amount)}
                      </TableCell>
                    </TableRow>
                  )),
                  <TableRow key={`s-${g.label}`}>
                    <TableCell
                      colSpan={5}
                      className="py-1 text-right text-xs text-[var(--tm-muted)]"
                    >
                      Subtotal {g.label}
                    </TableCell>
                    <TableCell className="py-1 text-right text-[13px] font-semibold tabular-nums">
                      {money(g.subtotal)}
                    </TableCell>
                  </TableRow>,
                ])}
              </TableBody>
              <TableFooter>
                <TableRow>
                  <TableCell colSpan={5} className="text-right font-semibold">
                    Grand total
                  </TableCell>
                  <TableCell className="text-right font-semibold tabular-nums">
                    {money(r.total)}
                  </TableCell>
                </TableRow>
              </TableFooter>
            </Table>
          </div>
        )}
      </Panel>
    </>
  );
}

const PCOLS = [
  ["production", "Production"],
  ["adjustments", "Adjustments"],
  ["writeoff", "Write-off"],
  ["totProd", "Tot Prod"],
  ["ptIncome", "Pt Income"],
  ["unearned", "Unearned Pt Income"],
  ["insIncome", "Ins Income"],
  ["totalIncome", "Total Income"],
] as const;

export function ProviderTab({
  r,
  office,
  rangeLabel,
}: {
  r: S<"providerReport">;
  office: string;
  rangeLabel: string;
}) {
  const [selected, setSelected] = useState<Set<number> | null>(null);
  const sel = selected ?? new Set(r.rows.map((x) => x.provNum));
  const totals = useMemo(() => selectionTotals(r.rows, sel), [r.rows, sel]);
  const allOn = sel.size === r.rows.length;
  const toggle = (n: number) => {
    const s = new Set(sel);
    if (s.has(n)) s.delete(n);
    else s.add(n);
    setSelected(s);
  };
  const months = useMemo(() => {
    if (sel.size === 0 || sel.size > 4) return [];
    const m = new Map<string, Record<string, number | string>>();
    for (const x of r.monthly) {
      if (!sel.has(x.provNum)) continue;
      const label =
        r.rows.find((p) => p.provNum === x.provNum)?.label ?? `#${x.provNum}`;
      const row = m.get(x.month) ?? { month: x.month };
      if (x.production !== null) row[`${label} production`] = x.production;
      if (x.ptIncome !== null) row[`${label} pt income`] = x.ptIncome;
      m.set(x.month, row);
    }
    return [...m.values()];
  }, [r.monthly, r.rows, sel]);
  const chosen = r.rows.filter((x) => sel.has(x.provNum));
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
        <Pill tone={r.source === "ledger" ? "ok" : "warn"}>
          Source:{" "}
          {r.source === "ledger"
            ? "Open Dental ledger"
            : "raw synced data (fallback)"}
        </Pill>
        {r.sourceAt && (
          <span className="text-[var(--tm-muted)]">
            ledger fetched{" "}
            <span className="font-mono">{fmtTime(r.sourceAt)}</span>
          </span>
        )}
        {r.practiceCollections !== null && (
          <span className="text-[var(--tm-muted)]">
            Practice collections (patient splits + insurance checks{" "}
            {money(r.insuranceChecks)}):{" "}
            <b className="text-[var(--tm-text)]">
              {money(r.practiceCollections)}
            </b>{" "}
            — a separate definition from Total Income.
          </span>
        )}
      </div>
      {r.unavailable.length > 0 && (
        <p className="mb-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs">
          Unavailable columns (source data missing): {r.unavailable.join(", ")}.
          They show “—” and “unavailable” in CSV, and dependent totals are
          unavailable too.
        </p>
      )}
      {r.warnings.length > 0 && (
        <ul className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
          {r.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      <Panel className="mb-3">
        <div className="mb-2 flex items-center gap-2">
          <h3 className="text-[13px] font-semibold">
            Provider Production &amp; Income
          </h3>
          <button
            type="button"
            className={`${chip} ml-auto gap-1`}
            disabled={!sel.size}
            onClick={() =>
              downloadCsv(
                `providers-${office}-${rangeLabel}.csv`,
                providerCsv(r.rows, sel),
              )
            }
          >
            <Download className="size-3.5" /> CSV
          </button>
        </div>
        {r.rows.length === 0 ? (
          <p className="py-4 text-center text-xs text-[var(--tm-muted)]">
            No provider activity in this range.
          </p>
        ) : (
          <div className="overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-8">
                    <Checkbox
                      aria-label="Select all"
                      checked={allOn}
                      onCheckedChange={() =>
                        setSelected(
                          allOn
                            ? new Set()
                            : new Set(r.rows.map((x) => x.provNum)),
                        )
                      }
                    />
                  </TableHead>
                  <TableHead className="text-xs">Provider</TableHead>
                  {PCOLS.map(([, l]) => (
                    <TableHead key={l} className="text-right text-xs">
                      {l}
                    </TableHead>
                  ))}
                  <TableHead className="text-right text-xs">
                    Days worked
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {r.rows.map((x) => (
                  <TableRow key={x.provNum}>
                    <TableCell>
                      <Checkbox
                        aria-label={`Select ${x.label}`}
                        checked={sel.has(x.provNum)}
                        onCheckedChange={() => toggle(x.provNum)}
                      />
                    </TableCell>
                    <TableCell className="text-[13px]">
                      {x.label}
                      {x.hidden && (
                        <span className="ml-1 text-xs text-[var(--tm-muted)]">
                          (hidden)
                        </span>
                      )}
                    </TableCell>
                    {PCOLS.map(([k, l]) => (
                      <TableCell
                        key={l}
                        className="text-right text-[13px] tabular-nums"
                      >
                        {money(x[k])}
                      </TableCell>
                    ))}
                    <TableCell className="text-right text-[13px] tabular-nums">
                      {r.daily && x.daysWorked !== null ? x.daysWorked : "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
              <TableFooter>
                <TableRow>
                  <TableCell />
                  <TableCell className="font-semibold">
                    Selected ({sel.size} of {r.rows.length})
                  </TableCell>
                  {PCOLS.map(([k, l]) => (
                    <TableCell
                      key={l}
                      className="text-right font-semibold tabular-nums"
                    >
                      {money(totals[k])}
                    </TableCell>
                  ))}
                  <TableCell />
                </TableRow>
                {!allOn && (
                  <TableRow>
                    <TableCell />
                    <TableCell className="text-xs text-[var(--tm-muted)]">
                      Period total (all providers)
                    </TableCell>
                    {PCOLS.map(([k, l]) => (
                      <TableCell
                        key={l}
                        className="text-right text-xs tabular-nums text-[var(--tm-muted)]"
                      >
                        {money(r.totals[k])}
                      </TableCell>
                    ))}
                    <TableCell />
                  </TableRow>
                )}
              </TableFooter>
            </Table>
          </div>
        )}
        {!r.daily && (
          <p className="mt-2 text-xs text-[var(--tm-muted)]">
            Daily breakdown and days worked are shown for bounded ranges of 92
            days or less.
          </p>
        )}
      </Panel>
      {sel.size > 0 && sel.size <= 4 ? (
        <Charts>
          <MultiBars
            title="Monthly production"
            data={months}
            x="month"
            series={chosen.map((p, i) => ({
              key: `${p.label} production`,
              label: p.label,
              tone: (i % 2) as 0 | 1,
            }))}
          />
          <MultiBars
            title="Monthly patient income"
            data={months}
            x="month"
            series={chosen.map((p, i) => ({
              key: `${p.label} pt income`,
              label: p.label,
              tone: (i % 2) as 0 | 1,
            }))}
          />
        </Charts>
      ) : (
        <p className="mb-3 text-xs text-[var(--tm-muted)]">
          Select up to four providers to see monthly charts.
        </p>
      )}
      {r.daily && r.daily.length > 0 && (
        <DataTable
          title="Daily breakdown"
          rows={r.daily.filter((d) => sel.has(d.prov))}
          cols={[
            { label: "Date", cell: (d) => d.day },
            {
              label: "Provider",
              cell: (d) =>
                r.rows.find((p) => p.provNum === d.prov)?.label ?? `#${d.prov}`,
            },
            {
              label: "Production",
              cell: (d) => money(d.production),
              right: true,
            },
            {
              label: "Adjustments",
              cell: (d) => money(d.adjustments),
              right: true,
            },
            { label: "Write-off", cell: (d) => money(d.writeoff), right: true },
            { label: "Pt Income", cell: (d) => money(d.ptIncome), right: true },
            { label: "Unearned", cell: (d) => money(d.unearned), right: true },
            {
              label: "Ins Income",
              cell: (d) => money(d.insIncome),
              right: true,
            },
          ]}
        />
      )}
    </>
  );
}

export function InsuranceTab({ r }: { r: S<"insurance"> }) {
  type C = S<"insurance">["claimsTable"][number];
  type P = S<"insurance">["plansTable"][number];
  return (
    <>
      <Missing resources={r.missing} />
      <StatGrid>
        <Stat label="Claims" value={count(r.claims)} />
        <Stat label="Billed" value={money(r.billed)} />
        <Stat label="Estimated" value={money(r.estimated)} />
        <Stat label="Paid" value={money(r.paid)} />
        <Stat
          label="Plans / carriers"
          value={`${count(r.plans)} / ${count(r.carriers)}`}
        />
        <Stat label="Benefit rules" value={count(r.benefitRules)} />
      </StatGrid>
      <Charts>
        <MultiBars
          title="Estimated vs received"
          data={r.estVsReceived}
          x="month"
          series={[
            { key: "estimated", label: "Estimated", tone: 1 },
            { key: "received", label: "Received", tone: 0 },
          ]}
        />
        <Bars title="Claim status" data={r.claimStatus} />
        <Bars title="Claim-line status" data={r.lineStatus} horizontal />
        <Bars
          title="Carrier exposure (outstanding estimate)"
          data={r.carrierExposure}
          currency
          horizontal
        />
        <Bars title="Benefit types" data={r.benefitTypes} horizontal />
      </Charts>
      <DataTable<C>
        title="Claims"
        rows={r.claimsTable}
        shown={25}
        available={r.claimsAvailable}
        cols={[
          { label: "Claim ID", cell: (x) => x.claimNum ?? "—" },
          { label: "Patient #", cell: (x) => x.patNum ?? "—" },
          { label: "Carrier", cell: (x) => x.carrier },
          { label: "Service", cell: (x) => x.service ?? "—" },
          { label: "Sent", cell: (x) => x.sent ?? "—" },
          { label: "Status", cell: (x) => x.status },
          { label: "Billed", cell: (x) => money(x.billed), right: true },
          { label: "Estimated", cell: (x) => money(x.estimated), right: true },
          { label: "Paid", cell: (x) => money(x.paid), right: true },
          { label: "Gap", cell: (x) => money(x.gap), right: true },
        ]}
      />
      <DataTable<P>
        title="Insurance plans"
        rows={r.plansTable}
        shown={25}
        available={r.plansAvailable}
        cols={[
          { label: "Group name", cell: (x) => x.groupName },
          { label: "Group #", cell: (x) => x.groupNum },
          { label: "Carrier", cell: (x) => x.carrier },
          { label: "Plan type", cell: (x) => x.planType },
          { label: "Medical", cell: (x) => yes(x.medical) },
        ]}
      />
    </>
  );
}

export function CommsTab({ r }: { r: S<"comms"> }) {
  type D = S<"comms">["documentTable"][number];
  return (
    <>
      <Missing resources={r.missing} />
      {r.sampling && (
        <p className="mb-3 rounded-md border border-[var(--tm-border)] px-3 py-2 text-xs text-[var(--tm-muted)]">
          Sampling coverage: {r.sampling} Counts below reflect sampled patients
          only.
        </p>
      )}
      <StatGrid>
        <Stat label="Documents" value={count(r.documents)} />
        <Stat label="Notes with content" value={count(r.notesWithContent)} />
        <Stat label="Lab cases" value={count(r.labCases)} />
        <Stat label="Communications" value={count(r.commlogs)} />
        <Stat label="Sheets / forms" value={count(r.sheets)} />
      </StatGrid>
      <Charts>
        <Bars title="Documents by category" data={r.docCategories} horizontal />
        <Bars title="Documents by patient #" data={r.docPatients} />
        <Bars title="Communications by month" data={r.commsByMonth} />
      </Charts>
      <DataTable<D>
        title="Documents (metadata only)"
        rows={r.documentTable}
        shown={25}
        available={r.documentsAvailable}
        cols={[
          { label: "Doc ID", cell: (x) => x.docNum ?? "—" },
          { label: "Patient #", cell: (x) => x.patNum ?? "—" },
          { label: "Description", cell: (x) => x.description },
          { label: "Category", cell: (x) => x.category },
          { label: "Created", cell: (x) => x.created ?? "—" },
          { label: "File name", cell: (x) => x.fileName },
        ]}
      />
    </>
  );
}

export function AdminTab({ r }: { r: S<"admin"> }) {
  return (
    <>
      <Missing resources={r.missing} />
      <StatGrid>
        <Stat label="Audit entries" value={count(r.auditEntries)} />
        <Stat
          label="Users / groups"
          value={`${count(r.users)} / ${count(r.groups)}`}
        />
        <Stat label="Providers" value={count(r.providers)} />
        <Stat label="Webhook subscriptions" value={count(r.subscriptions)} />
      </StatGrid>
      <Charts>
        <Bars title="Audit permission" data={r.permissions} horizontal />
        <Bars title="Activity source" data={r.sources} />
      </Charts>
      <div className="grid gap-3 lg:grid-cols-2">
        <DataTable
          title="Providers"
          rows={r.providerTable}
          cols={[
            { label: "#", cell: (x) => x.provNum ?? "—" },
            { label: "Abbr", cell: (x) => x.abbr },
            { label: "Name", cell: (x) => x.name },
            { label: "Specialty", cell: (x) => x.specialty },
            { label: "Hidden", cell: (x) => yes(x.hidden) },
          ]}
        />
        <DataTable
          title="Operatories"
          rows={r.operatoryTable}
          cols={[
            { label: "#", cell: (x) => x.opNum ?? "—" },
            { label: "Name", cell: (x) => x.name },
            { label: "Abbrev", cell: (x) => x.abbrev },
            { label: "Hygiene", cell: (x) => yes(x.hygiene) },
            { label: "Hidden", cell: (x) => yes(x.hidden) },
          ]}
        />
      </div>
      <DataTable
        title="Existing webhook subscriptions (read-only)"
        rows={r.subscriptionTable}
        cols={[
          { label: "Table", cell: (x) => x.table },
          {
            label: "Endpoint",
            cell: (x) => (
              <span className="break-all font-mono text-xs">{x.url}</span>
            ),
          },
          { label: "Status", cell: (x) => x.enabled },
        ]}
      />
      <DataTable
        title="Newest security-log entries"
        rows={r.securityLog}
        cols={[
          { label: "When", cell: (x) => x.when },
          { label: "Permission", cell: (x) => x.permission },
          { label: "User #", cell: (x) => x.user },
          { label: "Patient #", cell: (x) => x.patNum ?? "" },
          { label: "Source", cell: (x) => x.source },
          { label: "Text", cell: (x) => x.text },
        ]}
      />
    </>
  );
}
