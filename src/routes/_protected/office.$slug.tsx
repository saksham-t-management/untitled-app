import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Skeleton } from "@/components/ui/skeleton";
import {
  type RangeSearch,
  Panel,
  Pill,
  TmShell,
  useAppState,
  validateRangeSearch,
} from "@/components/tm/shell";
import { RESOURCES } from "@/lib/resources";
import { visibleTabs } from "@/lib/tabs";
import { cn } from "@/lib/utils";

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
  const office = data?.locations?.offices.find((o) => o.slug === slug);
  const tabs = visibleTabs(data?.locations?.featureExtendedTabs ?? false);
  const tab =
    tabs.find((t) => t.id === search.tab) ??
    tabs.find((t) => t.id === "financial") ??
    tabs[0];

  return (
    <TmShell
      office={slug}
      search={search}
      onSearch={(s) =>
        navigate({
          to: "/office/$slug",
          params: { slug },
          search: { ...s, tab: search.tab },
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
          <div className="mb-3 flex items-center gap-2">
            <h1 className="text-lg font-semibold">{office.name}</h1>
            {office.status === "configured" ? (
              <Pill tone="ok">Connected</Pill>
            ) : office.status === "pending" ? (
              <Pill tone="warn">Pending — awaiting keys</Pill>
            ) : (
              <Pill tone="bad">Config error</Pill>
            )}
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
          <Panel title="Stored snapshot" className="mt-3">
            {!office.snapshot ? (
              <p className="text-[var(--tm-muted)]">
                No snapshot has been published for this office.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[13px]">
                  <thead className="text-left text-xs text-[var(--tm-muted)]">
                    <tr>
                      <th className="py-1">Resource</th>
                      <th className="py-1 text-right">Rows</th>
                    </tr>
                  </thead>
                  <tbody>
                    {RESOURCES.map((r) => (
                      <tr
                        key={r.resource}
                        className="border-t border-[var(--tm-border)]"
                      >
                        <td className="py-1 font-mono">{r.resource}</td>
                        <td className="py-1 text-right tabular-nums">
                          {office.snapshot?.counts[r.resource] ?? "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </>
      )}
    </TmShell>
  );
}
