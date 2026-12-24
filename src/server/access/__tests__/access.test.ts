// @vitest-environment node
/**
 * Update 4: application access (approval / disabling) on top of AIS sign-in.
 * Isolated Postgres schema, synthetic identities, simulated model, and the
 * 127.0.0.1 SMTP capture service — no real recipients or accounts.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAccessSettings } from "@/lib/accessSettings";
import { emailAllowed, validateConfig } from "@/lib/config";
import { parseMsSettings } from "@/lib/msSettings";
import {
  type AccessDeps,
  AccessError,
  accessHistory,
  accessStatusOf,
  decideAccess,
  ensureAccess,
  listAccess,
  usableAdminCount,
} from "@/server/access/accounts";
import {
  ACCESS_REVOKED_MESSAGE,
  type ChatEvent,
  runChatTurn,
} from "@/server/assistant/chat";
import type { ChatModel } from "@/server/assistant/model";
import type { MsDeps } from "@/server/ms/identity";
import { smtpCapture, subjectOf } from "@/server/stage4/__tests__/helpers";
import type { Mailer } from "@/server/stage4/mail";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";

const read = (f: string) => readFileSync(f, "utf8");

describe("access settings", () => {
  it("ACCOUNT_ADMINS wins; EMAIL_ADMINS is the fallback; entries must be full addresses", () => {
    expect(
      parseAccessSettings({
        ACCOUNT_ADMINS: "Boss@Practice.test",
        EMAIL_ADMINS: "mail@practice.test",
      }),
    ).toMatchObject({
      accountAdmins: ["boss@practice.test"],
      adminsSource: "ACCOUNT_ADMINS",
    });
    expect(
      parseAccessSettings({ EMAIL_ADMINS: "mail@practice.test" }),
    ).toMatchObject({
      accountAdmins: ["mail@practice.test"],
      adminsSource: "EMAIL_ADMINS",
    });
    expect(parseAccessSettings({}).adminsSource).toBe("none");
    const bad = parseAccessSettings({
      ACCOUNT_ADMINS: "@practice.test",
      ACCESS_BOOTSTRAP_MEMBERS:
        "practice.test,*@practice.test,ok@practice.test",
    });
    expect(bad.accountAdmins).toEqual([]);
    expect(bad.bootstrapMembers).toEqual(["ok@practice.test"]);
    expect(bad.errors).toHaveLength(3);
    expect(
      validateConfig({ ACCESS_BOOTSTRAP_MEMBERS: "practice.test" }).errors.join(
        " ",
      ),
    ).toMatch(/ACCESS_BOOTSTRAP_MEMBERS/);
  });

  it("no custom authentication: no passwords, codes, OTPs or tokens in the access layer", () => {
    const src = [
      "src/server/access/accounts.ts",
      "src/server/db/accessSchema.ts",
      "src/services/apiAccess.ts",
      "src/lib/accessSettings.ts",
    ]
      .map(read)
      .join("\n")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(src).not.toMatch(
      /password|bcrypt|\botp\b|verification code|AUTH_USERS|AUTH_SECRET|bearer|createHash/i,
    );
    // Approval is never inferred from Microsoft mailbox ownership.
    expect(read("src/server/access/accounts.ts")).not.toMatch(/ms_/);
  });

  it("resolveViewer applies the application gate after platform sign-in and the domain check, with no cache", () => {
    const core = read("src/server/core.ts");
    const fn = core.slice(
      core.indexOf("export const resolveViewer"),
      core.indexOf("export const applicationAccess"),
    );
    expect(fn).toMatch(
      /assertAppAccess[\s\S]*emailAllowed[\s\S]*applicationAccess\([\s\S]*if \(!gate\.ok\) return gate\.viewer/,
    );
    const gate = core.slice(core.indexOf("export const applicationAccess"));
    expect(gate).toMatch(/rec\.status === "active"\) return \{ ok: true/);
    expect(gate).toMatch(/status: 503/); // fails closed when the check fails
    expect(read("src/server/access/accounts.ts")).not.toMatch(
      /new Map\(|_TTL|expiresAt/,
    );
  });

  it("every API/server-function entry point keeps its checks and so inherits the approval gate", () => {
    const app = read("src/services/appService.ts")
      .split("export const ")
      .slice(1);
    expect(app.length).toBeGreaterThanOrEqual(5);
    for (const h of app) {
      expect(h, h.slice(0, 30)).toMatch(/requireAppAccess\(/);
      expect(h, h.slice(0, 30)).toMatch(/requireViewer\(\)|resolveViewer\(/);
    }
    // Server-function guard throws on any non-ok viewer.
    expect(read("src/server/core.ts")).toMatch(
      /const v = await resolveViewer\(headers\);\s*if \(!v\.ok\) throw new Error\(v\.error\);/,
    );
    // HTTP guards (data, CSV/PDF, inbox, messages, access log, Microsoft, chat, settings).
    for (const f of ["api4.ts", "apiMs.ts", "apiAccess.ts"])
      expect(read(`src/services/${f}`), f).toMatch(
        /const v = await resolveViewer\(request\.headers\);\s*if \(!v\.ok\)/,
      );
    // Chat rechecks access for the whole reply.
    const ms = read("src/services/apiMs.ts");
    expect(ms).toMatch(/checkAccess: \(\) => stillActive\(principalId\)/);
    expect(ms).toMatch(
      /setInterval\([\s\S]*checkAccess\(\)[\s\S]*ctrl\.abort\(\)/,
    );
    // The Microsoft personal-connection callback only binds an active viewer.
    expect(ms).toMatch(/v\.ok && v\.email\) viewerId/);
    // Settings → Accounts exists and is admin-only server side.
    expect(read("src/services/apiAccess.ts")).toMatch(/assertAccountAdmin/);
  });

  it("the access-state screen hides app content and offers platform sign-out", () => {
    const shell = read("src/components/tm/shell.tsx");
    expect(shell).toMatch(
      /data\.viewer\.code\)\s*return \(\s*<AccessStateScreen/,
    );
    expect(shell).toMatch(/signOut\.mutate/);
  });
});

describe.skipIf(!hasDb)("application access (database)", () => {
  let tdb: Awaited<ReturnType<typeof createTestDb>>;
  let smtp: Awaited<ReturnType<typeof smtpCapture>>;
  let failNext = false;
  let d: AccessDeps;
  const ADMIN1 = { id: "p-admin1", email: "boss@practice.test", name: "Boss" };
  const ADMIN2 = { id: "p-admin2", email: "ops@practice.test", name: "Ops" };
  const OLD = { id: "p-old", email: "longtime@practice.test", name: "Old" };
  const actor = (p: { id: string; email: string }) => ({
    principalId: p.id,
    email: p.email,
    ip: "203.0.113.9",
  });
  const mk = (env: Record<string, string>, mailer?: Mailer): AccessDeps => ({
    db: tdb.db,
    settings: parseAccessSettings(env),
    mailer: mailer ?? smtp.mailer,
    publicUrl: "https://tm.example.test",
  });

  beforeAll(async () => {
    tdb = await createTestDb();
    smtp = await smtpCapture({
      failMail: () => {
        const f = failNext;
        failNext = false;
        return f;
      },
    });
    d = mk({
      ACCOUNT_ADMINS: `${ADMIN1.email},${ADMIN2.email}`,
      ACCESS_BOOTSTRAP_MEMBERS: OLD.email,
    });
  }, 180000);
  afterAll(async () => {
    await smtp?.close();
    await tdb?.drop();
  });

  it("bootstrap: only the reviewed mapping is activated; unknown users stay pending", async () => {
    expect((await ensureAccess(d, ADMIN1, "203.0.113.1")).status).toBe(
      "active",
    );
    expect((await ensureAccess(d, ADMIN2, null)).status).toBe("active");
    const old = await ensureAccess(d, OLD, null);
    expect(old).toMatchObject({
      status: "active",
      decidedBy: "config:ACCESS_BOOTSTRAP_MEMBERS",
    });
    const stranger = await ensureAccess(
      d,
      { id: "p-new", email: "newhire@practice.test", name: null },
      null,
    );
    expect(stranger.status).toBe("pending");
    const h = await accessHistory(d, { accessId: old.id });
    expect(h.map((e) => e.action)).toEqual(["bootstrap"]);
  });

  it("domain allowlisting alone grants no approval; the request notifies administrators (capture service) without client data", async () => {
    expect(emailAllowed("walkin@practice.test", ["practice.test"])).toBe(true);
    const before = smtp.messages.length;
    const rec = await ensureAccess(
      d,
      { id: "p-walkin", email: "Walkin@Practice.test", name: "Walk In" },
      "198.51.100.4",
    );
    expect(rec).toMatchObject({
      status: "pending",
      email: "walkin@practice.test",
      requestIp: "198.51.100.4",
      decidedBy: null,
      requestNotice: "sent",
    });
    const sent = smtp.messages.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0].to.sort()).toEqual([ADMIN1.email, ADMIN2.email].sort());
    expect(subjectOf(sent[0].data)).toBe("T Management: new access request");
    // Re-signing in does not create a second request or a second notice.
    await ensureAccess(
      d,
      { id: "p-walkin", email: "walkin@practice.test", name: null },
      null,
    );
    expect(smtp.messages.length).toBe(before + 1);
    expect(await accessStatusOf(d, "p-walkin")).toBe("pending");
    const list = await listAccess(d);
    expect(list[0].status).toBe("pending"); // pending first
  });

  it("notification failures and missing mail configuration are recorded and reported", async () => {
    failNext = true;
    const r1 = await ensureAccess(
      d,
      { id: "p-fail", email: "fail@practice.test", name: null },
      null,
    );
    expect(r1.requestNotice).toMatch(/^failed: /);
    const off = mk(
      { ACCOUNT_ADMINS: ADMIN1.email },
      {
        configured: false,
        reason: "SMTP_SERVER is not set",
        send: async () => {
          throw new Error("x");
        },
      },
    );
    const r2 = await ensureAccess(
      off,
      { id: "p-nomail", email: "nomail@practice.test", name: null },
      null,
    );
    expect(r2.requestNotice).toBe("skipped: SMTP_SERVER is not set");
    const h1 = await accessHistory(d, { accessId: r1.id });
    expect(h1.map((e) => e.action)).toContain("notice_failed");
  });

  it("only active configured account administrators decide; nobody decides their own record", async () => {
    const walkin = (await listAccess(d)).find(
      (a) => a.email === "walkin@practice.test",
    );
    if (!walkin) throw new Error("missing");
    // A non-admin with active access.
    await expect(
      decideAccess(d, actor(OLD), walkin.id, "approve"),
    ).rejects.toMatchObject({ code: "forbidden" });
    // A pending person cannot approve themselves.
    await expect(
      decideAccess(
        d,
        { principalId: "p-walkin", email: "walkin@practice.test", ip: null },
        walkin.id,
        "approve",
      ),
    ).rejects.toBeInstanceOf(AccessError);
    // An admin listed in config whose own access is pending cannot decide.
    const d3 = mk({
      ACCOUNT_ADMINS: `${ADMIN1.email},walkin@practice.test`,
    });
    await expect(
      decideAccess(
        d3,
        { principalId: "p-walkin", email: "walkin@practice.test", ip: null },
        walkin.id,
        "approve",
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    // Self-disable is refused.
    const me = (await listAccess(d)).find((a) => a.email === ADMIN1.email);
    await expect(
      decideAccess(d, actor(ADMIN1), me?.id ?? 0, "disable"),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await accessStatusOf(d, ADMIN1.id)).toBe("active");
    expect(await accessStatusOf(d, "p-walkin")).toBe("pending");
  });

  it("approve (with approval notice), decline, disable, re-enable and decision history", async () => {
    const list = await listAccess(d);
    const walkin = list.find((a) => a.email === "walkin@practice.test");
    const nomail = list.find((a) => a.email === "nomail@practice.test");
    if (!walkin || !nomail) throw new Error("missing");
    const before = smtp.messages.length;
    const ok = await decideAccess(d, actor(ADMIN1), walkin.id, "approve");
    expect(ok).toMatchObject({
      status: "active",
      decidedBy: ADMIN1.email,
      approvalNotice: "sent",
    });
    expect(smtp.messages[before].to).toEqual(["walkin@practice.test"]);
    await expect(
      decideAccess(d, actor(ADMIN1), walkin.id, "approve"),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      decideAccess(d, actor(ADMIN1), walkin.id, "decline"),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      (await decideAccess(d, actor(ADMIN2), nomail.id, "decline")).status,
    ).toBe("declined");
    expect(
      (await decideAccess(d, actor(ADMIN2), walkin.id, "disable")).status,
    ).toBe("disabled");
    expect(
      (await decideAccess(d, actor(ADMIN1), walkin.id, "enable")).status,
    ).toBe("active");
    const h = await accessHistory(d, { accessId: walkin.id });
    expect(
      h
        .filter((e) => !e.action.startsWith("notice"))
        .map((e) => [e.action, e.actor])
        .reverse(),
    ).toEqual([
      ["requested", "walkin@practice.test"],
      ["approved", ADMIN1.email],
      ["disabled", ADMIN2.email],
      ["enabled", ADMIN1.email],
    ]);
  });

  it("a disabled bootstrap member is not re-activated by the bootstrap list", async () => {
    const old = (await listAccess(d)).find((a) => a.email === OLD.email);
    await decideAccess(d, actor(ADMIN1), old?.id ?? 0, "disable");
    expect((await ensureAccess(d, OLD, null)).status).toBe("disabled");
  });

  it("the last usable account administrator cannot be removed, even by concurrent mutual disables", async () => {
    const list = await listAccess(d);
    const a1 = list.find((a) => a.email === ADMIN1.email);
    const a2 = list.find((a) => a.email === ADMIN2.email);
    if (!a1 || !a2) throw new Error("missing");
    const out = await Promise.allSettled([
      decideAccess(d, actor(ADMIN1), a2.id, "disable"),
      decideAccess(d, actor(ADMIN2), a1.id, "disable"),
    ]);
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(await usableAdminCount(d)).toBe(1);
    // Restore the second administrator through the surviving one.
    const survivor = out[0].status === "fulfilled" ? ADMIN1 : ADMIN2;
    const other = survivor === ADMIN1 ? a2 : a1;
    await decideAccess(d, actor(survivor), other.id, "enable");
    expect(await usableAdminCount(d)).toBe(2);
  });

  it("pending, declined and disabled people have no active status; disabling takes effect on the next check", async () => {
    expect(await accessStatusOf(d, "p-new")).toBe("pending");
    expect(await accessStatusOf(d, "p-nomail")).toBe("declined");
    expect(await accessStatusOf(d, OLD.id)).toBe("disabled");
    const walkin = (await listAccess(d)).find(
      (a) => a.email === "walkin@practice.test",
    );
    expect(await accessStatusOf(d, "p-walkin")).toBe("active");
    await decideAccess(d, actor(ADMIN1), walkin?.id ?? 0, "disable");
    // Same AIS session (same principal), very next request: refused.
    expect(await accessStatusOf(d, "p-walkin")).toBe("disabled");
    await decideAccess(d, actor(ADMIN1), walkin?.id ?? 0, "enable");
  });

  it("an active chat stops reading as soon as access is disabled", async () => {
    const who = {
      id: "walkin@practice.test",
      email: "walkin@practice.test",
      ip: "198.51.100.4",
    };
    const walkinId =
      (await listAccess(d)).find((a) => a.email === who.email)?.id ?? 0;
    const ms: MsDeps = {
      db: tdb.db,
      settings: parseMsSettings({}).settings,
      fetch: async () => {
        throw new Error("no network");
      },
    };
    const mb = Number(
      (
        await tdb.raw(
          `INSERT INTO ms_mailboxes (kind, tenant_id, object_id, owner, status, added_by, display_name, address)
           VALUES ('personal','t','oid-w',$1,'active','x',$1,$1) RETURNING id`,
          [who.id],
        )
      )[0].id,
    );
    const msgId = Number(
      (
        await tdb.raw(
          `INSERT INTO ms_messages (mailbox_id, graph_id, subject, from_address, from_name, received_at, body_preview, body_text, body_newest, body_quoted)
           VALUES ($1,'g1','Crown','lab@lab.test','Lab','2026-12-20T15:00:00Z','SECRETBODY','SECRETBODY','SECRETBODY','') RETURNING id`,
          [mb],
        )
      )[0].id,
    );
    let step = 0;
    const toolInputs: string[] = [];
    const model: ChatModel = {
      name: "sim",
      async step(p, onText) {
        const n = step++;
        if (n === 0)
          return {
            content: [
              {
                type: "tool_use",
                id: "t1",
                name: "search_emails",
                input: { query: "crown" },
              },
            ],
            stopReason: "tool_use",
            usage: { input: 1, output: 1 },
          };
        // Access is disabled while the model is working on step 2.
        await decideAccess(d, actor(ADMIN1), walkinId, "disable");
        toolInputs.push(JSON.stringify(p.messages.at(-1)));
        onText("Opening it");
        return {
          content: [
            { type: "text", text: "Opening it" },
            {
              type: "tool_use",
              id: "t2",
              name: "get_email",
              input: { id: msgId },
            },
          ],
          stopReason: "tool_use",
          usage: { input: 1, output: 1 },
        };
      },
    };
    const ev: ChatEvent[] = [];
    const r = await runChatTurn(
      {
        ms,
        tz: "America/New_York",
        offices: [],
        model: async () => ({ ok: true, model }),
        checkAccess: async () =>
          (await accessStatusOf(d, "p-walkin")) === "active",
      },
      who,
      { message: "find the crown email" },
      (e) => ev.push(e),
      new AbortController().signal,
    );
    expect(r.ok).toBe(false);
    expect(ev.at(-1)).toEqual({
      type: "error",
      message: ACCESS_REVOKED_MESSAGE,
    });
    // The second tool (opening the email body) never ran.
    const log = await tdb.raw(
      `SELECT action FROM ms_access_log WHERE actor_id = $1 ORDER BY id`,
      [who.id],
    );
    expect(log.map((x) => x.action)).toEqual(["ask", "agent_search"]);
    expect(JSON.stringify(ev)).not.toContain("SECRETBODY");
    const s = await tdb.raw(
      `SELECT turns FROM ms_chat_sessions WHERE owner = $1`,
      [who.id],
    );
    expect(s).toEqual([{ turns: 0 }]);
    // A new turn by the disabled person is refused before anything runs.
    const ev2: ChatEvent[] = [];
    await runChatTurn(
      {
        ms,
        tz: "America/New_York",
        offices: [],
        model: async () => ({ ok: true, model }),
        checkAccess: async () =>
          (await accessStatusOf(d, "p-walkin")) === "active",
      },
      who,
      { message: "again" },
      (e) => ev2.push(e),
      new AbortController().signal,
    );
    expect(ev2).toEqual([{ type: "error", message: ACCESS_REVOKED_MESSAGE }]);
  });
});
