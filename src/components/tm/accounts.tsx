import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { fmtTime, Panel, Pill } from "@/components/tm/shell";
import { api, chipCls } from "@/components/tm/stage4";

type Status = "pending" | "active" | "disabled" | "declined";
type Account = {
  id: number;
  email: string;
  name: string | null;
  status: Status;
  requestedAt: string;
  requestIp: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  requestNotice: string | null;
  approvalNotice: string | null;
  isAccountAdmin: boolean;
  isSelf: boolean;
};
type HistoryRow = {
  id: number;
  email: string | null;
  at: string;
  action: string;
  actor: string | null;
  fromStatus: string | null;
  toStatus: string | null;
  note: string | null;
};
type Payload = {
  accounts: Account[];
  history: HistoryRow[];
  admins: { source: string; configured: number; usable: number };
  mail: { configured: boolean; reason?: string | null };
};
type Decision = "approve" | "decline" | "disable" | "enable";

const TONE: Record<Status, "ok" | "warn" | "bad" | "muted"> = {
  pending: "warn",
  active: "ok",
  disabled: "bad",
  declined: "muted",
};
const ACTIONS: Record<Status, Array<{ d: Decision; label: string }>> = {
  pending: [
    { d: "approve", label: "Approve" },
    { d: "decline", label: "Decline" },
  ],
  active: [{ d: "disable", label: "Disable" }],
  disabled: [{ d: "enable", label: "Re-enable" }],
  declined: [],
};

/** Settings → Accounts (account administrators only; enforced by the API). */
export function AccountsPanel() {
  const qc = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const { data, isLoading, error } = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Payload>("/api/accounts"),
  });
  const decide = useMutation({
    mutationFn: (v: { id: number; decision: Decision }) =>
      api<{ account: Account }>("/api/accounts", {
        method: "POST",
        body: JSON.stringify(v),
      }),
    onSuccess: (r, v) => {
      setNotice(
        `${r.account.email}: ${v.decision === "enable" ? "re-enabled" : `${v.decision}d`}.${
          v.decision === "approve" && r.account.approvalNotice
            ? ` Notice ${r.account.approvalNotice}.`
            : ""
        }`,
      );
      void qc.invalidateQueries({ queryKey: ["accounts"] });
    },
    onError: (e) => setNotice((e as Error).message),
  });
  const pending = data?.accounts.filter((a) => a.status === "pending") ?? [];

  return (
    <Panel title="Accounts" className="mb-3">
      <p className="mb-2 text-xs text-[var(--tm-muted)]">
        Sign-in is handled by the AI Squared platform. This list controls who
        may use T Management once signed in. An allowed email domain never
        grants access by itself.
      </p>
      {isLoading && <Skeleton className="h-24 w-full" />}
      {error && (
        <p className="text-[13px] text-red-600">{(error as Error).message}</p>
      )}
      {data && (
        <>
          <div className="mb-2 flex flex-wrap gap-2 text-xs">
            <Pill tone={pending.length ? "warn" : "muted"}>
              {pending.length} pending
            </Pill>
            <Pill tone={data.admins.usable > 1 ? "ok" : "warn"}>
              {data.admins.usable} usable administrator
              {data.admins.usable === 1 ? "" : "s"} ({data.admins.source})
            </Pill>
            {!data.mail.configured && (
              <Pill tone="muted">
                Notices not sent: {data.mail.reason ?? "mail not configured"}
              </Pill>
            )}
          </div>
          {notice && (
            <p className="mb-2 rounded-md border border-[var(--tm-border)] px-3 py-2 text-xs">
              {notice}
            </p>
          )}
          {data.accounts.length === 0 ? (
            <p className="text-[13px] text-[var(--tm-muted)]">
              No one has signed in yet.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead className="text-left text-xs text-[var(--tm-muted)]">
                  <tr>
                    <th className="py-1 pr-3">Person</th>
                    <th className="py-1 pr-3">Status</th>
                    <th className="py-1 pr-3">Requested</th>
                    <th className="py-1 pr-3">Decision</th>
                    <th className="py-1 pr-3">Notices</th>
                    <th className="py-1" />
                  </tr>
                </thead>
                <tbody>
                  {data.accounts.map((a) => (
                    <tr
                      key={a.id}
                      className="border-t border-[var(--tm-border)] align-top"
                    >
                      <td className="py-1.5 pr-3">
                        <div>{a.name ?? a.email}</div>
                        <div className="text-xs text-[var(--tm-muted)]">
                          {a.email}
                          {a.isAccountAdmin && " · administrator"}
                          {a.isSelf && " · you"}
                        </div>
                      </td>
                      <td className="py-1.5 pr-3">
                        <Pill tone={TONE[a.status]}>{a.status}</Pill>
                      </td>
                      <td className="py-1.5 pr-3 text-xs">
                        <div className="font-mono">
                          {fmtTime(a.requestedAt)}
                        </div>
                        <div className="text-[var(--tm-muted)]">
                          IP {a.requestIp ?? "unknown"}
                        </div>
                      </td>
                      <td className="py-1.5 pr-3 text-xs">
                        {a.decidedBy ? (
                          <>
                            <div>{a.decidedBy}</div>
                            <div className="font-mono text-[var(--tm-muted)]">
                              {fmtTime(a.decidedAt)}
                            </div>
                          </>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="py-1.5 pr-3 text-xs text-[var(--tm-muted)]">
                        {a.requestNotice && (
                          <div>Request: {a.requestNotice}</div>
                        )}
                        {a.approvalNotice && (
                          <div>Approval: {a.approvalNotice}</div>
                        )}
                      </td>
                      <td className="py-1.5 text-right">
                        {a.isSelf ? (
                          <span className="text-xs text-[var(--tm-muted)]">
                            Another administrator must change this
                          </span>
                        ) : (
                          <span className="inline-flex gap-1.5">
                            {ACTIONS[a.status].map((x) => (
                              <button
                                key={x.d}
                                type="button"
                                className={chipCls}
                                disabled={decide.isPending}
                                onClick={() =>
                                  decide.mutate({ id: a.id, decision: x.d })
                                }
                              >
                                {x.label}
                              </button>
                            ))}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <button
            type="button"
            className={`${chipCls} mt-3`}
            onClick={() => setShowHistory((s) => !s)}
          >
            {showHistory ? "Hide decision history" : "Show decision history"}
          </button>
          {showHistory && (
            <ul className="mt-2 space-y-1 text-xs">
              {data.history.length === 0 && (
                <li className="text-[var(--tm-muted)]">No history yet.</li>
              )}
              {data.history.map((h) => (
                <li key={h.id}>
                  <span className="font-mono">{fmtTime(h.at)}</span> ·{" "}
                  {h.email ?? "?"} · {h.action}
                  {h.fromStatus || h.toStatus
                    ? ` (${h.fromStatus ?? "new"} → ${h.toStatus ?? "—"})`
                    : ""}
                  {h.actor ? ` by ${h.actor}` : ""}
                  {h.note ? ` — ${h.note}` : ""}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Panel>
  );
}
