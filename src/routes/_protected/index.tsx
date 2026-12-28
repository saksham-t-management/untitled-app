import {
  createFileRoute,
  Link,
  Navigate,
  useNavigate,
} from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Bars,
  count,
  money,
  percent,
  rangeParams,
  Stat,
  StatGrid,
} from "@/components/tm/report-ui";
import { Pill, type RangeSearch } from "@/components/tm/shell";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { OfficeSyncStatus } from "@/lib/syncTypes";
import { getOverviewReport } from "@/services/appService";
import { DailySnapshotCard, DataChecksPanel } from "@/components/tm/stage4";
import {
  fmtTime,
  Panel,
  SyncPills,
  TmShell,
  useAppState,
  useSyncStatus,
  validateRangeSearch,
} from "@/components/tm/shell";

export const Route = createFileRoute("/_protected/")({
  validateSearch: validateRangeSearch,
  component: HomePage,
});

function HomePage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const { data, isLoading } = useAppState();
  const sync = useSyncStatus();
  const offices = data?.locations?.offices ?? [];

  if (offices.length === 1)
    return (
      <Navigate
        to="/office/$slug"
        params={{ slug: offices[0].slug }}
        search={search}
        replace
      />
    );

  return (
    <TmShell search={search} onSearch={(s) => navigate({ to: "/", search: s })}>
      <h1 className="mb-3 text-lg font-semibold">Group overview</h1>
      {isLoading && <Skeleton className="h-40 w-full" />}
      {data?.locations?.configErrors.map((e) => (
        <p
          key={e}
          className="mb-2 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs"
        >
          Configuration error: {e}
        </p>
      ))}
      {data?.locations && offices.length === 0 && (
        <Panel>
          <p className="font-medium">No offices are configured yet.</p>
          <p className="mt-1 text-[var(--tm-muted)]">
            Set OD_LOCATIONS and each office's Open Dental keys in the app's
            secrets. See Settings for the exact variable names.
          </p>
        </Panel>
      )}
      {offices.length > 0 && (
        <>
          <DailySnapshotCard
            configured={offices
              .filter((o) => o.status === "configured")
              .map((o) => o.slug)}
          />
          <DataChecksPanel />
          <GroupOverview search={search} statuses={sync.data?.offices ?? []} />
        </>
      )}
    </TmShell>
  );
}

