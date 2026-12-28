import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useSignOut } from "@/hooks/useAuth";
import {
  type DateRange,
  describeRange,
  type PresetId,
  PRESETS,
  resolvePreset,
} from "@/lib/dates";
import { cn } from "@/lib/utils";
import type { OfficeSyncStatus } from "@/lib/syncTypes";
import { getAppState, getSyncStatus, refreshSync } from "@/services/appService";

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
  // Rechecked periodically so a disabled account sees the access screen.
  return useQuery({
    queryKey: ["app-state"],
    queryFn: () => getAppState(),
    refetchInterval: 60000,
    refetchOnWindowFocus: true,
  });
}

/** Polls operational sync status; reloads app data when a publication changes. */
export function useSyncStatus() {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["sync-status"],
    queryFn: () => getSyncStatus(),
    refetchInterval: (query) =>
      query.state.data?.offices.some((o) => o.activity !== "idle")
        ? 3000
        : 30000,
  });
  const sig = q.data?.offices
    .map((o) => `${o.slug}:${o.snapshot?.generationId ?? ""}`)
    .join("|");
  const prev = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (sig === undefined) return;
    if (prev.current !== undefined && prev.current !== sig) {
      void qc.invalidateQueries({ queryKey: ["app-state"] });
      void qc.invalidateQueries({ queryKey: ["snapshot-detail"] });
    }
    prev.current = sig;
  }, [sig, qc]);
  return q;
}

export function fmtTime(v: string | null | undefined) {
  return v ? new Date(v).toLocaleString() : "never";
}

