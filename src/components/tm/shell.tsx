import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useSignOut } from "@/hooks/useAuth";
import {
  type DateRange,
  describeRange,
  type PresetId,
  PRESETS,
  resolvePreset,
} from "@/lib/dates";
import { cn } from "@/lib/utils";
import { getAppState } from "@/services/appService";

export type RangeSearch = { preset?: PresetId; from?: string; to?: string };

export function validateRangeSearch(s: Record<string, unknown>): RangeSearch {
  const ids = PRESETS.map((p) => p.id) as string[];
  const preset = ids.includes(String(s.preset))
    ? (s.preset as PresetId)
    : undefined;
  return {
    preset,
    from: typeof s.from === "string" ? s.from : undefined,
    to: typeof s.to === "string" ? s.to : undefined,
  };
}

export function useAppState() {
  return useQuery({ queryKey: ["app-state"], queryFn: () => getAppState() });
}

export function rangeOf(s: RangeSearch, tz?: string): DateRange {
  return resolvePreset(s.preset ?? "all", { from: s.from, to: s.to, tz });
}

export const chip =
  "inline-flex h-7 items-center rounded-md border border-[var(--tm-border)] bg-[var(--tm-card)] px-2.5 text-[13px] text-[var(--tm-text)] hover:border-[var(--tm-brand)] disabled:cursor-not-allowed disabled:opacity-50";

export function Panel({
  title,
  children,
  className,
}: {
  title?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={cn(
        "rounded-xl border border-[var(--tm-border)] bg-[var(--tm-card)] p-4",
        className,
      )}
    >
      {title && <h2 className="mb-2 text-[15px] font-semibold">{title}</h2>}
      {children}
    </section>
  );
}

export function Pill({
  tone,
  children,
}: {
  tone: "ok" | "warn" | "bad" | "muted";
  children: React.ReactNode;
}) {
  const tones = {
    ok: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
    warn: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
    bad: "bg-red-500/15 text-red-700 dark:text-red-300",
    muted: "bg-[var(--tm-border)] text-[var(--tm-muted)]",
  };
  return (
    <span
      className={cn(
        "rounded-full px-2 py-0.5 text-xs font-medium",
        tones[tone],
      )}
    >
      {children}
    </span>
  );
}

export function Wordmark() {
  return (
    <Link to="/" search={{}} className="flex items-center gap-2.5">
      <span className="grid size-8 place-items-center rounded-md bg-[var(--tm-brand)] text-sm font-bold text-white">
        T
      </span>
      <span className="leading-tight">
        <span className="block text-[15px] font-semibold text-[var(--tm-brand)]">
          T Management
        </span>
        <span className="block text-xs text-[var(--tm-muted)]">
          Your Dental Partner — practice dashboards
        </span>
      </span>
    </Link>
  );
}

export function TmShell({
  office,
  search,
  onSearch,
  children,
}: {
  office?: string;
  search: RangeSearch;
  onSearch: (s: RangeSearch) => void;
  children: React.ReactNode;
}) {
  const navigate = useNavigate();
  const signOut = useSignOut();
  const { data, error } = useAppState();
  const locs = data?.locations;
  const tz = locs?.timezone;
  const range = rangeOf(search, tz);
  const current = locs?.offices.find((o) => o.slug === office);

  useEffect(() => {
    if (data && !data.viewer.ok && data.viewer.status === 401)
      void navigate({ to: "/sign-in", replace: true });
  }, [data, navigate]);

  const preset = search.preset ?? "all";

  return (
    <div data-flush className="tm h-full overflow-auto">
      <div className="mx-auto w-full max-w-[1180px] px-5 py-4">
        <header className="mb-4 flex flex-col gap-3 border-b border-[var(--tm-border)] pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Wordmark />
            <nav className="flex flex-wrap items-center gap-1.5">
              <Link to="/" search={search} className={chip}>
                Home
              </Link>
              <button
                type="button"
                className={chip}
                disabled
                title="Arrives in a later stage"
              >
                Payroll
              </button>
              <button
                type="button"
                className={chip}
                disabled
                title="Arrives in a later stage"
              >
                Email
              </button>
              <Link to="/settings" search={search} className={chip}>
                Settings
              </Link>
              <button
                type="button"
                className={chip}
                onClick={() =>
                  signOut.mutate(undefined, {
                    onSettled: () => {
                      window.location.href = "/sign-in";
                    },
                  })
                }
              >
                Sign out
              </button>
            </nav>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <select
              aria-label="Office"
              className={chip}
              value={office ?? ""}
              onChange={(e) => {
                const v = e.target.value;
                if (!v) void navigate({ to: "/", search });
                else
                  void navigate({
                    to: "/office/$slug",
                    params: { slug: v },
                    search,
                  });
              }}
            >
              <option value="">Group overview</option>
              {locs?.offices.map((o) => (
                <option key={o.slug} value={o.slug}>
                  {o.name}
                  {o.status === "pending"
                    ? " (pending)"
                    : o.status === "error"
                      ? " (config error)"
                      : ""}
                </option>
              ))}
            </select>
            <select
              aria-label="Date range"
              className={chip}
              value={preset}
              onChange={(e) => onSearch({ preset: e.target.value as PresetId })}
            >
              {PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            {preset === "custom" && (
              <>
                <input
                  type="date"
                  aria-label="From"
                  className={chip}
                  value={search.from ?? ""}
                  onChange={(e) =>
                    onSearch({ ...search, from: e.target.value })
                  }
                />
                <span className="text-[var(--tm-muted)]">to</span>
                <input
                  type="date"
                  aria-label="To"
                  className={chip}
                  value={search.to ?? ""}
                  onChange={(e) => onSearch({ ...search, to: e.target.value })}
                />
              </>
            )}
            <span className="font-mono text-xs text-[var(--tm-muted)]">
              {describeRange(range)}
            </span>
            <span className="ml-auto flex items-center gap-2 text-xs text-[var(--tm-muted)]">
              <span>
                Source:{" "}
                {current
                  ? current.status === "configured"
                    ? "Open Dental API"
                    : "not connected"
                  : "all offices"}
              </span>
              <span>
                Pulled:{" "}
                <span className="font-mono">
                  {current?.snapshot
                    ? new Date(current.snapshot.publishedAt).toLocaleString()
                    : "never"}
                </span>
              </span>
              <button
                type="button"
                className={chip}
                disabled
                title="Data sync arrives in stage 2"
              >
                Refresh
              </button>
            </span>
          </div>
        </header>
        {error && (
          <Panel>
            <p className="text-red-600">
              Could not load the application state.
            </p>
          </Panel>
        )}
        {data && !data.viewer.ok && data.viewer.status !== 401 && (
          <Panel>
            <p className="text-red-600">{data.viewer.error}</p>
          </Panel>
        )}
        {data?.config?.openAccess && (
          <p className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
            Open access (development): sign-in is disabled for this environment.
          </p>
        )}
        {data?.viewer.ok && children}
        <footer className="mt-8 text-xs text-[var(--tm-muted)]">
          Read-only dashboards over the Open Dental API.
        </footer>
      </div>
    </div>
  );
}
