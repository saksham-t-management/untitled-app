// @vitest-environment node
/**
 * Update 3: Email access log. Simulated model and synthetic mailbox/patient
 * data only; no network, no real recipients, no real patient data.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanIp, parseIpSettings, resolveClientIp } from "@/lib/clientIp";
import { parseMsSettings } from "@/lib/msSettings";
import {
  type ChatDeps,
  type ChatEvent,
  runChatTurn,
} from "@/server/assistant/chat";
import type { ChatModel, StepResult } from "@/server/assistant/model";
import { patientIndexUpkeep } from "@/server/assistant/patientIndex";
import { runTool, type ToolCtx, ToolError } from "@/server/assistant/tools";
import {
  ACCESS_ACTIONS,
  AccessLogUnavailable,
  accessLogCsvStream,
  clipText,
  csvCell,
  listAccessLog,
  recordSearch,
} from "@/server/ms/accessLog";
import { getEmail, listEmails } from "@/server/ms/email";
import type { MsDeps } from "@/server/ms/identity";
import type { Who } from "@/server/ms/service";
import { publishGeneration } from "@/server/stage4/__tests__/helpers";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";

const TZ = "America/New_York";
const A: Who = {
  id: "alice@practice.test",
  email: "alice@practice.test",
  ip: "203.0.113.5",
};
const C: Who = {
  id: "carol@practice.test",
  email: "carol@practice.test",
  ip: "198.51.100.7",
};

describe("access log helpers", () => {
  it("clips and normalizes text", () => {
    expect(clipText("  a\n\tb   c\u0000 ", 200)).toBe("a b c");
    expect(clipText("x".repeat(400), 300)).toHaveLength(300);
    expect(clipText("   ", 200)).toBeNull();
    expect(ACCESS_ACTIONS).toHaveLength(8);
  });

  it("CSV cells are quoted and protected against formulas", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvCell("a\nb")).toBe('"a\nb"');
    for (const bad of ["=1+1", "+SUM(A1)", "-2", "@cmd", "\tx", "\rx"])
      expect(csvCell(bad).replace(/^"/, "").startsWith("'")).toBe(true);
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe(
      `"'=HYPERLINK(""http://x"",""y"")"`,
    );
    expect(csvCell(null)).toBe("");
    expect(csvCell(42)).toBe("42");
  });

  it("client IP: forwarding headers are untrusted unless a proxy boundary is configured", () => {
    const h = new Headers({
      "x-forwarded-for": "6.6.6.6, 70.1.2.3",
      "x-real-ip": "7.7.7.7",
      "cf-connecting-ip": "8.8.8.8",
    });
    const def = parseIpSettings({});
    expect(def.settings).toEqual({ source: "peer", hops: 1 });
    // Default: direct peer only; spoofable headers ignored.
    expect(resolveClientIp(h, "10.1.2.3", def.settings)).toBe("10.1.2.3");
    expect(resolveClientIp(h, null, def.settings)).toBeNull();
    expect(resolveClientIp(h, "::ffff:10.1.2.3", def.settings)).toBe(
      "10.1.2.3",
    );
    // Trusted proxy that appends: the rightmost (proxy-observed) address, never the client-written left side.
    const one = parseIpSettings({ CLIENT_IP_SOURCE: "x-forwarded-for" });
    expect(resolveClientIp(h, "10.0.0.1", one.settings)).toBe("70.1.2.3");
    const two = parseIpSettings({
      CLIENT_IP_SOURCE: "x-forwarded-for",
      TRUSTED_PROXY_HOPS: "2",
    });
    expect(resolveClientIp(h, "10.0.0.1", two.settings)).toBe("6.6.6.6");
    const three = parseIpSettings({
      CLIENT_IP_SOURCE: "x-forwarded-for",
      TRUSTED_PROXY_HOPS: "3",
    });
    expect(resolveClientIp(h, "10.0.0.1", three.settings)).toBeNull();
    expect(
      resolveClientIp(
        new Headers({ "x-forwarded-for": "not-an-ip" }),
        null,
        one.settings,
      ),
    ).toBeNull();
    const real = parseIpSettings({ CLIENT_IP_SOURCE: "x-real-ip" });
    expect(resolveClientIp(h, null, real.settings)).toBe("7.7.7.7");
    // CF-Connecting-IP is never a source.
    expect(
      parseIpSettings({ CLIENT_IP_SOURCE: "cf-connecting-ip" }).errors,
    ).toHaveLength(1);
    expect(parseIpSettings({ TRUSTED_PROXY_HOPS: "9" }).errors).toHaveLength(1);
    expect(cleanIp("[2001:db8::1]:443")).toBe("2001:db8::1");
    expect(cleanIp("1.2.3.4:8080")).toBe("1.2.3.4");
    expect(cleanIp("999.1.1.1")).toBeNull();
    expect(cleanIp("<script>")).toBeNull();
  });

  it("one shared resolver feeds the access log, the audit log and the viewer guard", () => {
    const core = readFileSync("src/server/core.ts", "utf8");
    expect(core).toMatch(/requestClientIp/);
    expect(core).toMatch(/getRequestIP\(\)/); // peer only, no xForwardedFor
    expect(core).not.toMatch(/xForwardedFor/);
    const api = readFileSync("src/services/apiMs.ts", "utf8");
    expect(api).toMatch(/ip: await requestClientIp\(request\.headers\)/);
    expect(api).not.toMatch(/cf-connecting-ip|x-forwarded-for/i);
    const cfg = readFileSync("src/lib/config.ts", "utf8");
    expect(cfg).toMatch(/resolveClientIp/);
  });

  it("the access-log API is administrator-only, has no write/delete routes, and withholds reads on audit failure", () => {
    const api = readFileSync("src/services/apiMs.ts", "utf8");
    const h = api.slice(api.indexOf("export const handleAccessLog"));
    expect(h).toMatch(
      /await guard\(request\)[\s\S]*isEmailAdmin\(g\.deps\.settings, g\.who\.id\)\)\s*return json\(403/,
    );
    expect(h.indexOf("isEmailAdmin")).toBeLessThan(h.indexOf("listAccessLog("));
    const route = readFileSync("src/routes/api.email.access-log.ts", "utf8");
    expect(route).toMatch(/POST: methodNotAllowed/);
    expect(route).toMatch(/DELETE: methodNotAllowed/);
    expect(api).toMatch(/AccessLogUnavailable\)\s*return json\(503/);
    const log = readFileSync("src/server/ms/accessLog.ts", "utf8");
    expect(log).not.toMatch(/DELETE FROM ms_access_log/);
    // Only the search-coalescing statement updates (last-seen time and refinement).
    expect(log.match(/UPDATE ms_access_log/g)).toHaveLength(2);
    expect(log.indexOf("UPDATE ms_access_log")).toBeGreaterThan(
      log.indexOf("export async function recordSearch"),
    );
    // No cleanup job touches the access log.
    for (const f of ["src/server/ms/mail.ts", "src/server/ms/retire.ts"])
      expect(readFileSync(f, "utf8")).not.toMatch(/ms_access_log/);
  });
});

// ---------- simulated model ----------

type Step = () => Partial<StepResult> & { text?: string; throws?: boolean };
function scripted(steps: Step[], opts: { hangOn?: number } = {}): ChatModel {
  let i = 0;
  return {
    name: "sim",
    async step(_p, onText, signal) {
      const n = i++;
      if (opts.hangOn === n)
        await new Promise((_, rej) =>
          signal.addEventListener("abort", () => rej(new Error("aborted")), {
            once: true,
          }),
        );
      const r = steps[Math.min(n, steps.length - 1)]();
      if (r.throws) throw new Error("model failure");
      const content = [...(r.content ?? [])];
      if (r.text) {
        onText(r.text);
        content.unshift({ type: "text", text: r.text });
      }
      return {
        content,
        stopReason: content.some((b) => b.type === "tool_use")
          ? "tool_use"
          : "end_turn",
        usage: { input: 100, output: 10 },
      };
    },
  };
}
let tc = 0;
const call = (name: string, input: unknown) => () => ({
  content: [{ type: "tool_use" as const, id: `t${++tc}`, name, input }],
});

describe.skipIf(!hasDb)("Email access log (database)", () => {
  let tdb: Awaited<ReturnType<typeof createTestDb>>;
  let d: MsDeps;
  const clock = { t: new Date("2026-12-23T15:00:00Z") };
  const ids: Record<string, number> = {};
  const offices = [{ slug: "midtown", name: "Midtown" }];
  const ctx = (who: Who, sessionId = 999): ToolCtx => ({
    d,
    who,
    tz: TZ,
    offices,
    now: clock.t,
    audit: { sessionId, correlationId: "turn-test" },
  });
  const chatDeps = (model: ChatModel): ChatDeps => ({
    ms: d,
    tz: TZ,
    offices,
    now: () => clock.t,
    model: async () => ({ ok: true, model }),
  });
  const rows = (where = "TRUE", p: unknown[] = []) =>
    tdb.raw(
      `SELECT id::int AS id, at, actor_id, actor_email, action, message_id::int AS message_id, mailbox_id, mailbox_address,
         query, result_count, result_ids, patient_ref, chat_session_id, correlation_id, ip
       FROM ms_access_log WHERE ${where} ORDER BY id`,
      p,
    );
  const reset = () => tdb.raw(`DELETE FROM ms_access_log`);
  const events = () => {
    const ev: ChatEvent[] = [];
    return { ev, emit: (e: ChatEvent) => ev.push(e) };
  };
  const block = () =>
    tdb.raw(
      `ALTER TABLE ms_access_log ADD CONSTRAINT test_block CHECK (false) NOT VALID`,
    );
  const unblock = () =>
    tdb.raw(`ALTER TABLE ms_access_log DROP CONSTRAINT test_block`);

  beforeAll(async () => {
    tdb = await createTestDb();
    d = {
      db: tdb.db,
      settings: parseMsSettings({}).settings,
      fetch: async () => {
        throw new Error("no network in access-log tests");
      },
      now: () => clock.t,
    };
    await publishGeneration(tdb.db, "midtown", {
      patients: [
        {
          PatNum: 123,
          FName: "Maria",
          LName: "Lopez",
          Email: "maria@example.test",
          WirelessPhone: "(555) 123-4567",
          Birthdate: "1980-04-02",
          PatStatus: "Patient",
          City: "Atlanta",
          PriProv: 1,
        },
      ],
      providers: [{ ProvNum: 1, Abbr: "DRS" }],
    });
    await patientIndexUpkeep(tdb.db, ["midtown"]);
    const mb = async (owner: string, oid: string, address: string) =>
      Number(
        (
          await tdb.raw(
            `INSERT INTO ms_mailboxes (kind, tenant_id, object_id, owner, status, added_by, display_name, address)
             VALUES ('personal', 't', $1, $2, 'active', 'x', $3, $3) RETURNING id`,
            [oid, owner, address],
          )
        )[0].id,
      );
    ids.aMb = await mb(A.id as string, "oid-a", "alice@contoso.test");
    ids.aMb2 = await mb(A.id as string, "oid-a2", "frontdesk@contoso.test");
    ids.cMb = await mb(C.id as string, "oid-c", "carol@contoso.test");
    const msg = async (box: number, g: string, subject: string, body: string) =>
      Number(
        (
          await tdb.raw(
            `INSERT INTO ms_messages (mailbox_id, graph_id, subject, from_address, from_name, received_at, body_preview, body_text, body_newest, body_quoted)
             VALUES ($1,$2,$3,'lab@lab.test','Lab','2026-12-20T15:00:00Z',$4,$4,$4,'') RETURNING id`,
            [box, g, subject, body],
          )
        )[0].id,
      );
    ids.a1 = await msg(ids.aMb, "a1", "Crown result ready", "SECRETBODY crown");
    ids.a2 = await msg(ids.aMb, "a2", "Crown invoice", "SECRETBODY2 crown");
    ids.c1 = await msg(ids.cMb, "c1", "Carol crown", "SECRETBODY3 crown");
  }, 180000);
  afterAll(async () => {
    await tdb?.drop();
  });

  it("open: one entry per Email-page read, server identity and IP, no content; unauthorized reads log nothing", async () => {
    await reset();
    expect((await getEmail(d, A, ids.a1))?.subject).toBe("Crown result ready");
    expect(await getEmail(d, C, ids.a1)).toBeNull();
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      action: "open",
      actor_id: A.id,
      actor_email: A.email,
      message_id: ids.a1,
      mailbox_id: ids.aMb,
      mailbox_address: "alice@contoso.test",
      result_count: 1,
      ip: "203.0.113.5",
      chat_session_id: null,
    });
    expect(JSON.stringify(r)).not.toMatch(/Crown result|SECRETBODY/);
  });

  it("search: nonempty only; repeat within 10 min not relogged; refinement within 30 s updates; users/mailboxes independent", async () => {
    await reset();
    await listEmails(d, A, {}); // polling
    await listEmails(d, A, { q: "   " });
    expect(await rows()).toHaveLength(0);
    const r1 = await listEmails(d, A, { q: "crown" });
    expect(r1?.total).toBe(2);
    expect(await rows()).toHaveLength(1);
    // Identical again (5 min later): not logged again.
    clock.t = new Date(clock.t.getTime() + 5 * 60000);
    await listEmails(d, A, { q: "Crown" });
    expect(await rows()).toHaveLength(1);
    // Refinement within 30 s: same entry, new text/count/time.
    clock.t = new Date(clock.t.getTime() + 10000);
    await listEmails(d, A, { q: "crown invoice" });
    let r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ query: "crown invoice", result_count: 1 });
    expect(new Date(String(r[0].at)).toISOString()).toBe(clock.t.toISOString());
    // Shortening back within 30 s also refines.
    clock.t = new Date(clock.t.getTime() + 20000);
    await listEmails(d, A, { q: "crown inv" });
    expect(await rows()).toHaveLength(1);
    // Different text after the refine window: a new entry.
    clock.t = new Date(clock.t.getTime() + 60000);
    await listEmails(d, A, { q: "crown invoice paid" });
    expect(await rows()).toHaveLength(2);
    // Other mailbox and other person never share an entry.
    await listEmails(d, A, { q: "crown invoice paid", mailboxId: ids.aMb });
    await listEmails(d, C, { q: "crown invoice paid" });
    r = await rows();
    expect(r).toHaveLength(4);
    expect(r.map((x) => [x.actor_id, x.mailbox_id])).toEqual([
      [A.id, null],
      [A.id, null],
      [A.id, ids.aMb],
      [C.id, null],
    ]);
    expect(r[2].mailbox_address).toBe("alice@contoso.test");
    // Identical after 10 minutes: logged again.
    clock.t = new Date(clock.t.getTime() + 11 * 60000);
    await listEmails(d, A, { q: "crown invoice paid" });
    expect(await rows()).toHaveLength(5);
  });

  it("search coalescing is safe under concurrency", async () => {
    await reset();
    clock.t = new Date(clock.t.getTime() + 3600000);
    const out = await Promise.all(
      Array.from({ length: 6 }, () =>
        recordSearch(d, A, {
          mailboxId: ids.aMb2,
          query: "implant",
          resultCount: 0,
        }),
      ),
    );
    expect(await rows()).toHaveLength(1);
    expect(out.filter((o) => o.outcome === "inserted")).toHaveLength(1);
    expect(new Set(out.map((o) => o.id)).size).toBe(1);
  });

  it("query text is clipped to 200 characters with whitespace normalized", async () => {
    await reset();
    clock.t = new Date(clock.t.getTime() + 3600000);
    await listEmails(d, A, { q: `crown\n\n   ${"z".repeat(290)}` });
    const [r] = await rows();
    expect(String(r.query)).toHaveLength(200);
    expect(String(r.query)).toMatch(/^crown z/);
  });

  it("chat: ask + all five agent actions under one chat; no duplicate open; question clipped; nothing private stored", async () => {
    await reset();
    clock.t = new Date(clock.t.getTime() + 3600000);
    const question = `Is   the\ncrown ready?${" more".repeat(100)}`;
    const { ev, emit } = events();
    const r = await runChatTurn(
      chatDeps(
        scripted([
          call("search_emails", { query: "crown" }),
          call("get_email", { id: ids.a1 }),
          call("email_stats", { group_by: "domain" }),
          call("find_patients", { query: "(555) 123-4567" }),
          call("patient_record", { location: "midtown", patient_number: 123 }),
          () => ({ text: "Done." }),
        ]),
      ),
      A,
      { message: question, emailId: ids.a2 },
      emit,
      new AbortController().signal,
    );
    expect(r.ok).toBe(true);
    const sid = (ev[0] as { sessionId: number }).sessionId;
    const log = await rows();
    expect(log.map((x) => x.action)).toEqual([
      "ask",
      "agent_search",
      "agent_open",
      "agent_stats",
      "agent_patient_search",
      "agent_patient_record",
    ]);
    expect(new Set(log.map((x) => x.chat_session_id))).toEqual(new Set([sid]));
    expect(new Set(log.map((x) => x.correlation_id)).size).toBe(1);
    expect(String(log[0].correlation_id)).toMatch(/^turn-/);
    expect(log.every((x) => x.actor_id === A.id && x.ip === A.ip)).toBe(true);
    // ask: normalized, first 300 characters, open-email context.
    expect(String(log[0].query)).toHaveLength(300);
    expect(String(log[0].query)).toMatch(/^Is the crown ready\? more/);
    expect(log[0]).toMatchObject({
      message_id: ids.a2,
      mailbox_id: ids.aMb,
      mailbox_address: "alice@contoso.test",
    });
    expect(log[1]).toMatchObject({ query: "query=crown", result_count: 2 });
    expect([...(log[1].result_ids as number[])].sort()).toEqual(
      [ids.a1, ids.a2].sort(),
    );
    expect(log[2]).toMatchObject({
      message_id: ids.a1,
      mailbox_id: ids.aMb,
      result_count: 1,
    });
    expect(log[3]).toMatchObject({ query: "group_by=domain", result_count: 2 });
    expect(log[4]).toMatchObject({
      query: "query=(555) 123-4567",
      result_count: 1,
    });
    expect(log[5]).toMatchObject({
      patient_ref: "midtown:123",
      result_count: 1,
      query: null,
    });
    // The assistant's read did not also produce an "open".
    expect(log.some((x) => x.action === "open")).toBe(false);
    const all = JSON.stringify(log);
    for (const secret of [
      "Crown result",
      "SECRETBODY",
      "Lopez",
      "Atlanta",
      "1980-04-02",
      "Done.",
      "lab@lab.test",
    ])
      expect(all, secret).not.toContain(secret);
  });

  it("model arguments cannot set actor, mailbox, session or IP", async () => {
    for (const extra of [
      { ip: "1.1.1.1" },
      { actor: "x" },
      { mailbox: 1 },
      { session_id: 5 },
    ])
      await expect(
        runTool(ctx(A), "search_emails", { query: "crown", ...extra }),
      ).rejects.toThrow(/Unknown field/);
  });

  it("failed and cancelled chats keep their audit entries but save no partial exchange", async () => {
    await reset();
    const failed = events();
    await runChatTurn(
      chatDeps(
        scripted([
          call("search_emails", { query: "crown" }),
          () => ({ throws: true }),
        ]),
      ),
      A,
      { message: "find crowns" },
      failed.emit,
      new AbortController().signal,
    );
    expect(failed.ev.some((e) => e.type === "error")).toBe(true);
    const fsid = (failed.ev[0] as { sessionId: number }).sessionId;
    expect((await rows()).map((x) => x.action)).toEqual([
      "ask",
      "agent_search",
    ]);
    expect(
      await tdb.raw(
        `SELECT turns, messages FROM ms_chat_sessions WHERE id = $1`,
        [fsid],
      ),
    ).toEqual([{ turns: 0, messages: [] }]);

    const ac = new AbortController();
    const cancelled = events();
    const p = runChatTurn(
      chatDeps(
        scripted(
          [call("get_email", { id: ids.a1 }), () => ({ text: "never" })],
          { hangOn: 1 },
        ),
      ),
      A,
      { message: "open it" },
      cancelled.emit,
      ac.signal,
    );
    for (let i = 0; i < 100; i++) {
      if ((await rows("action = 'agent_open'")).length) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    ac.abort();
    expect(await p).toEqual({ ok: false });
    const csid = (cancelled.ev[0] as { sessionId: number }).sessionId;
    const log = await rows("chat_session_id = $1", [csid]);
    expect(log.map((x) => x.action)).toEqual(["ask", "agent_open"]);
    expect(
      await tdb.raw(`SELECT turns FROM ms_chat_sessions WHERE id = $1`, [csid]),
    ).toEqual([{ turns: 0 }]);
  });

  it("when the entry cannot be written, results are withheld everywhere", async () => {
    await reset();
    await block();
    try {
      await expect(getEmail(d, A, ids.a1)).rejects.toBeInstanceOf(
        AccessLogUnavailable,
      );
      await expect(
        listEmails(d, A, { q: "never-logged-term" }),
      ).rejects.toBeInstanceOf(AccessLogUnavailable);
      // Polling (not audited) still works.
      expect((await listEmails(d, A, {}))?.total).toBe(2);
      for (const [name, input] of [
        ["search_emails", { query: "crown" }],
        ["get_email", { id: ids.a1 }],
        ["email_stats", { group_by: "day" }],
        ["find_patients", { query: "maria@example.test" }],
        ["patient_record", { location: "midtown", patient_number: 123 }],
      ] as const) {
        const e = (await runTool(ctx(A), name, input).catch((x) => x)) as Error;
        expect(e, name).toBeInstanceOf(ToolError);
        expect(String(e.message)).toMatch(/unavailable/);
        expect(String(e.message)).not.toMatch(/SECRETBODY|Lopez|crown result/i);
      }
      let modelCalls = 0;
      const { ev, emit } = events();
      await runChatTurn(
        chatDeps({
          name: "sim",
          async step() {
            modelCalls++;
            throw new Error("must not be called");
          },
        }),
        A,
        { message: "hello", emailId: ids.a1 },
        emit,
        new AbortController().signal,
      );
      expect(modelCalls).toBe(0);
      expect(
        ev.some(
          (e) => e.type === "error" && /could not be recorded/.test(e.message),
        ),
      ).toBe(true);
    } finally {
      await unblock();
    }
    expect(await rows()).toHaveLength(0);
  });

  it("listing: newest first, person filter, exclusive cursor; CSV follows the filter, streams everything and protects formulas", async () => {
    await reset();
    clock.t = new Date(clock.t.getTime() + 3600000);
    for (let i = 0; i < 5; i++) {
      clock.t = new Date(clock.t.getTime() + 11 * 60000);
      await listEmails(d, A, { q: `term${i}` });
      await listEmails(d, C, { q: `term${i}` });
    }
    clock.t = new Date(clock.t.getTime() + 11 * 60000);
    await listEmails(d, A, { q: '=HYPERLINK("http://evil.test","x")' });
    const all = await listAccessLog(d, { limit: 200 });
    expect(all.rows).toHaveLength(11);
    expect(all.rows.map((r) => r.id)).toEqual(
      [...all.rows.map((r) => r.id)].sort((a, b) => b - a),
    );
    // Cursor pages of 4 for Alice only.
    const seen: number[] = [];
    let before: number | null = null;
    for (let i = 0; i < 10; i++) {
      const pg = await listAccessLog(d, { user: A.id, before, limit: 4 });
      expect(pg.rows.every((r) => r.actorId === A.id)).toBe(true);
      seen.push(...pg.rows.map((r) => r.id));
      before = pg.nextBefore;
      if (!before) break;
    }
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
    // CSV for Carol, in pages of 2: header + all five rows, nothing truncated.
    const text = await new Response(
      accessLogCsvStream(d, { user: C.id }, 2),
    ).text();
    const lines = text.trim().split("\r\n");
    expect(lines[0]).toMatch(/^id,time_utc,person,email,action/);
    expect(lines).toHaveLength(6);
    expect(lines.slice(1).every((l) => l.includes(String(C.id)))).toBe(true);
    const aText = await new Response(
      accessLogCsvStream(d, { user: A.id }, 2),
    ).text();
    expect(aText).toContain(`"'=HYPERLINK(""http://evil.test"",""x"")"`);
    expect(aText).not.toMatch(/,=HYPERLINK/);
  });
});
