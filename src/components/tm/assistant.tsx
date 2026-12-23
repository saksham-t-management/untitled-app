import { useQuery } from "@tanstack/react-query";
import { Bot, History, Plus, Send, Square, X } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { api, chipCls, inputCls } from "@/components/tm/stage4";
import { cn } from "@/lib/utils";

export type OpenEmail = { id: number; subject: string | null };
type Msg = {
  id: number;
  role: "user" | "assistant";
  text: string;
  notices: string[];
  error?: string;
  pending?: boolean;
};
type SessionInfo = {
  id: number;
  title: string | null;
  turns: number;
  updatedAt: string;
};

let seq = 0;

/** Answer text with #123 email references as buttons that open that (authorized) email. */
function Linked({
  text,
  onOpenEmail,
}: {
  text: string;
  onOpenEmail: (id: number) => void;
}) {
  const parts = text.split(/(#\d{1,12}\b)/g);
  return (
    <>
      {parts.map((p, i) =>
        /^#\d+$/.test(p) ? (
          <button
            // biome-ignore lint/suspicious/noArrayIndexKey: static split of one string
            key={i}
            type="button"
            className="font-medium text-[var(--tm-brand)] underline"
            onClick={() => onOpenEmail(Number(p.slice(1)))}
          >
            {p}
          </button>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: static split of one string
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  );
}

async function* sse(
  res: Response,
): AsyncGenerator<{ type: string } & Record<string, unknown>> {
  const reader = res.body?.getReader();
  if (!reader) return;
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i = buf.indexOf("\n\n");
    while (i >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = chunk
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => l.slice(6))
        .join("\n");
      if (data) {
        try {
          yield JSON.parse(data);
        } catch {
          // ignore malformed event
        }
      }
      i = buf.indexOf("\n\n");
    }
  }
}

export function AssistantPanel({
  openEmail,
  ask,
  onOpenEmail,
}: {
  openEmail: OpenEmail | null;
  /** A suggested question from the reader; sent once when it changes. */
  ask: { key: number; question: string } | null;
  onOpenEmail: (id: number) => void;
}) {
  const status = useQuery({
    queryKey: ["assistant-status"],
    queryFn: () =>
      api<{ available: boolean; reason?: string }>("/api/email/chat"),
    staleTime: 60000,
  });
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [attached, setAttached] = useState(true);
  const [showSessions, setShowSessions] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const sessions = useQuery({
    queryKey: ["assistant-sessions"],
    queryFn: () => api<{ sessions: SessionInfo[] }>("/api/email/chat/sessions"),
    enabled: showSessions,
  });

  // A newly opened email is attached by default.
  const openId = openEmail?.id ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reattach when the open email changes
  useEffect(() => setAttached(true), [openId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on new content
  useEffect(() => endRef.current?.scrollIntoView({ block: "end" }), [msgs]);

  const send = async (text: string) => {
    const message = text.trim();
    if (!message || busy) return;
    setInput("");
    setBusy(true);
    setStatusText("Thinking…");
    const userMsg: Msg = {
      id: ++seq,
      role: "user",
      text: message,
      notices: [],
    };
    const reply: Msg = {
      id: ++seq,
      role: "assistant",
      text: "",
      notices: [],
      pending: true,
    };
    setMsgs((m) => [...m, userMsg, reply]);
    const patch = (f: (m: Msg) => Msg) =>
      setMsgs((all) => all.map((m) => (m.id === reply.id ? f(m) : m)));
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await fetch("/api/email/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message,
          session_id: sessionId ?? undefined,
          email_id: attached && openEmail ? openEmail.id : undefined,
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error("The assistant is unavailable.");
      for await (const e of sse(res)) {
        if (e.type === "session") setSessionId(Number(e.sessionId));
        else if (e.type === "status") setStatusText(String(e.text));
        else if (e.type === "text")
          patch((m) => ({ ...m, text: m.text + String(e.text) }));
        else if (e.type === "notice")
          patch((m) => ({ ...m, notices: [...m.notices, String(e.text)] }));
        else if (e.type === "error")
          patch((m) => ({ ...m, error: String(e.message) }));
        else if (e.type === "done") patch((m) => ({ ...m, pending: false }));
      }
    } catch (e) {
      if (ctrl.signal.aborted)
        patch((m) => ({
          ...m,
          error: "Stopped. This exchange was not saved.",
        }));
      else patch((m) => ({ ...m, error: (e as Error).message }));
    } finally {
      patch((m) => ({ ...m, pending: false }));
      setBusy(false);
      setStatusText(null);
      abortRef.current = null;
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: send once per suggested question
  useEffect(() => {
    if (ask) void send(ask.question);
  }, [ask?.key]);

  const newChat = () => {
    abortRef.current?.abort();
    setSessionId(null);
    setMsgs([]);
  };
  const resume = async (id: number) => {
    const s = await api<{
      id: number;
      turns: Array<{ user: string; assistant: string; withheld: boolean }>;
    }>(`/api/email/chat/sessions/${id}`);
    setSessionId(s.id);
    setMsgs(
      s.turns.flatMap((t) => [
        { id: ++seq, role: "user" as const, text: t.user, notices: [] },
        {
          id: ++seq,
          role: "assistant" as const,
          text: t.assistant,
          notices: t.withheld
            ? ["Withheld: relied on email you can no longer access."]
            : [],
        },
      ]),
    );
    setShowSessions(false);
  };

  const unavailable = status.data && !status.data.available;
  return (
    <div className="flex h-full min-h-0 flex-col text-[13px]">
      <header className="flex items-center gap-2 border-b border-[var(--tm-border)] p-3">
        <Bot className="size-4" />
        <h2 className="text-[15px] font-semibold">Assistant</h2>
        <div className="ml-auto flex gap-1">
          <button
            type="button"
            className={chipCls}
            onClick={() => setShowSessions((v) => !v)}
            title="Resume a saved chat"
          >
            <History className="size-3.5" />
          </button>
          <button
            type="button"
            className={chipCls}
            onClick={newChat}
            title="New chat"
          >
            <Plus className="size-3.5" />
          </button>
        </div>
      </header>
      {showSessions && (
        <div className="max-h-48 overflow-auto border-b border-[var(--tm-border)] p-2">
          {sessions.isLoading && (
            <p className="text-xs text-[var(--tm-muted)]">Loading…</p>
          )}
          {sessions.data?.sessions.length === 0 && (
            <p className="text-xs text-[var(--tm-muted)]">No saved chats.</p>
          )}
          {sessions.data?.sessions.map((s) => (
            <button
              key={s.id}
              type="button"
              className="block w-full truncate rounded px-2 py-1 text-left text-xs transition-colors hover:bg-[var(--tm-border)]/50"
              onClick={() => void resume(s.id)}
            >
              {s.title ?? "Chat"} · {new Date(s.updatedAt).toLocaleString()}
            </button>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {unavailable && (
          <p className="rounded-md border border-[var(--tm-border)] p-2 text-xs text-[var(--tm-muted)]">
            {status.data?.reason}
          </p>
        )}
        {!unavailable && msgs.length === 0 && (
          <p className="text-[var(--tm-muted)]">
            Ask about your email or a patient. The assistant reads stored email
            you can see and stored Open Dental data; it cannot send email or
            change records.
          </p>
        )}
        <div className="flex flex-col gap-3">
          {msgs.map((m) => (
            <div
              key={m.id}
              className={cn(
                "whitespace-pre-wrap break-words rounded-md p-2 leading-relaxed",
                m.role === "user"
                  ? "self-end bg-[var(--tm-border)]/50"
                  : "border border-[var(--tm-border)]",
              )}
            >
              {m.role === "assistant" ? (
                <Linked text={m.text} onOpenEmail={onOpenEmail} />
              ) : (
                m.text
              )}
              {m.pending && !m.text && (
                <span className="text-[var(--tm-muted)]">
                  {statusText ?? "…"}
                </span>
              )}
              {m.notices.map((n) => (
                <p
                  key={n}
                  className="mt-1 text-xs text-amber-700 dark:text-amber-300"
                >
                  {n}
                </p>
              ))}
              {m.error && (
                <p className="mt-1 text-xs text-red-600">{m.error}</p>
              )}
            </div>
          ))}
        </div>
        <div ref={endRef} />
      </div>
      <footer className="flex flex-col gap-2 border-t border-[var(--tm-border)] p-3">
        {openEmail && attached && (
          <span className="inline-flex max-w-full items-center gap-1 self-start rounded-full border border-[var(--tm-border)] px-2 py-0.5 text-xs">
            <span className="truncate">
              Email #{openEmail.id}: {openEmail.subject || "(no subject)"}
            </span>
            <button
              type="button"
              aria-label="Remove email context"
              onClick={() => setAttached(false)}
            >
              <X className="size-3" />
            </button>
          </span>
        )}
        {busy && statusText && (
          <span className="text-xs text-[var(--tm-muted)]">{statusText}</span>
        )}
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void send(input);
          }}
        >
          <textarea
            className={cn(inputCls, "h-16 flex-1 resize-none py-1")}
            placeholder={
              unavailable ? "Assistant unavailable" : "Ask about your email…"
            }
            value={input}
            disabled={!!unavailable}
            maxLength={8000}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send(input);
              }
            }}
          />
          {busy ? (
            <button
              type="button"
              className={chipCls}
              onClick={() => abortRef.current?.abort()}
              title="Stop"
            >
              <Square className="size-3.5" />
            </button>
          ) : (
            <button
              type="submit"
              className={chipCls}
              disabled={!input.trim() || !!unavailable}
              title="Send"
            >
              <Send className="size-3.5" />
            </button>
          )}
        </form>
      </footer>
    </div>
  );
}
