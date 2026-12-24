/**
 * Email assistant chat turns: owner-bound sessions, one turn at a time,
 * at most 10 model steps (the last must answer without tools), bounded
 * malformed-input retries, visibility rechecks, atomic persistence of
 * completed turns only, cancellation and usage/context accounting.
 */
import { sql } from "drizzle-orm";
import type { MsDeps } from "@/server/ms/identity";
import { randomUUID } from "node:crypto";
import {
  AccessLogUnavailable,
  type ChatAudit,
  recordAccess,
} from "@/server/ms/accessLog";
import { visibleMailboxSql, type Who } from "@/server/ms/service";
import {
  type ChatModel,
  type ModelAvailability,
  type ModelMessage,
  ModelError,
  type ToolResultBlock,
} from "@/server/assistant/model";
import { ASSISTANT_POLICY } from "@/server/assistant/policy";
import {
  localTime,
  runTool,
  TOOL_DEFS,
  ToolError,
  ToolInputError,
  type ToolOffice,
} from "@/server/assistant/tools";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export const MAX_STEPS = 10;
export const MAX_MALFORMED = 2;
export const LONG_CHAT_TOKENS = 180000; // notice as context nears 200,000
export const MAX_MESSAGE = 8000;
const LOCK_MINUTES = 10;

export type ChatEvent =
  | { type: "session"; sessionId: number }
  | { type: "status"; text: string }
  | { type: "text"; text: string }
  | { type: "notice"; text: string }
  | {
      type: "done";
      sessionId: number;
      usage: { input: number; output: number; context: number };
    }
  | { type: "error"; message: string };

export type ChatDeps = {
  ms: MsDeps;
  tz: string;
  offices: ToolOffice[];
  model: () => Promise<ModelAvailability>;
  now?: () => Date;
  /** Update 4: live application-access recheck (true = still active). */
  checkAccess?: () => Promise<boolean>;
};

export const ACCESS_REVOKED_MESSAGE =
  "Your access to T Management has been disabled; the reply was stopped.";

/** A persisted completed turn: plain texts plus the email IDs whose content it relied on. */
export type StoredTurn = {
  at: string;
  user: string;
  assistant: string;
  emailIds: number[];
  openEmailId: number | null;
};

const STATUS: Record<string, string> = {
  search_emails: "Searching stored email…",
  get_email: "Opening an email…",
  email_stats: "Counting email…",
  find_patients: "Looking up patients…",
  patient_record: "Reading the stored patient record…",
};

class Cancelled extends Error {
  name = "Cancelled";
}

class AccessRevoked extends Error {
  name = "AccessRevoked";
}

/** Email IDs (from a list) that the viewer can still see. */
async function visibleIds(
  d: MsDeps,
  who: Who,
  ids: number[],
): Promise<Set<number>> {
  const u = [...new Set(ids)].filter((n) => Number.isSafeInteger(n) && n > 0);
  if (!u.length || !who.id) return new Set();
  const list = sql.join(
    u.map((n) => sql`${n}`),
    sql`, `,
  );
  return new Set(
    rowsOf<{ id: number }>(
      await d.db.execute(sql`SELECT x.id FROM ms_messages x JOIN ms_mailboxes m ON m.id = x.mailbox_id
        WHERE x.id IN (${list}) AND ${visibleMailboxSql(who)}`),
    ).map((r) => Number(r.id)),
  );
}

/** Turns usable as context: any turn relying on an email the viewer can no longer see is withheld. */
export async function usableTurns(d: MsDeps, who: Who, turns: StoredTurn[]) {
  const vis = await visibleIds(
    d,
    who,
    turns.flatMap((t) => [
      ...t.emailIds,
      ...(t.openEmailId ? [t.openEmailId] : []),
    ]),
  );
  return turns.map((t) => {
    const needed = [...t.emailIds, ...(t.openEmailId ? [t.openEmailId] : [])];
    return needed.every((id) => vis.has(id))
      ? { ...t, withheld: false }
      : {
          ...t,
          user: "(earlier message withheld)",
          assistant:
            "(Earlier answer withheld: it relied on an email you can no longer access.)",
          emailIds: [],
          openEmailId: null,
          withheld: true,
        };
  });
}