export function SyncPills({ s }: { s: OfficeSyncStatus }) {
  return (
    <span className="flex flex-wrap items-center gap-1">
      {s.label === "pending" && (
        <Pill tone="warn">Pending — awaiting keys</Pill>
      )}
      {s.label === "config-error" && <Pill tone="bad">Config error</Pill>}
      {s.label === "keys-configured" && (
        <Pill tone="muted">Keys configured</Pill>
      )}
      {s.label === "verified" && <Pill tone="ok">Verified</Pill>}
      {s.activity === "queued" && (
        <Pill tone="muted">Queued #{s.queuePosition}</Pill>
      )}
      {s.activity === "running" && <Pill tone="warn">Running…</Pill>}
      {s.health === "ok" && <Pill tone="ok">Up to date</Pill>}
      {s.health === "stale" && <Pill tone="warn">Stale</Pill>}
      {s.health === "incomplete" && <Pill tone="warn">Incomplete</Pill>}
      {s.health === "failed" && <Pill tone="bad">Last pull failed</Pill>}
      {s.health === "none" && s.keys === "configured" && (
        <Pill tone="muted">No snapshot yet</Pill>
      )}
    </span>
  );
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

const ACCESS_TITLE = {
  access_pending: "Access requested",
  access_declined: "Access request declined",
  access_disabled: "Access disabled",
} as const;

/** Minimal status page for signed-in people without active access. No client data. */
function AccessStateScreen(p: {
  code: keyof typeof ACCESS_TITLE;
  message: string;
  email: string | null;
  requestedAt: string | null;
  onSignOut: () => void;
  signingOut: boolean;
}) {
  return (
    <div data-flush className="tm h-full overflow-auto">
      <div className="mx-auto flex w-full max-w-[520px] flex-col gap-4 px-5 py-16">
        <Wordmark />
        <Panel title={ACCESS_TITLE[p.code]}>
          <div className="space-y-3 text-[13px]">
            <Pill tone={p.code === "access_pending" ? "warn" : "bad"}>
              {p.code === "access_pending"
                ? "Pending approval"
                : p.code === "access_declined"
                  ? "Declined"
                  : "Disabled"}
            </Pill>
            <p>{p.message}</p>
            {p.email && (
              <p className="text-xs text-[var(--tm-muted)]">
                Signed in as {p.email}
                {p.requestedAt && p.code === "access_pending"
                  ? ` · requested ${fmtTime(p.requestedAt)}`
                  : ""}
              </p>
            )}
            <button
              type="button"
              className={chip}
              disabled={p.signingOut}
              onClick={p.onSignOut}
            >
              {p.signingOut ? "Signing out…" : "Sign out"}
            </button>
          </div>
        </Panel>
      </div>
    </div>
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
  const qc = useQueryClient();
  const sync = useSyncStatus();
  const curSync = sync.data?.offices.find((o) => o.slug === office);
  const [notice, setNotice] = useState<string | null>(null);
  const refresh = useMutation({
    mutationFn: () => refreshSync({ data: { office } }),
    onSuccess: (r) => {
      setNotice(
        r.queued.length
          ? `Queued ${r.queued.length} office${r.queued.length > 1 ? "s" : ""} for refresh.`
          : r.skipped.length
            ? `Not fetched: ${r.skipped.map((x) => `${x.office} (${x.reason})`).join(", ")}.`
            : "No configured offices to refresh.",
      );
      void qc.invalidateQueries({ queryKey: ["sync-status"] });
    },
    onError: (e) => setNotice(`Refresh failed: ${(e as Error).message}`),
  });
  const busy = office
    ? curSync && curSync.activity !== "idle"
    : sync.data?.offices.some((o) => o.activity !== "idle");

  useEffect(() => {
    if (data && !data.viewer.ok && data.viewer.status === 401)
      void navigate({ to: "/sign-in", replace: true });
  }, [data, navigate]);

  // A refused data request may mean access was just disabled: re-read state.
  useEffect(() => {
    if (sync.error) void qc.invalidateQueries({ queryKey: ["app-state"] });
  }, [sync.error, qc]);

  const preset = search.preset ?? "all";

  if (data && !data.viewer.ok && data.viewer.code)
    return (
      <AccessStateScreen
        code={data.viewer.code}
        message={data.viewer.error}
        email={data.viewer.email ?? null}
        requestedAt={data.viewer.requestedAt ?? null}
        onSignOut={() =>
          signOut.mutate(undefined, {
            onSettled: () => {
              window.location.href = "/sign-in";
            },
          })
        }
        signingOut={signOut.isPending}
      />
    );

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
              <Link to="/payroll" search={search} className={chip}>
                Payroll
              </Link>
              <Link to="/email" search={search} className={chip}>
                Email
              </Link>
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
                    : current.status === "pending"
                      ? "awaiting keys"
                      : "configuration error"
                  : "all offices"}
              </span>
              <span>
                Pulled:{" "}
                <span className="font-mono">
                  {office
                    ? fmtTime(curSync?.snapshot?.publishedAt)
                    : fmtTime(
                        sync.data?.offices
                          .map((o) => o.snapshot?.publishedAt ?? "")
                          .sort()
                          .at(-1) || null,
                      )}
                </span>
              </span>
              <button
                type="button"
                className={chip}
                disabled={
                  refresh.isPending ||
                  (!!office && current?.status !== "configured")
                }
                title={
                  office && current?.status !== "configured"
                    ? "This office has no valid Open Dental keys"
                    : office
                      ? "Queue this office at the front"
                      : "Queue all configured offices"
                }
                onClick={() => refresh.mutate()}
              >
                {refresh.isPending
                  ? "Queuing…"
                  : busy
                    ? "Refreshing…"
                    : "Refresh"}
              </button>
            </span>
          </div>
        </header>
        {notice && (
          <p className="mb-3 flex items-center justify-between rounded-md border border-[var(--tm-border)] bg-[var(--tm-card)] px-3 py-2 text-xs">
            <span>{notice}</span>
            <button
              type="button"
              className="text-[var(--tm-muted)]"
              onClick={() => setNotice(null)}
            >
              Dismiss
            </button>
          </p>
        )}
        {sync.data?.database && (
          <p className="mb-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs">
            {sync.data.database.message} Open Dental updates are paused for all
            offices and resume on their own once it is fixed. Saved snapshots
            remain available.
          </p>
        )}
        {locs?.dbError && (
          <p className="mb-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs">
            {locs.dbError}
          </p>
        )}
        {sync.error && (
          <p className="mb-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs">
            Sync status unavailable: {(sync.error as Error).message}
          </p>
        )}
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
