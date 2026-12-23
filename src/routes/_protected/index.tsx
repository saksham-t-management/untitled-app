import {
  createFileRoute,
  Link,
  Navigate,
  useNavigate,
} from "@tanstack/react-router";
import { Skeleton } from "@/components/ui/skeleton";
import {
  fmtTime,
  Panel,
  SyncPills,
  TmShell,
  useAppState,
  useSyncStatus,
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
      <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-3">
        {offices.map((o) => {
          const ref = REPORTING_OFFICES.find((r) => r.slug === o.slug);
          const s = sync.data?.offices.find((x) => x.slug === o.slug) ?? o.sync;
          return (
            <Link
              key={o.slug}
              to="/office/$slug"
              params={{ slug: o.slug }}
              search={search}
            >
              <Panel className="h-full hover:border-[var(--tm-brand)]">
                <p className="font-semibold">{o.name}</p>
                <p className="mb-2 font-mono text-xs text-[var(--tm-muted)]">
                  {o.slug}
                  {ref ? ` · ${ref.code}` : ""}
                </p>
                {s ? (
                  <SyncPills s={s} />
                ) : (
                  <span className="text-xs text-[var(--tm-muted)]">
                    Status unavailable
                  </span>
                )}
                <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-[var(--tm-muted)]">
                  {o.error ? (
                    <dd className="col-span-2 text-red-600">{o.error}</dd>
                  ) : o.status === "pending" ? (
                    <dd className="col-span-2">
                      Awaiting Open Dental keys; not fetched.
                    </dd>
                  ) : (
                    <>
                      <dt>Last success</dt>
                      <dd className="font-mono">{fmtTime(s?.lastSuccessAt)}</dd>
                      <dt>Next due</dt>
                      <dd className="font-mono">{fmtTime(s?.nextDue)}</dd>
                      {s?.lastError && (
                        <dd
                          className="col-span-2 truncate text-red-600"
                          title={s.lastError}
                        >
                          {s.lastError}
                        </dd>
                      )}
                    </>
                  )}
                </dl>
              </Panel>
            </Link>
          );
        })}
      </div>
      <p className="mt-4 text-xs text-[var(--tm-muted)]">
        Group totals and charts arrive with the reporting stage; nothing is
        shown until reports are calculated from synced data.
      </p>
    </TmShell>
  );
}
