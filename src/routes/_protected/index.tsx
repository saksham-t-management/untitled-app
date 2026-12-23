import {
  createFileRoute,
  Link,
  Navigate,
  useNavigate,
} from "@tanstack/react-router";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Panel,
  Pill,
  TmShell,
  useAppState,
  validateRangeSearch,
} from "@/components/tm/shell";
import { REPORTING_OFFICES } from "@/lib/offices";

export const Route = createFileRoute("/_protected/")({
  validateSearch: validateRangeSearch,
  component: HomePage,
});

function HomePage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const { data, isLoading } = useAppState();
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
      <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">
        {offices.map((o) => {
          const ref = REPORTING_OFFICES.find((r) => r.slug === o.slug);
          return (
            <Link
              key={o.slug}
              to="/office/$slug"
              params={{ slug: o.slug }}
              search={search}
            >
              <Panel className="h-full hover:border-[var(--tm-brand)]">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="font-semibold">{o.name}</p>
                    <p className="font-mono text-xs text-[var(--tm-muted)]">
                      {o.slug}
                      {ref ? ` · ${ref.code}` : ""}
                    </p>
                  </div>
                  {o.status === "configured" ? (
                    <Pill tone="ok">Connected</Pill>
                  ) : o.status === "pending" ? (
                    <Pill tone="warn">Pending</Pill>
                  ) : (
                    <Pill tone="bad">Config error</Pill>
                  )}
                </div>
                <p className="mt-3 text-xs text-[var(--tm-muted)]">
                  {o.error ??
                    (o.snapshot
                      ? `Snapshot ${o.snapshot.complete ? "complete" : "incomplete"} · pulled ${new Date(o.snapshot.publishedAt).toLocaleString()}`
                      : o.status === "pending"
                        ? "Awaiting Open Dental keys."
                        : "No data pulled yet.")}
                </p>
              </Panel>
            </Link>
          );
        })}
      </div>
      <p className="mt-4 text-xs text-[var(--tm-muted)]">
        Group totals and charts arrive with the reporting stage; nothing is
        shown until real data is synced.
      </p>
    </TmShell>
  );
}
