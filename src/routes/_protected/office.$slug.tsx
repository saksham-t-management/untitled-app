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
import { getSnapshotDetail } from "@/services/appService";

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
          <Panel title={tab.label}>
            <p className="text-[var(--tm-muted)]">
              This tab's reports are built in a later stage. No figures are
              shown until they are calculated from synced Open Dental data.
            </p>
          </Panel>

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
                      <dt className="text-[var(--tm-muted)]">Last error</dt>
                      <dd className="break-words text-red-600">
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
