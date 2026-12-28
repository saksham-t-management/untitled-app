import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Pill } from "@/components/tm/shell";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { RangeSearch } from "@/components/tm/shell";
import { cn } from "@/lib/utils";

export const money = (v: number | null | undefined) =>
  v === null || v === undefined
    ? "—"
    : v.toLocaleString("en-US", { style: "currency", currency: "USD" });
export const count = (v: number | null | undefined) =>
  v === null || v === undefined ? "—" : v.toLocaleString("en-US");
export const percent = (v: number | null | undefined) =>
  v === null || v === undefined ? "—" : `${v.toFixed(1)}%`;

/** Range parameters for report requests from the shell's search state. */
export function rangeParams(s: RangeSearch) {
  if (s.preset === "custom")
    return { from: s.from || undefined, to: s.to || undefined };
  return { preset: s.preset ?? "all" };
}

export function Stat({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="rounded-lg border border-[var(--tm-border)] bg-[var(--tm-card)] p-3">
      <p className="text-xs text-[var(--tm-muted)]">{label}</p>
      <p
        className={cn(
          "mt-1 text-xl font-semibold tabular-nums [overflow-wrap:anywhere]",
          value === "—" && "text-[var(--tm-muted)]",
        )}
        title={value === "—" ? "Unavailable: source data missing" : undefined}
      >
        {value}
      </p>
      {hint && <p className="mt-0.5 text-xs text-[var(--tm-muted)]">{hint}</p>}
    </div>
  );
}

export function StatGrid({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,13.5rem),1fr))] gap-3">
      {children}
    </div>
  );
}

export function Missing({ resources }: { resources: string[] }) {
  if (!resources.length) return null;
  return (
    <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
      Unavailable source data:{" "}
      <span className="font-mono">{resources.join(", ")}</span>. Figures that
      depend on it show “—”, not zero.
    </p>
  );
}

function ChartFrame({
  title,
  empty,
  children,
}: {
  title: string;
  empty: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-[var(--tm-border)] bg-[var(--tm-card)] p-3">
      <h3 className="mb-2 text-[13px] font-semibold">{title}</h3>
      {empty ? (
        <p className="grid h-48 place-items-center text-xs text-[var(--tm-muted)]">
          No records in this range.
        </p>
      ) : (
        <div className="h-48">{children}</div>
      )}
    </section>
  );
}

const axis = { fontSize: 11, fill: "var(--tm-muted)" };

export function Bars({
  title,
  data,
  currency,
  horizontal,
}: {
  title: string;
  data: Array<{ label: string; value: number }>;
  currency?: boolean;
  horizontal?: boolean;
}) {
  const fmt = (v: number) => (currency ? money(v) : count(v));
  return (
    <ChartFrame title={title} empty={!data.length}>
      <ResponsiveContainer>
        <BarChart
          data={data}
          layout={horizontal ? "vertical" : "horizontal"}
          margin={{ left: horizontal ? 8 : 0, right: 8, top: 4, bottom: 0 }}
        >
          <CartesianGrid stroke="var(--tm-border)" strokeDasharray="3 3" />
          {horizontal ? (
            <>
              <XAxis type="number" tick={axis} tickFormatter={fmt} />
              <YAxis type="category" dataKey="label" tick={axis} width={110} />
            </>
          ) : (
            <>
              <XAxis dataKey="label" tick={axis} />
              <YAxis
                tick={axis}
                tickFormatter={fmt}
                width={currency ? 72 : 40}
              />
            </>
          )}
          <Tooltip formatter={(v) => fmt(Number(v))} />
          <Bar dataKey="value" name={title} fill="var(--tm-brand)" radius={2} />
        </BarChart>
      </ResponsiveContainer>
    </ChartFrame>
  );
}

type Datum = Record<string, string | number>;
export function MultiBars({
  title,
  data,
  x,
  series,
  line,
}: {
  title: string;
  data: Datum[];
  x: string;
  series: Array<{ key: string; label: string; tone: 0 | 1 }>;
  line?: boolean;
}) {
  const colors = ["var(--tm-brand)", "var(--tm-muted)"];
  const Chart = line ? LineChart : BarChart;
  return (
    <ChartFrame title={title} empty={!data.length}>
      <ResponsiveContainer>
        <Chart data={data} margin={{ left: 0, right: 8, top: 4, bottom: 0 }}>
          <CartesianGrid stroke="var(--tm-border)" strokeDasharray="3 3" />
          <XAxis dataKey={x} tick={axis} />
          <YAxis
            tick={axis}
            tickFormatter={(v) => money(Number(v))}
            width={72}
          />
          <Tooltip formatter={(v) => money(Number(v))} />
          <Legend wrapperStyle={{ fontSize: 11 }} />
          {series.map((s) =>
            line ? (
              <Line
                key={s.key}
                dataKey={s.key}
                name={s.label}
                stroke={colors[s.tone]}
                dot={false}
              />
            ) : (
              <Bar
                key={s.key}
                dataKey={s.key}
                name={s.label}
                fill={colors[s.tone]}
                radius={2}
              />
            ),
          )}
        </Chart>
      </ResponsiveContainer>
    </ChartFrame>
  );
}

export function Charts({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {children}
    </div>
  );
}

export type Col<T> = {
  label: string;
  cell: (r: T) => React.ReactNode;
  right?: boolean;
};

export function DataTable<T>({
  title,
  rows,
  cols,
  shown,
  available,
  emptyText = "No records in this range.",
}: {
  title: string;
  rows: T[];
  cols: Col<T>[];
  shown?: number;
  available?: number;
  emptyText?: string;
}) {
  return (
    <section className="mb-3 rounded-xl border border-[var(--tm-border)] bg-[var(--tm-card)] p-3">
      <div className="mb-2 flex items-baseline gap-2">
        <h3 className="text-[13px] font-semibold">{title}</h3>
        {available !== undefined && (
          <span className="text-xs text-[var(--tm-muted)]">
            showing {count(Math.min(shown ?? rows.length, available))} of{" "}
            {count(available)}
          </span>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="py-4 text-center text-xs text-[var(--tm-muted)]">
          {emptyText}
        </p>
      ) : (
        <div className="max-h-[420px] overflow-auto">
          <Table>
            <TableHeader>
              <TableRow>
                {cols.map((c) => (
                  <TableHead
                    key={c.label}
                    className={cn("text-xs", c.right && "text-right")}
                  >
                    {c.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static report rows
                <TableRow key={i}>
                  {cols.map((c) => (
                    <TableCell
                      key={c.label}
                      className={cn(
                        "py-1 text-[13px]",
                        c.right && "text-right tabular-nums",
                      )}
                    >
                      {c.cell(r)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}

export function downloadCsv(name: string, csv: string) {
  const url = URL.createObjectURL(
    new Blob([csv], { type: "text/csv;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function StatePill({
  state,
  building,
}: {
  state: string;
  building?: boolean;
}) {
  if (state === "error") return <Pill tone="bad">View build error</Pill>;
  if (building || state === "building")
    return <Pill tone="warn">Rebuilding…</Pill>;
  if (state === "stale") return <Pill tone="warn">Stale view</Pill>;
  return <Pill tone="ok">Current</Pill>;
}