export async function listSessions(d: MsDeps, who: Who) {
  if (!who.id) return [];
  return rowsOf<{
    id: number;
    title: string | null;
    turns: number;
    updated_at: string;
  }>(
    await d.db.execute(sql`SELECT id, title, turns, updated_at FROM ms_chat_sessions WHERE owner = ${who.id} AND turns > 0
      ORDER BY updated_at DESC LIMIT 30`),
  ).map((r) => ({
    id: Number(r.id),
    title: r.title,
    turns: Number(r.turns),
    updatedAt: new Date(r.updated_at).toISOString(),
  }));
}

/** Resume: only the owner's session; turns relying on inaccessible email are withheld. */
export async function loadSession(d: MsDeps, who: Who, id: number) {
  if (!who.id || !Number.isSafeInteger(id)) return null;
  const r = rowsOf<{
    id: number;
    title: string | null;
    messages: StoredTurn[];
    context_tokens: number;
  }>(
    await d.db.execute(
      sql`SELECT id, title, messages, context_tokens FROM ms_chat_sessions WHERE id = ${id} AND owner = ${who.id}`,
    ),
  )[0];
  if (!r) return null;
  const turns = await usableTurns(d, who, r.messages ?? []);
  return {
    id: Number(r.id),
    title: r.title,
    contextTokens: Number(r.context_tokens),
    turns: turns.map((t) => ({
      at: t.at,
      user: t.user,
      assistant: t.assistant,
      withheld: t.withheld,
    })),
  };
}

const genericError =
  "The assistant could not complete this answer. Please try again.";

/**
 * One chat turn. Events are emitted as they happen; the turn is persisted
 * in a single UPDATE only if it completes. Failed or cancelled turns leave
 * the conversation unchanged.
 */
