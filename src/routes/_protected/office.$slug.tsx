import { DataChecksPanel } from "@/components/tm/stage4";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Skeleton } from "@/components/ui/skeleton";
import {
  fmtTime,
  Panel,
  Pill,
  type RangeSearch,
  SyncPills,
  TmShell,
  useAppState,
  useSyncStatus,
  validateRangeSearch,
} from "@/components/tm/shell";
import { RESOURCES } from "@/lib/resources";
import { visibleTabs } from "@/lib/tabs";
import { cn } from "@/lib/utils";
import {
  getIndependentReport,
  getOfficeReport,
  getSnapshotDetail,
} from "@/services/appService";
import {
  AdminTab,
  ArPanel,
  ClinicalTab,
  CommsTab,
  FinanceTab,
  FinancialTab,
  InsuranceTab,
  PatientsTab,
  ProviderTab,
  type Report,
  SchedulingTab,
} from "@/components/tm/office-tabs";
import { rangeParams, StatePill } from "@/components/tm/report-ui";

type OfficeSearch = RangeSearch & { tab?: string };

export const Route = createFileRoute("/_protected/office/$slug")({
  validateSearch: (s: Record<string, unknown>): OfficeSearch => ({
    ...validateRangeSearch(s),
    tab: typeof s.tab === "string" ? s.tab : undefined,
  }),
  component: OfficePage,
});

