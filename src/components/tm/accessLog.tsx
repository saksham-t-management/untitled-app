import { useQuery } from "@tanstack/react-query";
import { Download, History, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { fmtTime, Panel, Pill } from "@/components/tm/shell";
import { api, chipCls, inputCls } from "@/components/tm/stage4";

type Entry = {
  id: number;
  at: string;
  actorId: string;
  actorEmail: string | null;
  action: string;
  messageId: number | null;
  mailboxId: number | null;
  mailboxAddress: string | null;
  query: string | null;
  resultCount: number | null;
  resultIds: number[];
  patientRef: string | null;
  chatSessionId: number | null;
  correlationId: string | null;
  ip: string | null;
};
type Page = {
  rows: Entry[];
  nextBefore: number | null;
  people: Array<{ id: string; email: string | null; entries: number }> | null;
};

const ACTION_LABEL: Record<string, string> = {
  open: "Opened email",
  search: "Searched inbox",
  ask: "Asked assistant",
  agent_open: "Assistant opened email",
  agent_search: "Assistant searched email",
  agent_stats: "Assistant counted email",
  agent_patient_search: "Assistant searched patients",
  agent_patient_record: "Assistant read patient record",
};

const PAGE = 50;

/** Settings → Email access log. Rendered only for email administrators; the API enforces it again. */
export function AccessLogPanel() {
  const [open, setOpen] = useState(false);
  const [user, setUser] = useState("");
  const [older, setOlder] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const qs = (p: Record<string, string | number | null>) =>
    new URLSearchParams(
      Object.entries(p).filter(([, v]) => v !== null && v !== "") as Array<
        [string, string]
      >,
    ).toString();
  const first = useQuery({
    queryKey: ["email-access-log", user],
    queryFn: () =>
      api<Page>(`/api/email/access-log?${qs({ user, limit: PAGE })}`),
    enabled: open,
  });
  const peopleQ = useQuery({
    queryKey: ["email-access-log-people"],
    queryFn: () => api<Page>("/api/email/access-log?limit=1"),
    enabled: open,
  });
  const people = peopleQ.data?.people ?? null;

  const rows = [...(first.data?.rows ?? []), ...older];
  const next = older.length ? cursor : (first.data?.nextBefore ?? null);

  const loadOlder = async () => {
    if (!next) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const p = await api<Page>(
        `/api/email/access-log?${qs({ user, before: next, limit: PAGE })}`,
      );
      setOlder((o) => [...o, ...p.rows]);
      setCursor(p.nextBefore);
    } catch (e) {
      setMoreError((e as Error).message);
    } finally {
      setLoadingMore(false);
    }
  };

  const changeUser = (v: string) => {
    setUser(v);
    setOlder([]);
    setCursor(null);
  };

  return (
    <Panel title="Email access log" className="mb-3">
      <p className="mb-2 max-w-[75ch] text-xs text-[var(--tm-muted)]">
        Who opened or searched email, what they asked the assistant, and what
        the assistant read on their behalf. Search text, questions and IP
        addresses are sensitive; only email administrators can see this log.
        Connection changes are listed separately under Microsoft 365.
      </p>
      {!open ? (
        <button type="button" className={chipCls} onClick={() => setOpen(true)}>
          <History className="size-3.5" /> Load access log
        </button>
      ) : (
        <>
          <div className="mb-2 flex flex-wrap items-center gap-2 text-[13px]">
            <label className="flex items-center gap-1">
              Person
              <select
                className={inputCls}
                value={user}
                onChange={(e) => changeUser(e.target.value)}
              >
                <option value="">Everyone</option>
                {(people ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.email ?? p.id} ({p.entries})
                  </option>
                ))}
              </select>
            </label>
            <a
              className={chipCls}
              href={`/api/email/access-log?${qs({ user, format: "csv" })}`}
              download
            >
              <Download className="size-3.5" /> Download CSV
              {user ? " (this person)" : " (everyone)"}
            </a>
            <span className="text-xs text-[var(--tm-muted)]">
              The download contains every matching entry, not only the rows
              shown.
            </span>
          </div>
          {first.isLoading && <Skeleton className="h-40 w-full" />}
          {first.error && (
            <p className="text-[13px] text-red-600">
              The access log is unavailable: {(first.error as Error).message}
            </p>
          )}
          {first.data && rows.length === 0 && (
            <p className="text-xs text-[var(--tm-muted)]">
              No access has been recorded
              {user ? " for this person" : ""} yet. Entries appear when someone
              opens or searches email, or uses the assistant.
            </p>
          )}
          {rows.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead className="text-left text-xs text-[var(--tm-muted)]">
                  <tr>
                    <th className="py-1 pr-3">Date/time</th>
                    <th className="py-1 pr-3">Person</th>
                    <th className="py-1 pr-3">Action</th>
                    <th className="py-1 pr-3">Mailbox / email</th>
                    <th className="py-1 pr-3">Query · results</th>
                    <th className="py-1 pr-3">Chat</th>
                    <th className="py-1">IP</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr
                      key={r.id}
                      className="border-t border-[var(--tm-border)] align-top"
                    >
                      <td className="whitespace-nowrap py-1 pr-3">
                        {fmtTime(r.at)}
                      </td>
                      <td className="py-1 pr-3">{r.actorEmail ?? r.actorId}</td>
                      <td className="py-1 pr-3">
                        <Pill
                          tone={r.action.startsWith("agent_") ? "muted" : "ok"}
                        >
                          {ACTION_LABEL[r.action] ?? r.action}
                        </Pill>
                      </td>
                      <td className="py-1 pr-3 text-xs">
                        {r.mailboxAddress ??
                          (r.mailboxId ? `Mailbox ${r.mailboxId}` : "")}
                        {r.messageId ? ` · email #${r.messageId}` : ""}
                        {r.patientRef ? `patient ${r.patientRef}` : ""}
                        {!r.mailboxId &&
                        !r.messageId &&
                        !r.patientRef &&
                        r.action === "search"
                          ? "All my mailboxes"
                          : ""}
                      </td>
                      <td className="max-w-[40ch] py-1 pr-3 text-xs">
                        {r.query && (
                          <span className="break-words">“{r.query}”</span>
                        )}
                        {r.resultCount !== null && (
                          <span className="text-[var(--tm-muted)]">
                            {r.query ? " · " : ""}
                            {r.resultCount} result
                            {r.resultCount === 1 ? "" : "s"}
                          </span>
                        )}
                        {r.resultIds.length > 0 && (
                          <span className="block text-[var(--tm-muted)]">
                            emails {r.resultIds.map((i) => `#${i}`).join(" ")}
                          </span>
                        )}
                      </td>
                      <td className="py-1 pr-3 font-mono text-xs">
                        {r.chatSessionId ? `chat ${r.chatSessionId}` : ""}
                        {r.correlationId && (
                          <span className="block text-[var(--tm-muted)]">
                            {r.correlationId.slice(0, 13)}
                          </span>
                        )}
                      </td>
                      <td className="py-1 font-mono text-xs">
                        {r.ip ?? "unknown"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="mt-2 flex items-center gap-2">
            {next && (
              <button
                type="button"
                className={chipCls}
                disabled={loadingMore}
                onClick={() => void loadOlder()}
              >
                {loadingMore ? "Loading…" : "Show older"}
              </button>
            )}
            {first.data && !next && rows.length > 0 && (
              <span className="flex items-center gap-1 text-xs text-[var(--tm-muted)]">
                <ShieldCheck className="size-3.5" /> End of log
              </span>
            )}
            {moreError && (
              <span className="text-xs text-red-600">{moreError}</span>
            )}
          </div>
        </>
      )}
    </Panel>
  );
}