export async function runChatTurn(
  deps: ChatDeps,
  who: Who,
  req: { message: unknown; sessionId?: unknown; emailId?: unknown },
  emit: (e: ChatEvent) => void,
  signal: AbortSignal,
): Promise<{ ok: boolean }> {
  const d = deps.ms;
  const now = (deps.now ?? (() => new Date()))();
  if (!who.id) {
    emit({ type: "error", message: "Sign in to use the assistant." });
    return { ok: false };
  }
  // Fails closed: an error while checking counts as revoked.
  const ensureActive = async () => {
    if (!deps.checkAccess) return;
    const ok = await deps.checkAccess().catch(() => false);
    if (!ok) throw new AccessRevoked();
  };
  try {
    await ensureActive();
  } catch {
    emit({ type: "error", message: ACCESS_REVOKED_MESSAGE });
    return { ok: false };
  }
  const message = typeof req.message === "string" ? req.message.trim() : "";
  if (!message || message.length > MAX_MESSAGE) {
    emit({
      type: "error",
      message: `Write a message of 1–${MAX_MESSAGE} characters.`,
    });
    return { ok: false };
  }
  const sid =
    req.sessionId === undefined || req.sessionId === null
      ? null
      : Number(req.sessionId);
  const eid =
    req.emailId === undefined || req.emailId === null
      ? null
      : Number(req.emailId);
  if (
    (sid !== null && !Number.isSafeInteger(sid)) ||
    (eid !== null && !Number.isSafeInteger(eid))
  ) {
    emit({ type: "error", message: "Invalid chat or email reference." });
    return { ok: false };
  }
  const avail = await deps.model();
  if (!avail.ok) {
    emit({ type: "error", message: avail.reason });
    return { ok: false };
  }
  const model: ChatModel = avail.model;

  // Session: owner-bound, one turn at a time (short lease).
  const lockUntil = new Date(Date.now() + LOCK_MINUTES * 60000).toISOString();
  let sessionId: number;
  let stored: StoredTurn[] = [];
  if (sid !== null) {
    const got = rowsOf<{ id: number; messages: StoredTurn[] }>(
      await d.db.execute(sql`UPDATE ms_chat_sessions SET busy_until = ${lockUntil}
        WHERE id = ${sid} AND owner = ${who.id} AND (busy_until IS NULL OR busy_until < now()) RETURNING id, messages`),
    )[0];
    if (!got) {
      const exists = rowsOf(
        await d.db.execute(
          sql`SELECT 1 FROM ms_chat_sessions WHERE id = ${sid} AND owner = ${who.id}`,
        ),
      ).length;
      emit({
        type: "error",
        message: exists
          ? "A reply is already in progress in this chat."
          : "Chat not found.",
      });
      return { ok: false };
    }
    sessionId = Number(got.id);
    stored = got.messages ?? [];
  } else {
    sessionId = Number(
      rowsOf<{ id: number }>(
        await d.db.execute(
          sql`INSERT INTO ms_chat_sessions (owner, busy_until) VALUES (${who.id}, ${lockUntil}) RETURNING id`,
        ),
      )[0].id,
    );
  }
  emit({ type: "session", sessionId });
  const release = () =>
    d.db.execute(
      sql`UPDATE ms_chat_sessions SET busy_until = NULL WHERE id = ${sessionId} AND owner = ${who.id}`,
    );

  // Server-owned correlation for this turn's access-log entries.
  const chatAudit: ChatAudit = {
    sessionId,
    correlationId: `turn-${randomUUID()}`,
  };
  try {
    // Persisted context is rechecked against current visibility before reuse.
    const history = await usableTurns(d, who, stored);
    if (history.some((t) => t.withheld))
      emit({
        type: "notice",
        text: "Some earlier messages are withheld because they relied on email you can no longer access.",
      });

    // Open email: identity only, and only if the viewer may see it now.
    let openLine = "No email is open.";
    let openEmailId: number | null = null;
    let openMailbox: { id: number; address: string | null } | null = null;
    if (eid !== null) {
      const r = rowsOf<{
        id: number;
        subject: string | null;
        from_address: string | null;
        received_at: string | null;
        mailbox_id: number;
        mailbox_address: string | null;
      }>(
        await d.db.execute(sql`SELECT x.id, x.subject, x.from_address, x.received_at, m.id AS mailbox_id, m.address AS mailbox_address
          FROM ms_messages x JOIN ms_mailboxes m ON m.id = x.mailbox_id
          WHERE x.id = ${eid} AND ${visibleMailboxSql(who)}`),
      )[0];
      if (r) {
        openEmailId = Number(r.id);
        openMailbox = {
          id: Number(r.mailbox_id),
          address: r.mailbox_address,
        };
        openLine = `The user has email #${r.id} open (subject: ${JSON.stringify((r.subject ?? "").slice(0, 200))}, from ${r.from_address ?? "unknown"}, received ${localTime(r.received_at ? new Date(r.received_at).toISOString() : null, deps.tz)}). Use get_email to read it.`;
      } else
        emit({
          type: "notice",
          text: "The open email is not available, so it was not attached.",
        });
    }
    // The accepted question (with its authorized open-email context) is
    // recorded before the model sees anything; if it cannot be, stop here.
    await recordAccess(d, who, {
      action: "ask",
      query: message,
      messageId: openEmailId,
      mailboxId: openMailbox?.id ?? null,
      mailboxAddress: openMailbox?.address ?? null,
      chat: chatAudit,
    });
    const context = `[Context] Practice-local time: ${localTime(now.toISOString(), deps.tz)} (${deps.tz}). ${openLine}\nOffices: ${deps.offices.map((o) => `${o.name} (${o.slug})`).join("; ") || "none configured"}.\n\n[User message]\n${message}`;

    const messages: ModelMessage[] = [];
    for (const t of history) {
      messages.push({ role: "user", content: t.user });
      messages.push({ role: "assistant", content: t.assistant });
    }
    messages.push({ role: "user", content: context });

    const revealed = new Set<number>();
    let answer = "";
    let malformed = 0;
    const usage = { input: 0, output: 0, context: 0 };
    for (let step = 1; step <= MAX_STEPS; step++) {
      if (signal.aborted) throw new Cancelled();
      await ensureActive();
      const noTools = step === MAX_STEPS || malformed > MAX_MALFORMED;
      if (noTools && step > 1)
        emit({ type: "status", text: "Writing the answer…" });
      const r = await model.step(
        {
          system: ASSISTANT_POLICY,
          messages,
          tools: TOOL_DEFS,
          noTools,
          maxTokens: 4096,
        },
        (t) => {
          answer += t;
          emit({ type: "text", text: t });
        },
        signal,
      );
      usage.input += r.usage.input;
      usage.output += r.usage.output;
      usage.context = r.usage.input + r.usage.output;
      const calls = r.content.filter((b) => b.type === "tool_use");
      if (!calls.length || noTools) break;
      messages.push({ role: "assistant", content: r.content });
      const results: ToolResultBlock[] = [];
      for (const c of calls) {
        if (signal.aborted) throw new Cancelled();
        if (c.type !== "tool_use") continue;
        // Recheck before every tool dispatch: no further reads once disabled.
        await ensureActive();
        emit({ type: "status", text: STATUS[c.name] ?? "Working…" });
        try {
          const out = await runTool(
            {
              d,
              who,
              tz: deps.tz,
              offices: deps.offices,
              now,
              audit: chatAudit,
            },
            c.name,
            c.input,
          );
          for (const id of emailIdsIn(c.name, out)) revealed.add(id);
          results.push({
            type: "tool_result",
            tool_use_id: c.id,
            content: JSON.stringify(out),
          });
        } catch (e) {
          if (e instanceof ToolInputError) {
            malformed++;
            results.push({
              type: "tool_result",
              tool_use_id: c.id,
              is_error: true,
              content:
                malformed > MAX_MALFORMED
                  ? `Invalid input: ${e.message} Too many invalid tool calls; answer now without tools.`
                  : `Invalid input: ${e.message}`,
            });
          } else if (e instanceof ToolError) {
            results.push({
              type: "tool_result",
              tool_use_id: c.id,
              is_error: true,
              content: e.message,
            });
          } else {
            console.error(
              `[assistant] tool ${c.name} failed: ${(e as Error).name}`,
            );
            results.push({
              type: "tool_result",
              tool_use_id: c.id,
              is_error: true,
              content: "The tool failed; say the information is unavailable.",
            });
          }
        }
      }
      messages.push({ role: "user", content: results });
      if (answer && !answer.endsWith("\n")) {
        answer += "\n\n";
        emit({ type: "text", text: "\n\n" });
      }
    }
    if (signal.aborted) throw new Cancelled();
    await ensureActive();
    if (!answer.trim()) throw new ModelError("empty answer");
    if (usage.context >= LONG_CHAT_TOKENS)
      emit({
        type: "notice",
        text: "This chat is getting long (near the 200,000-token context limit). Start a new chat for best results.",
      });

    const turn: StoredTurn = {
      at: now.toISOString(),
      user: message,
      assistant: answer.trim(),
      emailIds: [...revealed],
      openEmailId,
    };
    // Atomic: the whole completed exchange, usage and lock release in one statement.
    const saved = rowsOf(
      await d.db.execute(sql`UPDATE ms_chat_sessions SET messages = messages || ${JSON.stringify([turn])}::jsonb,
        turns = turns + 1, input_tokens = input_tokens + ${usage.input}, output_tokens = output_tokens + ${usage.output},
        context_tokens = ${usage.context}, title = COALESCE(title, ${message.slice(0, 80)}), updated_at = now(), busy_until = NULL
        WHERE id = ${sessionId} AND owner = ${who.id} RETURNING id`),
    );
    if (!saved.length) throw new Error("session vanished");
    emit({ type: "done", sessionId, usage });
    return { ok: true };
  } catch (e) {
    await release().catch(() => undefined);
    // Access entries already written stay recorded; no partial exchange is saved.
    if (e instanceof AccessRevoked) {
      emit({ type: "error", message: ACCESS_REVOKED_MESSAGE });
      return { ok: false };
    }
    if (e instanceof Cancelled || signal.aborted) return { ok: false };
    if (e instanceof AccessLogUnavailable) {
      emit({
        type: "error",
        message:
          "The assistant is unavailable right now because access could not be recorded.",
      });
      return { ok: false };
    }
    if (!(e instanceof ModelError))
      console.error(`[assistant] turn failed: ${(e as Error).name}`);
    emit({ type: "error", message: genericError });
    return { ok: false };
  }
}

/** Email IDs whose content (or preview) a tool result exposed. */
function emailIdsIn(tool: string, out: unknown): number[] {
  const o = out as { id?: number; emails?: Array<{ id: number }> };
  if (tool === "get_email" && typeof o.id === "number") return [o.id];
  if (tool === "search_emails" && Array.isArray(o.emails))
    return o.emails.map((e) => e.id);
  return [];
}