function OfficePage() {
  const { slug } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const { data, isLoading } = useAppState();
  const sync = useSyncStatus();
  const office = data?.locations?.offices.find((o) => o.slug === slug);
  const s =
    sync.data?.offices.find((o) => o.slug === slug) ?? office?.sync ?? null;
  const detail = useQuery({
    queryKey: ["snapshot-detail", slug],
    queryFn: () => getSnapshotDetail({ data: slug }),
    enabled: !!office,
  });
  const params = rangeParams(search);
  const report = useQuery({
    queryKey: [
      "office-report",
      slug,
      params,
      s?.snapshot?.generationId ?? null,
    ],
    queryFn: () => getOfficeReport({ data: { office: slug, ...params } }),
    enabled: !!office && office.status === "configured",
    refetchInterval: (q) =>
      q.state.data?.meta.state === "building" || q.state.data?.meta.building
        ? 5000
        : false,
  });
  const independent = useQuery({
    queryKey: ["office-report", slug, params, "independent"],
    queryFn: () => getIndependentReport({ data: { office: slug, ...params } }),
    enabled: report.data === null,
    refetchInterval: 60_000,
  });
  const tabs = visibleTabs(data?.locations?.featureExtendedTabs ?? false);
  const tab =
    tabs.find((t) => t.id === search.tab) ??
    tabs.find((t) => t.id === "financial") ??
    tabs[0];
  const gen = detail.data?.generation;

  return (
    <TmShell
      office={slug}
      search={search}
      onSearch={(x) =>
        navigate({
          to: "/office/$slug",
          params: { slug },
          search: { ...x, tab: search.tab },
        })
      }
    >
      {isLoading && <Skeleton className="h-40 w-full" />}
      {data?.locations && !office && (
        <Panel>
          <p>Office “{slug}” is not configured or not visible to you.</p>
        </Panel>
      )}
      {office && (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <h1 className="text-lg font-semibold">{office.name}</h1>
            {s && <SyncPills s={s} />}
          </div>
          <div className="mb-3 flex gap-1 overflow-x-auto border-b border-[var(--tm-border)]">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() =>
                  navigate({
                    to: "/office/$slug",
                    params: { slug },
                    search: { ...search, tab: t.id },
                  })
                }
                className={cn(
                  "whitespace-nowrap border-b-2 px-3 py-2 text-[13px]",
                  t.id === tab.id
                    ? "border-[var(--tm-brand)] font-semibold text-[var(--tm-brand)]"
                    : "border-transparent text-[var(--tm-muted)] hover:text-[var(--tm-text)]",
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
          {office.error && (
            <p className="mb-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs">
              {office.error}
            </p>
          )}
          <ReportArea
            tab={tab.id}
            slug={slug}
            status={office.status}
            loading={report.isLoading}
            error={report.error as Error | null}
            data={report.data ?? null}
            independent={independent.data ?? null}
            independentError={independent.error as Error | null}
            rangeLabel={
              "preset" in params
                ? (params.preset ?? "all")
                : `${params.from ?? "start"}_${params.to ?? "today"}`
            }
          />

          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <Panel title="Synchronization">
              {s ? (
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px]">
                  <dt className="text-[var(--tm-muted)]">Activity</dt>
                  <dd>
                    {s.activity === "idle"
                      ? "Idle"
                      : `${s.activity === "running" ? "Running" : `Queued (position ${s.queuePosition})`}${s.jobMode ? ` · ${s.jobMode}` : ""}`}
                  </dd>
                  <dt className="text-[var(--tm-muted)]">
                    Last successful pull
                  </dt>
                  <dd className="font-mono">{fmtTime(s.lastSuccessAt)}</dd>
                  <dt className="text-[var(--tm-muted)]">Last full rebuild</dt>
                  <dd className="font-mono">{fmtTime(s.lastFullAt)}</dd>
                  <dt className="text-[var(--tm-muted)]">Last attempt</dt>
                  <dd className="font-mono">{fmtTime(s.lastAttemptAt)}</dd>
                  <dt className="text-[var(--tm-muted)]">Next due</dt>
                  <dd className="font-mono">
                    {s.nextDue ? fmtTime(s.nextDue) : "—"}
                  </dd>
                  {s.lastError && (
                    <>
                      <dt className="text-[var(--tm-muted)]">
                        {s.lastErrorPrevious
                          ? "Previous attempt failed"
                          : "Last error"}
                      </dt>
                      <dd
                        className={
                          s.lastErrorPrevious
                            ? "break-words text-[var(--tm-muted)]"
                            : "break-words text-red-600"
                        }
                      >
                        {s.lastError}{" "}
                        <span className="font-mono text-xs">
                          ({fmtTime(s.lastErrorAt)})
                        </span>
                      </dd>
                    </>
                  )}
                </dl>
              ) : (
                <p className="text-[var(--tm-muted)]">Status unavailable.</p>
              )}
            </Panel>
            <Panel title="Completeness findings">
              {detail.isLoading ? (
                <Skeleton className="h-20 w-full" />
              ) : detail.error ? (
                <p className="text-red-600">
                  Could not read the stored snapshot:{" "}
                  {(detail.error as Error).message}
                </p>
              ) : !gen ? (
                <p className="text-[var(--tm-muted)]">
                  No snapshot has been published for this office.
                </p>
              ) : gen.findings.length === 0 ? (
                <Pill tone="ok">No findings</Pill>
              ) : (
                <ul className="space-y-1.5 text-[13px]">
                  {gen.findings.map((f) => (
                    <li
                      key={`${f.code}-${f.resource ?? ""}-${f.detail}`}
                      className="flex gap-2"
                    >
                      <Pill
                        tone={
                          f.severity === "info"
                            ? "muted"
                            : f.severity === "gap"
                              ? "warn"
                              : "bad"
                        }
                      >
                        {f.severity}
                      </Pill>
                      <span>
                        {f.detail}
                        {f.sample?.length ? (
                          <span className="ml-1 font-mono text-xs text-[var(--tm-muted)]">
                            e.g. {f.sample.slice(0, 5).join(", ")}
                          </span>
                        ) : null}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          </div>
          <div className="mt-3">
            <DataChecksPanel office={slug} />
          </div>

          <Panel title="Stored snapshot" className="mt-3">
            {!gen ? (
              <p className="text-[var(--tm-muted)]">
                No snapshot has been published for this office.
              </p>
            ) : (
              <>
                <p className="mb-2 text-xs text-[var(--tm-muted)]">
                  Generation <span className="font-mono">#{gen.id}</span> ·{" "}
                  {gen.kind} · pull started{" "}
                  <span className="font-mono">{fmtTime(gen.started_at)}</span> ·{" "}
                  {gen.complete ? "complete" : "incomplete — see findings"}
                </p>
                <div className="max-h-[420px] overflow-auto">
                  <table className="w-full text-[13px]">
                    <thead className="sticky top-0 bg-[var(--tm-card)] text-left text-xs text-[var(--tm-muted)]">
                      <tr>
                        <th className="py-1">Resource</th>
                        <th className="py-1 text-right">Stored rows</th>
                        <th className="py-1 pl-4">Coverage</th>
                        <th className="py-1 pl-4">Last pull</th>
                      </tr>
                    </thead>
                    <tbody>
                      {RESOURCES.map((r) => {
                        const pulls =
                          detail.data?.pulls.filter(
                            (p) => p.resource === r.resource,
                          ) ?? [];
                        const failed = pulls.some((p) => p.status === "failed");
                        const partial = pulls.some(
                          (p) => p.status === "partial",
                        );
                        const cov = gen.coverage[r.resource];
                        return (
                          <tr
                            key={r.resource}
                            className="border-t border-[var(--tm-border)]"
                          >
                            <td className="py-1 font-mono">{r.resource}</td>
                            <td className="py-1 text-right tabular-nums">
                              {gen.counts[r.resource] ?? 0}
                            </td>
                            <td className="py-1 pl-4 font-mono text-xs">
                              {cov
                                ? `${cov.from ?? "…"} → ${cov.to ?? "…"}`
                                : "—"}
                            </td>
                            <td className="py-1 pl-4">
                              {failed ? (
                                <Pill tone="bad">failed</Pill>
                              ) : partial ? (
                                <Pill tone="warn">capped</Pill>
                              ) : pulls.length ? (
                                <Pill tone="ok">ok</Pill>
                              ) : (
                                <span className="text-xs text-[var(--tm-muted)]">
                                  patient-scoped / carried over
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </Panel>
        </>
      )}
    </TmShell>
  );
}

function ReportArea({
  tab,
  slug,
  status,
  loading,
  error,
  data,
  independent,
  independentError,
  rangeLabel,
}: {
  tab: string;
  slug: string;
  status: string;
  loading: boolean;
  error: Error | null;
  data: Report | null;
  independent: Awaited<ReturnType<typeof getIndependentReport>> | null;
  independentError: Error | null;
  rangeLabel: string;
}) {
  if (status !== "configured")
    return (
      <Panel>
        <p className="text-[var(--tm-muted)]">
          {status === "pending"
            ? "This office is awaiting Open Dental keys; nothing is fetched or reported."
            : "This office has a configuration error; reports are unavailable."}
        </p>
      </Panel>
    );
  if (loading) return <Skeleton className="h-72 w-full" />;
  if (error)
    return (
      <Panel>
        <p className="text-red-600">Could not load reports: {error.message}</p>
      </Panel>
    );
  if (!data)
    return (
      <>
        {tab === "production" && independent?.providerReport && (
          <ProviderTab
            r={independent.providerReport}
            office={slug}
            rangeLabel={rangeLabel}
          />
        )}
        {tab === "production" && independent?.ledgerReason && (
          <Panel className="mb-3">
            <p className="text-[var(--tm-muted)]">{independent.ledgerReason}</p>
          </Panel>
        )}
        {tab === "finance" && independent && (
          <ArPanel ar={independent.arAging} office={slug} />
        )}
        {independentError && (
          <Panel className="mb-3">
            <p className="text-red-600">
              Could not load the ledger or AR aging: {independentError.message}
            </p>
          </Panel>
        )}
        <Panel className="mt-3">
          <p className="text-[var(--tm-muted)]">
            No snapshot has been published for this office yet, so there is
            nothing {tab === "production" || tab === "finance" ? "more " : ""}
            to report. Use Refresh to queue a pull.
          </p>
        </Panel>
      </>
    );
  const m = data.meta;
  const body = (() => {
    switch (tab) {
      case "patients":
        return data.patients && <PatientsTab r={data.patients} />;
      case "scheduling":
        return data.scheduling && <SchedulingTab r={data.scheduling} />;
      case "clinical":
        return data.clinical && <ClinicalTab r={data.clinical} />;
      case "financial":
        return data.financial && <FinancialTab r={data.financial} />;
      case "finance":
        return (
          data.finance && (
            <FinanceTab
              r={data.finance}
              office={slug}
              rangeLabel={rangeLabel}
            />
          )
        );
      case "production":
        return (
          data.providerReport && (
            <ProviderTab
              r={data.providerReport}
              office={slug}
              rangeLabel={rangeLabel}
            />
          )
        );
      case "insurance":
        return data.insurance && <InsuranceTab r={data.insurance} />;
      case "comms":
        return data.comms && <CommsTab r={data.comms} />;
      case "admin":
        return data.admin && <AdminTab r={data.admin} />;
    }
    return null;
  })();
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-[var(--tm-muted)]">
        <StatePill state={m.state} building={m.building} />
        <span>
          Source: {m.source} · generation{" "}
          <span className="font-mono">#{m.generationId}</span>
          {m.generationId !== m.liveGenerationId && (
            <> (live is #{m.liveGenerationId}; this view is being replaced)</>
          )}{" "}
          · data fetched{" "}
          <span className="font-mono">{fmtTime(m.lastFetchedAt)}</span> · view
          built <span className="font-mono">{fmtTime(m.builtAt)}</span>
        </span>
        {!m.complete && <Pill tone="warn">Snapshot incomplete</Pill>}
        {m.inheritedFindings.length > 0 && (
          <Pill tone="warn">
            {m.inheritedFindings.length} inherited findings
          </Pill>
        )}
        {m.failedResources.length > 0 && (
          <Pill tone="bad">Failed: {m.failedResources.join(", ")}</Pill>
        )}
      </div>
      {m.error && (
        <p className="mb-3 text-xs text-red-600">
          Latest view rebuild failed: {m.error}. Showing the previous view.
        </p>
      )}
      {body ?? (
        <Panel>
          <p className="text-[var(--tm-muted)]">This tab is not available.</p>
        </Panel>
      )}
      <p className="mt-2 text-xs text-[var(--tm-muted)]">{m.notices[0]}</p>
    </>
  );
}
