import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Panel,
  Pill,
  TmShell,
  useAppState,
  validateRangeSearch,
} from "@/components/tm/shell";
import { AccessLogPanel } from "@/components/tm/accessLog";
import { AccountsPanel } from "@/components/tm/accounts";
import { MicrosoftPanel } from "@/components/tm/microsoft";
import { api, DataChecksPanel } from "@/components/tm/stage4";
import {
  PayrollSettingsPanel,
  PlaybooksPanel,
  SnapshotSettingsPanel,
} from "@/components/tm/stage4-settings";
import { CONFIG_MANIFEST } from "@/lib/manifest";
import { getConfigStatus } from "@/services/appService";

export const Route = createFileRoute("/_protected/settings")({
  validateSearch: validateRangeSearch,
  component: SettingsPage,
});

function SettingsPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const { data: app } = useAppState();
  const { data, isLoading } = useQuery({
    queryKey: ["config-status"],
    queryFn: () => getConfigStatus(),
  });
  // Same query as the Microsoft 365 card; the API enforces admin access again.
  const { data: ms } = useQuery({
    queryKey: ["microsoft"],
    queryFn: () =>
      api<{ capability: { isEmailAdmin: boolean } }>("/api/microsoft"),
  });
  const cfg = app?.config;
  const officeList = (app?.locations?.offices ?? []).map((o) => ({
    slug: o.slug,
    name: o.name,
  }));

  return (
    <TmShell
      search={search}
      onSearch={(s) => navigate({ to: "/settings", search: s })}
    >
      <h1 className="mb-3 text-lg font-semibold">Settings</h1>
      {cfg && (
        <Panel title="Startup validation" className="mb-3">
          <p className="mb-2 text-xs text-[var(--tm-muted)]">
            Mode: {cfg.production ? "production" : "development"} · Timezone:{" "}
            <span className="font-mono">{cfg.timezone}</span> · Extended tabs:{" "}
            {cfg.featureExtendedTabs ? "on" : "off"} · Allowed domains:{" "}
            {cfg.allowedDomains.length
              ? cfg.allowedDomains.join(", ")
              : "any invited user"}
          </p>
          {cfg.errors.length === 0 && cfg.warnings.length === 0 && (
            <Pill tone="ok">No issues</Pill>
          )}
          <ul className="space-y-1 text-[13px]">
            {cfg.errors.map((e) => (
              <li key={e} className="text-red-600">
                Error: {e}
              </li>
            ))}
            {cfg.warnings.map((w) => (
              <li key={w} className="text-amber-700 dark:text-amber-300">
                Warning: {w}
              </li>
            ))}
          </ul>
        </Panel>
      )}
      {app?.viewer.ok && app.viewer.isAccountAdmin && <AccountsPanel />}
      <MicrosoftPanel />
      {ms?.capability.isEmailAdmin && <AccessLogPanel />}
      <PlaybooksPanel offices={officeList} />
      <SnapshotSettingsPanel offices={officeList} />
      <PayrollSettingsPanel />
      <DataChecksPanel />
      {data && (
        <Panel title="Open Dental requests" className="mb-3">
          <p className="text-[13px]">
            {data.effectiveSync.odIntervalSec > 0
              ? `One request every ${data.effectiveSync.odIntervalSec} s per customer key`
              : "No request spacing (local API)"}{" "}
            · up to {data.effectiveSync.officeConcurrency} full pulls and{" "}
            {data.effectiveSync.updateConcurrency} quick updates at once · new
            data daily at {data.effectiveSync.dailyTime} practice time, full
            pull on Saturdays · permissions beyond ApiReadAll{" "}
            {data.effectiveSync.extraPermissions
              ? "confirmed"
              : "not confirmed (5 s minimum on the remote API)"}
          </p>
        </Panel>
      )}
      <Panel title="Configuration manifest">
        {isLoading && <Skeleton className="h-40 w-full" />}
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead className="text-left text-xs text-[var(--tm-muted)]">
              <tr>
                <th className="py-1 pr-3">Variable</th>
                <th className="py-1 pr-3">Purpose</th>
                <th className="py-1 pr-3">Type</th>
                <th className="py-1 pr-3">Default</th>
                <th className="py-1 pr-3">Validation</th>
                <th className="py-1 pr-3">Status</th>
                <th className="py-1">Set?</th>
              </tr>
            </thead>
            <tbody>
              {CONFIG_MANIFEST.map((m) => {
                const set = data?.vars.find((v) => v.name === m.name)?.set;
                return (
                  <tr
                    key={m.name}
                    className="border-t border-[var(--tm-border)] align-top"
                  >
                    <td className="py-1 pr-3 font-mono text-xs">{m.name}</td>
                    <td className="py-1 pr-3">{m.purpose}</td>
                    <td className="py-1 pr-3">
                      {m.secret ? "Secret" : "Setting"}
                    </td>
                    <td className="py-1 pr-3 font-mono text-xs">{m.default}</td>
                    <td className="py-1 pr-3 text-xs">{m.validation}</td>
                    <td className="py-1 pr-3">{m.stage1}</td>
                    <td className="py-1">
                      {m.name.includes("<PREFIX>")
                        ? "per office"
                        : set === undefined
                          ? "—"
                          : set
                            ? "yes"
                            : "no"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
      <p className="mt-2 text-xs text-[var(--tm-muted)]">
        Changes to any of these take effect after the app restarts. Secret
        values are never displayed.
      </p>
      {data && data.perOffice.length > 0 && (
        <Panel title="Per-office keys" className="mt-3">
          {data.perOffice.map((o) => (
            <p key={o.slug} className="text-[13px]">
              <span className="font-mono">{o.slug}</span>:{" "}
              {o.vars
                .map((v) => `${v.name}=${v.set ? "set" : "unset"}`)
                .join(" · ")}
            </p>
          ))}
        </Panel>
      )}
    </TmShell>
  );
}
