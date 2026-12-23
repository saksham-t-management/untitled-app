import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Link2, RefreshCw, Search, Unplug } from "lucide-react";
import { useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { fmtTime, Panel, Pill } from "@/components/tm/shell";
import { api, chipCls, inputCls } from "@/components/tm/stage4";

type Mailbox = {
  id: number;
  kind: "personal" | "organization";
  address: string | null;
  displayName: string | null;
  owner: string | null;
  status: string;
  connectedAt: string | null;
  lastCheckAt: string | null;
  lastCheckOk: boolean | null;
  lastError: string | null;
};
type MsStatus = {
  configured: boolean;
  reason: string | null;
  settings: {
    redirectUri: string | null;
    authority: string;
    tenantPinned: boolean;
    pollSeconds: number;
    backfillDays: number;
    directoryRefreshHours: number;
    testEndpoints: boolean;
    emailAdminsConfigured: boolean;
  };
  capability: {
    signedIn: boolean;
    canConnectPersonal: boolean;
    canCreateDelegatedLink: boolean;
    isEmailAdmin: boolean;
    canManageOrg: boolean;
    canSwitchOrg: boolean;
  };
  me: Mailbox[];
  org: {
    tenantId: string;
    name: string | null;
    connectedBy: string | null;
    connectedAt: string;
  } | null;
  orgMailboxes: Mailbox[];
  personalMailboxes: Mailbox[];
  jobs: Array<{
    key: string;
    status: string;
    last_run_at: string | null;
    last_ok_at: string | null;
    next_run_at: string | null;
    last_error: string | null;
    detail: Record<string, unknown>;
  }>;
  activity: Array<{
    id: number;
    at: string;
    actor: string | null;
    event: string;
    mailbox_id: number | null;
    detail: string | null;
  }>;
};
type Person = {
  object_id: string;
  display_name: string | null;
  mail: string | null;
  user_principal_name: string | null;
  account_enabled: boolean | null;
};

const STATUS_LABEL: Record<string, string> = {
  active: "Connected",
  reconnect_required: "Reconnect required",
  disconnected: "Disconnected",
  removed: "Removed",
};
const tone = (s: string) =>
  s === "active" ? "ok" : s === "reconnect_required" ? "bad" : "muted";

function StatusPill({ status }: { status: string }) {
  return <Pill tone={tone(status)}>{STATUS_LABEL[status] ?? status}</Pill>;
}

function LinkBox({ url, expiresAt }: { url: string; expiresAt: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <input readOnly value={url} className={`${inputCls} min-w-0 flex-1`} />
      <button
        type="button"
        className={chipCls}
        onClick={() => {
          void navigator.clipboard?.writeText(url).then(() => setCopied(true));
        }}
      >
        {copied ? (
          <Check className="size-3.5" />
        ) : (
          <Copy className="size-3.5" />
        )}
        {copied ? "Copied" : "Copy"}
      </button>
      <span className="text-xs text-[var(--tm-muted)]">
        Valid 7 days, usable once (until {fmtTime(expiresAt)}).
      </span>
    </div>
  );
}

const post = <T,>(action: string, body: Record<string, unknown> = {}) =>
  api<T>(`/api/microsoft/${action}`, {
    method: "POST",
    body: JSON.stringify(body),
  });

export function MicrosoftPanel() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ["microsoft"],
    queryFn: () => api<MsStatus>("/api/microsoft"),
  });
  const [msg, setMsg] = useState<string | null>(null);
  const [links, setLinks] = useState<
    Partial<
      Record<
        "org_consent" | "delegated_approval",
        { url: string; expiresAt: string }
      >
    >
  >({});
  const [q, setQ] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: ["microsoft"] });
  const act = useMutation({
    mutationFn: async (p: { action: string; body?: Record<string, unknown> }) =>
      post<Record<string, unknown>>(p.action, p.body),
    onSuccess: (r, p) => {
      setMsg(null);
      if (typeof r.url === "string" && p.action.endsWith("-start")) {
        window.location.assign(r.url);
        return;
      }
      if (p.action === "invite" && typeof r.url === "string")
        setLinks((l) => ({
          ...l,
          [p.body?.purpose as "org_consent"]: {
            url: r.url as string,
            expiresAt: String(r.expiresAt),
          },
        }));
      if (p.action === "check")
        setMsg(
          r.coalesced
            ? "A check is already queued for this mailbox."
            : "Check queued; it runs in the background.",
        );
      void refresh();
    },
    onError: (e) => setMsg((e as Error).message),
  });
  const dir = useQuery({
    queryKey: ["microsoft-directory", q],
    queryFn: () =>
      api<{ people: Person[] }>(
        `/api/microsoft/directory?q=${encodeURIComponent(q)}`,
      ),
    enabled:
      !!data?.capability.canManageOrg && !!data.org && q.trim().length >= 2,
  });

  if (isLoading)
    return (
      <Panel title="Microsoft 365" className="mb-3">
        <Skeleton className="h-32 w-full" />
      </Panel>
    );
  if (error || !data)
    return (
      <Panel title="Microsoft 365" className="mb-3">
        <p className="text-[13px] text-red-600">
          Microsoft 365 status is unavailable: {(error as Error)?.message}
        </p>
      </Panel>
    );
  const c = data.capability;
  const busy = act.isPending;
  const disabledWhy = !data.configured
    ? (data.reason ?? "Not configured.")
    : null;
  const myActive = data.me.filter((m) => m.status !== "disconnected");
  const dirJob = data.jobs.find((j) => j.key === "directory");

  return (
    <Panel title="Microsoft 365" className="mb-3">
      <div className="mb-3 flex flex-wrap items-center gap-2 text-[13px]">
        {data.configured ? (
          <Pill tone="ok">Configured</Pill>
        ) : (
          <Pill tone="muted">Not configured</Pill>
        )}
        <span className="text-xs text-[var(--tm-muted)]">
          {disabledWhy ??
            `Sign-in authority: ${data.settings.authority}${data.settings.testEndpoints ? " · test endpoints" : ""} · redirect ${data.settings.redirectUri}`}
        </span>
      </div>
      {msg && <p className="mb-2 text-[13px] text-[var(--tm-muted)]">{msg}</p>}

      <div className="grid gap-3 md:grid-cols-2">
        <section className="rounded-md border border-[var(--tm-border)] p-3 text-[13px]">
          <h3 className="mb-1 font-medium">My mailbox</h3>
          <p className="mb-2 text-xs text-[var(--tm-muted)]">
            Messages from your own mailbox are visible only to you.
          </p>
          {myActive.length === 0 && (
            <p className="mb-2 text-xs text-[var(--tm-muted)]">
              No mailbox connected.
            </p>
          )}
          {myActive.map((m) => (
            <div key={m.id} className="mb-2 flex flex-wrap items-center gap-2">
              <span className="font-medium">{m.address ?? m.displayName}</span>
              <StatusPill status={m.status} />
              {m.lastCheckAt && (
                <span className="text-xs text-[var(--tm-muted)]">
                  checked {fmtTime(m.lastCheckAt)}
                  {m.lastCheckOk === false ? " (failed)" : ""}
                </span>
              )}
              <button
                type="button"
                className={chipCls}
                disabled={busy || !data.configured || m.status !== "active"}
                onClick={() =>
                  act.mutate({ action: "check", body: { mailboxId: m.id } })
                }
              >
                <RefreshCw className="size-3.5" /> Check now
              </button>
              <button
                type="button"
                className={chipCls}
                disabled={busy}
                onClick={() =>
                  act.mutate({
                    action: "personal-disconnect",
                    body: { mailboxId: m.id },
                  })
                }
              >
                <Unplug className="size-3.5" /> Disconnect
              </button>
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={chipCls}
              disabled={busy || !c.canConnectPersonal}
              title={
                !c.signedIn
                  ? "Sign in to connect a mailbox."
                  : (disabledWhy ?? undefined)
              }
              onClick={() => act.mutate({ action: "personal-start" })}
            >
              <Link2 className="size-3.5" />
              {myActive.some((m) => m.status === "reconnect_required")
                ? "Reconnect my mailbox"
                : "Connect my mailbox"}
            </button>
            <button
              type="button"
              className={chipCls}
              disabled={busy || !c.canCreateDelegatedLink}
              onClick={() =>
                act.mutate({
                  action: "invite",
                  body: { purpose: "delegated_approval" },
                })
              }
            >
              Create approval link for IT
            </button>
          </div>
          <p className="mt-1 text-xs text-[var(--tm-muted)]">
            If Microsoft says your organization must approve the app first, send
            this link to your IT administrator. It approves mailbox connections
            only; it connects no mailbox.
          </p>
          {links.delegated_approval && (
            <LinkBox {...links.delegated_approval} />
          )}
        </section>

        <section className="rounded-md border border-[var(--tm-border)] p-3 text-[13px]">
          <h3 className="mb-1 font-medium">Organization</h3>
          {data.org ? (
            <p className="mb-2">
              <Pill tone="ok">Connected</Pill>{" "}
              <span className="font-medium">
                {data.org.name ?? "Organization"}
              </span>{" "}
              <span className="text-xs text-[var(--tm-muted)]">
                since {fmtTime(data.org.connectedAt)}
                {data.org.connectedBy ? ` by ${data.org.connectedBy}` : ""}
              </span>
            </p>
          ) : (
            <p className="mb-2 text-xs text-[var(--tm-muted)]">
              Not connected. Shared mailboxes need an organization approval.
            </p>
          )}
          {!c.isEmailAdmin && (
            <p className="text-xs text-[var(--tm-muted)]">
              Only email administrators can connect the organization or choose
              shared mailboxes.
              {!data.settings.emailAdminsConfigured &&
                " No email administrators are configured (EMAIL_ADMINS)."}
            </p>
          )}
          {c.isEmailAdmin && (
            <>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={chipCls}
                  disabled={
                    busy || !c.canManageOrg || (!!data.org && !c.canSwitchOrg)
                  }
                  title={
                    data.org && !c.canSwitchOrg
                      ? "This app is pinned to one tenant (MS_TENANT_ID)."
                      : (disabledWhy ?? undefined)
                  }
                  onClick={() => act.mutate({ action: "org-start" })}
                >
                  <Link2 className="size-3.5" />
                  {data.org
                    ? "Connect a different organization"
                    : "Connect organization"}
                </button>
                <button
                  type="button"
                  className={chipCls}
                  disabled={busy || !c.canManageOrg}
                  onClick={() =>
                    act.mutate({
                      action: "invite",
                      body: { purpose: "org_consent" },
                    })
                  }
                >
                  Create organization approval link
                </button>
                {data.org && (
                  <button
                    type="button"
                    className={chipCls}
                    disabled={busy}
                    onClick={() => act.mutate({ action: "org-disconnect" })}
                  >
                    <Unplug className="size-3.5" /> Disconnect
                  </button>
                )}
              </div>
              {links.org_consent && <LinkBox {...links.org_consent} />}
              {data.org && (
                <p className="mt-1 text-xs text-[var(--tm-muted)]">
                  Disconnecting stops use here; withdraw the approval itself in
                  Microsoft Entra.
                </p>
              )}
            </>
          )}
        </section>
      </div>

      {data.org && (
        <section className="mt-3 rounded-md border border-[var(--tm-border)] p-3 text-[13px]">
          <h3 className="mb-1 font-medium">Shared mailboxes</h3>
          <p className="mb-2 text-xs text-[var(--tm-muted)]">
            Visible to every signed-in user of this app.
          </p>
          {data.orgMailboxes.length === 0 && (
            <p className="text-xs text-[var(--tm-muted)]">None chosen yet.</p>
          )}
          {data.orgMailboxes.map((m) => (
            <div key={m.id} className="mb-1 flex flex-wrap items-center gap-2">
              <span className="font-medium">{m.displayName ?? m.address}</span>
              <span className="text-xs text-[var(--tm-muted)]">
                {m.address}
              </span>
              <StatusPill status={m.status} />
              {m.lastCheckAt && (
                <span className="text-xs text-[var(--tm-muted)]">
                  checked {fmtTime(m.lastCheckAt)}
                  {m.lastCheckOk === false ? ` (failed: ${m.lastError})` : ""}
                </span>
              )}
              {c.canManageOrg && (
                <>
                  <button
                    type="button"
                    className={chipCls}
                    disabled={busy}
                    onClick={() =>
                      act.mutate({ action: "check", body: { mailboxId: m.id } })
                    }
                  >
                    <RefreshCw className="size-3.5" /> Check now
                  </button>
                  <button
                    type="button"
                    className={chipCls}
                    disabled={busy}
                    onClick={() =>
                      act.mutate({
                        action: "mailbox-remove",
                        body: { mailboxId: m.id },
                      })
                    }
                  >
                    Remove
                  </button>
                </>
              )}
            </div>
          ))}
          {c.canManageOrg && (
            <div className="mt-2">
              <div className="flex items-center gap-2">
                <Search className="size-3.5 text-[var(--tm-muted)]" />
                <input
                  className={`${inputCls} w-72`}
                  placeholder="Search the directory (name or address)"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
                <span className="text-xs text-[var(--tm-muted)]">
                  Directory{" "}
                  {dirJob?.last_ok_at
                    ? `read ${fmtTime(dirJob.last_ok_at)}`
                    : "not read yet"}
                </span>
              </div>
              {dir.isLoading && <Skeleton className="mt-2 h-16 w-full" />}
              {dir.data && dir.data.people.length === 0 && (
                <p className="mt-1 text-xs text-[var(--tm-muted)]">
                  No matches.
                </p>
              )}
              <ul className="mt-1">
                {dir.data?.people.map((p) => {
                  const chosen = data.orgMailboxes.some(
                    (m) => m.address === (p.mail ?? p.user_principal_name),
                  );
                  return (
                    <li
                      key={p.object_id}
                      className="flex items-center gap-2 border-t border-[var(--tm-border)] py-1"
                    >
                      <span>{p.display_name}</span>
                      <span className="text-xs text-[var(--tm-muted)]">
                        {p.mail ?? p.user_principal_name}
                      </span>
                      <button
                        type="button"
                        className={`${chipCls} ml-auto`}
                        disabled={busy || chosen}
                        onClick={() =>
                          act.mutate({
                            action: "mailbox-add",
                            body: { objectId: p.object_id },
                          })
                        }
                      >
                        {chosen ? "Added" : "Add"}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>
      )}

      {c.isEmailAdmin && data.personalMailboxes.length > 0 && (
        <section className="mt-3 rounded-md border border-[var(--tm-border)] p-3 text-[13px]">
          <h3 className="mb-1 font-medium">Personal mailboxes (status only)</h3>
          <p className="mb-2 text-xs text-[var(--tm-muted)]">
            Administrators see connection status and can disconnect; only the
            owner can read messages.
          </p>
          {data.personalMailboxes.map((m) => (
            <div key={m.id} className="mb-1 flex flex-wrap items-center gap-2">
              <span>{m.address}</span>
              <span className="text-xs text-[var(--tm-muted)]">
                owner {m.owner}
              </span>
              <StatusPill status={m.status} />
              {m.status !== "disconnected" && (
                <button
                  type="button"
                  className={chipCls}
                  disabled={busy}
                  onClick={() =>
                    act.mutate({
                      action: "personal-disconnect",
                      body: { mailboxId: m.id },
                    })
                  }
                >
                  <Unplug className="size-3.5" /> Disconnect
                </button>
              )}
            </div>
          ))}
        </section>
      )}

      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <section className="text-[13px]">
          <h3 className="mb-1 font-medium">Background jobs</h3>
          {data.jobs.length === 0 ? (
            <p className="text-xs text-[var(--tm-muted)]">
              No jobs have run yet.
            </p>
          ) : (
            <ul>
              {data.jobs.map((j) => (
                <li key={j.key} className="text-xs">
                  <span className="font-mono">{j.key}</span>:{" "}
                  <Pill
                    tone={
                      j.status === "ok"
                        ? "ok"
                        : j.status === "failed"
                          ? "bad"
                          : "muted"
                    }
                  >
                    {j.status}
                  </Pill>{" "}
                  {j.last_run_at
                    ? `last ${fmtTime(j.last_run_at)}`
                    : "never run"}
                  {j.next_run_at ? ` · next ${fmtTime(j.next_run_at)}` : ""}
                  {j.last_error ? ` · ${j.last_error}` : ""}
                </li>
              ))}
            </ul>
          )}
          <p className="mt-1 text-xs text-[var(--tm-muted)]">
            Directory refresh every {data.settings.directoryRefreshHours} h.
            Inbox reading (every {data.settings.pollSeconds} s, first{" "}
            {data.settings.backfillDays} days) arrives in the next stage.
          </p>
        </section>
        <section className="text-[13px]">
          <h3 className="mb-1 font-medium">Recent connection activity</h3>
          {data.activity.length === 0 ? (
            <p className="text-xs text-[var(--tm-muted)]">No activity yet.</p>
          ) : (
            <ul className="max-h-40 overflow-auto">
              {data.activity.map((a) => (
                <li
                  key={a.id}
                  className="border-t border-[var(--tm-border)] py-0.5 text-xs"
                >
                  {fmtTime(a.at)} · {a.event.replaceAll("_", " ")}
                  {a.actor ? ` · ${a.actor}` : ""}
                  {a.detail ? ` · ${a.detail}` : ""}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Panel>
  );
}
