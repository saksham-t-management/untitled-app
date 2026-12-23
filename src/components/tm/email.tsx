import { useQuery } from "@tanstack/react-query";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Inbox,
  Mail,
  Paperclip,
  Search,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { Pill } from "@/components/tm/shell";
import { api, chipCls, inputCls } from "@/components/tm/stage4";
import { cn } from "@/lib/utils";

type MailboxState = {
  id: number;
  kind: "personal" | "organization";
  name: string;
  address: string | null;
  status: string;
  importState: string;
  initialComplete: boolean;
  pagesImported: number;
  messagesStored: number;
  lastOkAt: string | null;
  lastAttemptAt: string | null;
  problem: string | null;
};
type EmailState = {
  configured: boolean;
  mailboxes: MailboxState[];
  total: number;
};
type Row = {
  id: number;
  mailboxId: number;
  fromName: string | null;
  fromAddress: string | null;
  subject: string | null;
  receivedAt: string | null;
  hasAttachments: boolean;
  preview: string | null;
};
type Person = { name: string | null; address: string | null };
type Detail = {
  id: number;
  mailbox: { id: number; name: string; kind: string };
  subject: string | null;
  from: Person;
  to: Person[];
  cc: Person[];
  categories: string[];
  receivedAt: string | null;
  hasAttachments: boolean;
  webLink: string | null;
  newest: string;
  quoted: string;
};

/** What the Stage 5D assistant will receive when asked about an open email. */
export type AssistantRequest = {
  emailId: number;
  subject: string | null;
  question: string;
};

const POLL_MS = 20000;
const who = (p: Person) =>
  p.name && p.address
    ? `${p.name} <${p.address}>`
    : (p.name ?? p.address ?? "—");
const localTime = (v: string | null) =>
  v
    ? new Date(v).toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "—";

function useDebounced<T>(v: T, ms: number) {
  const [d, setD] = useState(v);
  useEffect(() => {
    const t = setTimeout(() => setD(v), ms);
    return () => clearTimeout(t);
  }, [v, ms]);
  return d;
}

/** Poll only while the page is visible. */
function usePageVisible() {
  const [vis, setVis] = useState(true);
  useEffect(() => {
    const f = () => setVis(document.visibilityState === "visible");
    f();
    document.addEventListener("visibilitychange", f);
    return () => document.removeEventListener("visibilitychange", f);
  }, []);
  return vis;
}

function StatusLine({
  state,
  selected,
}: {
  state: EmailState;
  selected: MailboxState[];
}) {
  const importing = selected.filter((m) => !m.initialComplete);
  const failed = selected.filter((m) => m.problem && m.initialComplete);
  const okTimes = selected
    .map((m) => m.lastOkAt)
    .filter((t): t is string => !!t);
  const oldest =
    okTimes.length === selected.length && okTimes.length
      ? okTimes.sort()[0]
      : null;
  return (
    <div className="flex flex-col gap-1 border-b border-[var(--tm-border)] px-3 py-2 text-xs text-[var(--tm-muted)]">
      <span>
        {oldest
          ? `Checked with Microsoft at ${localTime(oldest)} or later`
          : selected.length
            ? "Some mailboxes have not completed a check yet"
            : "No mailbox selected"}
        {` · ${state.total} stored`}
      </span>
      {importing.map((m) => (
        <span key={m.id} className="text-amber-700 dark:text-amber-300">
          {m.name}: first import in progress ({m.messagesStored} messages,{" "}
          {m.pagesImported} pages)
          {m.problem ? ` — ${m.problem}` : ""}
        </span>
      ))}
      {failed.length > 0 && (
        <span className="text-red-600">
          Last check failed: {failed.map((m) => m.name).join(", ")}
        </span>
      )}
    </div>
  );
}

