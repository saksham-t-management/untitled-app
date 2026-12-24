import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Link2, RefreshCw, Unplug } from "lucide-react";
import { useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { fmtTime, Panel, Pill } from "@/components/tm/shell";
import { api, chipCls, inputCls } from "@/components/tm/stage4";

type Mailbox = {
  id: number;
  kind: "personal";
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
    testEndpoints: boolean;
    emailAdminsConfigured: boolean;
    deprecated: string[];
    customerTenantSet: boolean;
    approvalLinkReason: string | null;
    tokenKeySet: boolean;
    previousTokenKeys: number;
    legacyClientSecrets: number;
    tokensPendingUpgrade: number | null;
  };
  capability: {
    signedIn: boolean;
    canConnectPersonal: boolean;
    canCreateDelegatedLink: boolean;
    isEmailAdmin: boolean;
  };
  me: Mailbox[];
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
const STATUS_LABEL: Record<string, string> = {
  active: "Connected",
  reconnect_required: "Reconnect required",
  disconnected: "Disconnected",
  removed: "Removed",
  retired: "Retired",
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
  const [link, setLink] = useState<{ url: string; expiresAt: string } | null>(
    null,
  );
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
        setLink({ url: r.url as string, expiresAt: String(r.expiresAt) });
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
              title={
                data.settings.approvalLinkReason ?? disabledWhy ?? undefined
              }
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
            only; it connects no mailbox. Creating a new link cancels the
            previous unused one.
          </p>
          {data.settings.approvalLinkReason && (
            <p className="mt-1 text-xs text-[var(--tm-muted)]">
              {data.settings.approvalLinkReason}
            </p>
          )}
          {link && <LinkBox {...link} />}
        </section>

        <section className="rounded-md border border-[var(--tm-border)] p-3 text-[13px]">
          <h3 className="mb-1 font-medium">Personal mailboxes only</h3>
          <p className="text-xs text-[var(--tm-muted)]">
            Every mailbox is connected by its owner and is visible only to that
            person, in the inbox and in the assistant. Organization-wide and
            shared mailbox access has been removed.
          </p>
          <p className="mt-2 text-xs text-[var(--tm-muted)]">
            {c.isEmailAdmin
              ? "As an email administrator you can see connection status and disconnect mailboxes, but you cannot read other people's mail."
              : data.settings.emailAdminsConfigured
                ? "Email administrators can see connection status and disconnect mailboxes; they cannot read your mail."
                : "No email administrators are configured (EMAIL_ADMINS)."}
          </p>
          <p className="mt-2 text-xs text-[var(--tm-muted)]">
            Stored sign-ins are encrypted with a dedicated storage key (
            {data.settings.tokenKeySet ? "set" : "not set"}
            {data.settings.previousTokenKeys
              ? `, ${data.settings.previousTokenKeys} previous`
              : ""}
            ), so replacing the Microsoft client secret does not disconnect
            anyone.
            {data.settings.tokensPendingUpgrade
              ? ` ${data.settings.tokensPendingUpgrade} stored sign-in(s) still being moved to the current key.`
              : ""}
          </p>
          {data.settings.deprecated.length > 0 && (
            <p className="mt-2 text-xs text-[var(--tm-muted)]">
              Ignored/deprecated settings present:{" "}
              {data.settings.deprecated.join(", ")}.
            </p>
          )}
        </section>
      </div>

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
            Inboxes are checked every {data.settings.pollSeconds} s; the first
            import reads the last {data.settings.backfillDays} days.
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