function GroupOverview({
  search,
  statuses,
}: {
  search: RangeSearch;
  statuses: OfficeSyncStatus[];
}) {
  const params = rangeParams(search);
  const sig = statuses.map((s) => s.snapshot?.generationId ?? "").join(",");
  const q = useQuery({
    queryKey: ["overview-report", params, sig],
    queryFn: () => getOverviewReport({ data: params }),
    refetchInterval: 60_000,
  });
  if (q.isLoading) return <Skeleton className="h-72 w-full" />;
  if (q.error || !q.data)
    return (
      <Panel>
        <p className="text-red-600">
          Could not load the group overview: {(q.error as Error)?.message}
        </p>
      </Panel>
    );
  const { counts, totals, offices } = q.data;
  const statusOf = (slug: string) => statuses.find((s) => s.slug === slug);
  return (
    <>
      <StatGrid>
        <Stat
          label="Reporting offices"
          value={`${counts.reporting} / ${counts.configured}`}
          hint="with figures / configured"
        />
        <Stat
          label="Pending offices"
          value={count(counts.pending)}
          hint="awaiting keys"
        />
        <Stat
          label="Failed offices"
          value={count(counts.failed)}
          hint={
            counts.downloading
              ? `${counts.downloading} detail downloads running or queued`
              : undefined
          }
        />
        <Stat
          label="Patients"
          value={count(totals.patients)}
          hint="all on file, including inactive"
        />
        <Stat
          label="Booked appointments"
          value={count(totals.booked)}
          hint="including completed and broken"
        />
        <Stat label="Claims" value={count(totals.claims)} />
        <Stat
          label="Completed production"
          value={money(totals.completedProduction)}
          hint="fee minus discount"
        />
        <Stat label="Treatment-plan value" value={money(totals.plannedValue)} />
        <Stat
          label="Group acceptance"
          value={percent(totals.acceptancePct)}
          hint="from summed amounts"
        />
        <Stat
          label="Outstanding est. insurance"
          value={money(totals.outstandingEstimate)}
          hint="estimated − paid, all claims"
        />
      </StatGrid>
      {offices.some((o) => !o.reporting) && (
        <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
          Totals do not include:{" "}
          {offices
            .filter((o) => !o.reporting)
            .map((o) => o.name)
            .join(", ")}
          .
        </p>
      )}
      {offices.some((o) => o.source === "snapshot" || o.figuresStale) && (
        <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
          Older or partial figures (see “Figures as of”):{" "}
          {offices
            .filter((o) => o.source === "snapshot" || o.figuresStale)
            .map((o) =>
              o.source === "snapshot"
                ? `${o.name} (recently active patients only)`
                : o.name,
            )
            .join(", ")}
          .
        </p>
      )}
      {totals.incompleteOffices.length > 0 && (
        <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
          Some offices lack source data for a measure (
          {totals.incompleteOffices.join(", ")}); group totals for that measure
          show “—” rather than a partial sum.
        </p>
      )}
      <div className="mb-3 grid gap-3 lg:grid-cols-[2fr_1fr]">
        <Panel title="Offices">
          <Table>
            <TableHeader>
              <TableRow>
                {[
                  "Office",
                  "Status",
                  "Patients",
                  "Booked",
                  "Production",
                  "Planned",
                  "Acceptance",
                  "Claims",
                  "Figures as of",
                  "Detail snapshot",
                  "Notes",
                ].map((h) => (
                  <TableHead key={h} className="text-xs">
                    {h}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {offices.map((o) => {
                const st = statusOf(o.slug);
                return (
                  <TableRow key={o.slug}>
                    <TableCell className="text-[13px]">
                      <Link
                        to="/office/$slug"
                        params={{ slug: o.slug }}
                        search={search}
                        className="font-medium text-[var(--tm-brand)] hover:underline"
                      >
                        {o.name}
                      </Link>
                    </TableCell>
                    <TableCell>{st ? <SyncPills s={st} /> : null}</TableCell>
                    <TableCell className="text-right tabular-nums text-[13px]">
                      {count(o.patients)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-[13px]">
                      {count(o.booked)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-[13px]">
                      {money(o.completedProduction)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-[13px]">
                      {money(o.plannedValue)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-[13px]">
                      {percent(o.acceptancePct)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-[13px]">
                      {count(o.claims)}
                    </TableCell>
                    <TableCell className="text-xs">
                      {o.figuresAt ? fmtTime(o.figuresAt) : "—"}
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {o.generationId
                        ? `#${o.generationId} · ${fmtTime(o.publishedAt)}`
                        : "none"}
                    </TableCell>
                    <TableCell className="max-w-64 text-xs">
                      {o.error ? (
                        <span className="text-red-600">{o.error}</span>
                      ) : st?.lastError && st.lastErrorPrevious ? (
                        <span className="text-[var(--tm-muted)]">
                          {st.activity === "idle"
                            ? "Last attempt interrupted"
                            : st.activity === "running"
                              ? "Retrying now"
                              : "Retry queued"}
                          . Previous attempt failed ({fmtTime(st.lastErrorAt)}):{" "}
                          {st.lastError}
                        </span>
                      ) : st?.lastError ? (
                        <span className="text-red-600">{st.lastError}</span>
                      ) : o.warnings.length ? (
                        <span title={o.warnings.join("\n")}>
                          <Pill tone="warn">{o.warnings.length} warnings</Pill>
                        </span>
                      ) : o.generationId ? (
                        ""
                      ) : (
                        <span className="text-[var(--tm-muted)]">
                          No snapshot yet
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
              {offices.length === 0 && (
                <TableRow>
                  <TableCell
                    colSpan={11}
                    className="text-center text-xs text-[var(--tm-muted)]"
                  >
                    No configured offices have keys yet.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </Panel>
        <Bars
          title="Completed production by office"
          currency
          horizontal
          data={offices
            .filter((o) => o.completedProduction !== null)
            .map((o) => ({
              label: o.name,
              value: o.completedProduction as number,
            }))}
        />
      </div>
      <p className="text-xs text-[var(--tm-muted)]">
        Only additive measures are summed. Medians, rosters and providers are
        never combined across offices.
      </p>
    </>
  );
}