function InboxList({
  state,
  mailbox,
  setMailbox,
  selectedId,
  onSelect,
  visible,
}: {
  state: EmailState;
  mailbox: string;
  setMailbox: (v: string) => void;
  selectedId: number | null;
  onSelect: (id: number) => void;
  visible: boolean;
}) {
  const [q, setQ] = useState("");
  const dq = useDebounced(q.trim(), 250);
  const list = useQuery({
    queryKey: ["email-list", mailbox, dq],
    queryFn: () =>
      api<{ rows: Row[]; total: number }>(
        `/api/email/emails?mailbox=${encodeURIComponent(mailbox)}&q=${encodeURIComponent(dq)}`,
      ),
    refetchInterval: visible ? POLL_MS : false,
    placeholderData: (prev) => prev,
  });
  const selected =
    mailbox === "all"
      ? state.mailboxes
      : state.mailboxes.filter((m) => String(m.id) === mailbox);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-col gap-2 border-b border-[var(--tm-border)] p-3">
        <select
          aria-label="Mailbox"
          className={inputCls}
          value={mailbox}
          onChange={(e) => setMailbox(e.target.value)}
        >
          <option value="all">All mailboxes ({state.mailboxes.length})</option>
          {state.mailboxes.map((m) => (
            <option key={m.id} value={String(m.id)}>
              {m.name}
              {m.kind === "personal" ? " (only you)" : ""}
            </option>
          ))}
        </select>
        <div className="flex items-center gap-2">
          <Search className="size-3.5 text-[var(--tm-muted)]" />
          <input
            className={`${inputCls} w-full`}
            placeholder="Search sender, subject and body"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search email"
          />
        </div>
      </div>
      <StatusLine state={state} selected={selected} />
      <div className="min-h-0 flex-1 overflow-auto">
        {list.isLoading ? (
          <div className="flex flex-col gap-2 p-3">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : list.error ? (
          <p className="p-3 text-[13px] text-red-600">
            Could not load stored email: {(list.error as Error).message}
          </p>
        ) : !list.data?.rows.length ? (
          <div className="flex flex-col items-center gap-1 p-6 text-center text-[13px] text-[var(--tm-muted)]">
            <Inbox className="size-5" />
            {dq
              ? "No stored email matches every search word."
              : "No stored email yet."}
          </div>
        ) : (
          <>
            <p className="px-3 py-1 text-xs text-[var(--tm-muted)]">
              {list.data.total > list.data.rows.length
                ? `Newest ${list.data.rows.length} of ${list.data.total}`
                : `${list.data.total} message${list.data.total === 1 ? "" : "s"}`}
            </p>
            <ul>
              {list.data.rows.map((r) => (
                <li key={r.id}>
                  <button
                    type="button"
                    onClick={() => onSelect(r.id)}
                    className={cn(
                      "flex w-full flex-col gap-0.5 border-t border-[var(--tm-border)] px-3 py-2 text-left transition-colors hover:bg-[var(--tm-border)]/40",
                      selectedId === r.id && "bg-[var(--tm-border)]/60",
                    )}
                  >
                    <span className="flex items-center gap-2 text-[13px]">
                      <span className="truncate font-medium">
                        {r.fromName ?? r.fromAddress ?? "Unknown sender"}
                      </span>
                      {r.hasAttachments && (
                        <Paperclip
                          className="size-3 shrink-0 text-[var(--tm-muted)]"
                          aria-label="Has attachments"
                        />
                      )}
                      <span className="ml-auto shrink-0 text-xs text-[var(--tm-muted)]">
                        {localTime(r.receivedAt)}
                      </span>
                    </span>
                    <span className="truncate text-[13px]">
                      {r.subject || "(no subject)"}
                    </span>
                    <span className="truncate text-xs text-[var(--tm-muted)]">
                      {r.preview}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

const SUGGESTED = [
  "Summarize this email",
  "What is being asked of us?",
  "Which patient or office is this about?",
];

function Reader({
  id,
  onAsk,
}: {
  id: number | null;
  onAsk: (r: AssistantRequest) => void;
}) {
  const [showQuoted, setShowQuoted] = useState(false);
  const q = useQuery({
    queryKey: ["email-detail", id],
    queryFn: () => api<Detail>(`/api/email/emails/${id}`),
    enabled: id !== null,
    retry: false,
  });

  if (id === null)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 p-6 text-[13px] text-[var(--tm-muted)]">
        <Mail className="size-5" />
        Select an email to read it.
      </div>
    );
  if (q.isLoading) return <Skeleton className="m-3 h-64" />;
  if (q.error || !q.data)
    return (
      <p className="p-4 text-[13px] text-[var(--tm-muted)]">
        This email is not available.
      </p>
    );
  const m = q.data;
  return (
    <article className="flex h-full min-h-0 flex-col">
      <header className="flex flex-col gap-1 border-b border-[var(--tm-border)] p-4 text-[13px]">
        <h2 className="text-[15px] font-semibold">
          {m.subject || "(no subject)"}
        </h2>
        <span>
          <span className="text-[var(--tm-muted)]">From </span>
          {who(m.from)}
        </span>
        {m.to.length > 0 && (
          <span>
            <span className="text-[var(--tm-muted)]">To </span>
            {m.to.map(who).join(", ")}
          </span>
        )}
        {m.cc.length > 0 && (
          <span>
            <span className="text-[var(--tm-muted)]">Cc </span>
            {m.cc.map(who).join(", ")}
          </span>
        )}
        <span className="flex flex-wrap items-center gap-2 text-xs text-[var(--tm-muted)]">
          {localTime(m.receivedAt)} · {m.mailbox.name}
          {m.mailbox.kind === "personal" && <Pill tone="muted">Only you</Pill>}
          {m.hasAttachments && (
            <span className="inline-flex items-center gap-1">
              <Paperclip className="size-3" /> Has attachments (not shown)
            </span>
          )}
          {m.webLink && (
            <a
              href={m.webLink}
              target="_blank"
              rel="noopener noreferrer"
              referrerPolicy="no-referrer"
              className="inline-flex items-center gap-1 underline"
            >
              Open in Outlook <ExternalLink className="size-3" />
            </a>
          )}
        </span>
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <p className="whitespace-pre-wrap break-words text-[14px] leading-relaxed">
          {m.newest || "(No new text in this message.)"}
        </p>
        {m.quoted && (
          <div className="mt-4">
            <button
              type="button"
              className={chipCls}
              onClick={() => setShowQuoted((v) => !v)}
            >
              {showQuoted ? (
                <ChevronDown className="size-3.5" />
              ) : (
                <ChevronRight className="size-3.5" />
              )}
              {showQuoted ? "Hide" : "Show"} earlier messages
            </button>
            {showQuoted && (
              <p className="mt-2 whitespace-pre-wrap break-words border-l-2 border-[var(--tm-border)] pl-3 text-[13px] text-[var(--tm-muted)]">
                {m.quoted}
              </p>
            )}
          </div>
        )}
      </div>
      <footer className="flex flex-wrap gap-2 border-t border-[var(--tm-border)] p-3">
        {SUGGESTED.map((s) => (
          <button
            key={s}
            type="button"
            className={chipCls}
            onClick={() =>
              onAsk({ emailId: m.id, subject: m.subject, question: s })
            }
          >
            <Bot className="size-3.5" /> {s}
          </button>
        ))}
      </footer>
    </article>
  );
}

function AgentPanel({ request }: { request: AssistantRequest | null }) {
  return (
    <div className="flex h-full flex-col gap-2 p-4 text-[13px]">
      <h2 className="flex items-center gap-2 text-[15px] font-semibold">
        <Bot className="size-4" /> Assistant
      </h2>
      {request ? (
        <div className="rounded-md border border-[var(--tm-border)] p-3">
          <p className="text-xs text-[var(--tm-muted)]">Ready to ask about</p>
          <p className="font-medium">{request.subject || "(no subject)"}</p>
          <p className="mt-1">“{request.question}”</p>
        </div>
      ) : (
        <p className="text-[var(--tm-muted)]">
          Open an email and choose a suggested question to bring it here.
        </p>
      )}
      <p className="text-xs text-[var(--tm-muted)]">
        The email assistant arrives in the next stage. It will only see
        mailboxes you are allowed to see.
      </p>
    </div>
  );
}

type View = "inbox" | "email" | "agent";

export function EmailWorkspace() {
  const visible = usePageVisible();
  const state = useQuery({
    queryKey: ["email-state"],
    queryFn: () => api<EmailState>("/api/email/state"),
    refetchInterval: visible ? POLL_MS : false,
  });
  const [mailbox, setMailbox] = useState("all");
  const [selected, setSelected] = useState<number | null>(null);
  const [view, setView] = useState<View>("inbox");
  const [ask, setAsk] = useState<AssistantRequest | null>(null);

  if (state.isLoading) return <Skeleton className="h-[70vh] w-full" />;
  if (state.error || !state.data)
    return (
      <p className="text-[13px] text-red-600">
        Email is unavailable: {(state.error as Error)?.message}
      </p>
    );
  const s = state.data;
  if (!s.mailboxes.length)
    return (
      <div className="flex flex-col items-center gap-2 rounded-xl border border-[var(--tm-border)] bg-[var(--tm-card)] p-8 text-center text-[13px]">
        <Mail className="size-6 text-[var(--tm-muted)]" />
        <p className="font-medium">No mailboxes to show</p>
        <p className="text-[var(--tm-muted)]">
          {s.configured
            ? "Connect your mailbox, or ask an email administrator to add shared mailboxes, in Settings → Microsoft 365."
            : "Microsoft 365 is not configured for this app."}
        </p>
      </div>
    );

  const pane = (v: View) =>
    cn("min-h-0 flex-col xl:flex", view === v ? "flex" : "hidden");
  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-1.5 xl:hidden" role="tablist">
        {(["inbox", "email", "agent"] as View[]).map((v) => (
          <button
            key={v}
            type="button"
            role="tab"
            aria-selected={view === v}
            className={cn(chipCls, view === v && "border-[var(--tm-brand)]")}
            onClick={() => setView(v)}
          >
            {v === "inbox" ? "Inbox" : v === "email" ? "Email" : "Agent"}
          </button>
        ))}
      </div>
      <div className="grid h-[calc(100vh-190px)] min-h-[480px] grid-cols-1 overflow-hidden rounded-xl border border-[var(--tm-border)] bg-[var(--tm-card)] xl:grid-cols-[minmax(280px,1fr)_minmax(0,1.6fr)_minmax(240px,0.8fr)]">
        <section
          className={cn(
            pane("inbox"),
            "xl:border-r xl:border-[var(--tm-border)]",
          )}
        >
          <InboxList
            state={s}
            mailbox={mailbox}
            setMailbox={setMailbox}
            selectedId={selected}
            visible={visible}
            onSelect={(id) => {
              setSelected(id);
              setView("email");
            }}
          />
        </section>
        <section className={pane("email")}>
          <Reader
            key={selected ?? "none"}
            id={selected}
            onAsk={(r) => {
              setAsk(r);
              setView("agent");
            }}
          />
        </section>
        <section
          className={cn(
            pane("agent"),
            "xl:border-l xl:border-[var(--tm-border)]",
          )}
        >
          <AgentPanel request={ask} />
        </section>
      </div>
      <p className="text-xs text-[var(--tm-muted)]">
        Stored copies, refreshed in the background every few minutes. Refreshing
        this page never contacts Microsoft.
      </p>
    </div>
  );
}
