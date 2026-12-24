// @vitest-environment node
/**
 * Update 1 regressions: the organization mailbox feature is removed and its
 * leftover state is retired; every mailbox is personal and owner-only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseMsSettings } from "@/lib/msSettings";
import { loadSession } from "@/server/assistant/chat";
import { runTool, type ToolCtx } from "@/server/assistant/tools";
import { emailState, getEmail, listEmails } from "@/server/ms/email";
import { clearKeyCache, graphGet, type MsDeps } from "@/server/ms/identity";
import {
  dueMailboxes,
  mailTick,
  openMailbox,
  requestMailboxCheck,
  syncMailbox,
} from "@/server/ms/mail";
import { RETIRED_EVENT, retireOrganizationFeature } from "@/server/ms/retire";
import {
  completeCallback,
  countMessages,
  createInvitation,
  disconnectPersonal,
  msStatus,
  readInvitation,
  searchMessages,
  startPersonal,
  type Who,
} from "@/server/ms/service";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";
import {
  type Account,
  CLIENT_ID,
  fakeMicrosoft,
  TEST_KEY,
  GRAPH,
  LOGIN,
} from "@/server/ms/__tests__/fakeMicrosoft";
import { handleMsAction, handleMsDirectory } from "@/services/apiMs";

const T1 = "aaaaaaaa-0000-4000-8000-000000000001";
const alice: Account = {
  tid: T1,
  oid: "a11ce000-0000-4000-8000-00000000000a",
  name: "Alice Ng",
  upn: "alice@contoso.test",
};
const A: Who = { id: "alice@practice.test" };
const ADMIN: Who = { id: "admin@practice.test" }; // email administrator
const C: Who = { id: "carol@practice.test" };
const DESK = "f0f0f0f0-0000-4000-8000-0000000000f0";

const graphMsg = (n: number, subject: string) => ({
  id: `AAMk-${n}`,
  conversationId: `conv-${n}`,
  internetMessageId: `<m${n}@x.test>`,
  receivedDateTime: `2026-12-2${n % 3}T09:00:00Z`,
  from: { emailAddress: { name: `Sender ${n}`, address: `s${n}@lab.test` } },
  toRecipients: [],
  ccRecipients: [],
  subject,
  body: { contentType: "text", content: `${subject} crown body` },
  categories: [],
  hasAttachments: false,
  webLink: `https://outlook.office365.com/owa/?ItemID=${n}`,
  isDraft: false,
});

describe("Update 1 settings", () => {
  it("MS_TENANT_ID is deprecated and DIRECTORY_REFRESH_HOURS is obsolete", () => {
    const r = parseMsSettings({
      PUBLIC_URL: "https://tm.test",
      MS_CLIENT_ID: CLIENT_ID,
      MS_CLIENT_SECRET: "s",
      MS_TENANT_ID: T1,
      DIRECTORY_REFRESH_HOURS: "6",
    });
    expect(r.settings.deprecated).toEqual([
      "MS_TENANT_ID",
      "DIRECTORY_REFRESH_HOURS",
    ]);
    expect(r.warnings.join(" ")).toMatch(/MS_TENANT_ID: Deprecated/);
    expect(r.warnings.join(" ")).toMatch(/DIRECTORY_REFRESH_HOURS: Obsolete/);
    expect(r.errors).toEqual([]);
    expect("directoryRefreshHours" in r.settings).toBe(false);
  });

  it("removed endpoints answer 410 before any work", async () => {
    for (const a of [
      "org-start",
      "org-disconnect",
      "mailbox-add",
      "mailbox-remove",
    ]) {
      const res = await handleMsAction(
        new Request(`https://tm.test/api/microsoft/${a}`, { method: "POST" }),
        a,
      );
      expect(res?.status, a).toBe(410);
      expect(await res?.json()).toMatchObject({ code: "removed" });
    }
    const dir = await handleMsDirectory(
      new Request("https://tm.test/api/microsoft/directory?q=desk"),
    );
    expect(dir?.status).toBe(410);
  });
});

describe.skipIf(!hasDb)("Update 1: organization feature retired", () => {
  let tdb: Awaited<ReturnType<typeof createTestDb>>;
  let ms: Awaited<ReturnType<typeof fakeMicrosoft>>;
  const upstream: string[] = [];
  const clock = { t: new Date("2026-12-23T15:00:00Z") };
  let d: MsDeps;
  let personal = 0;
  let orgBox = 0;
  let orgMsg = 0;
  let aliceMsg = 0;
  let orgToken = "";
  const ctx = (who: Who): ToolCtx => ({
    d,
    who,
    tz: "America/New_York",
    offices: [],
    audit: { sessionId: 0, correlationId: "test" },
    now: clock.t,
  });
  const count = async (q: string) => Number((await tdb.raw(q))[0].n);

  beforeAll(async () => {
    tdb = await createTestDb();
    ms = await fakeMicrosoft();
    clearKeyCache();
    d = {
      db: tdb.db,
      settings: parseMsSettings({
        PUBLIC_URL: "https://tm.test",
        MS_CLIENT_ID: CLIENT_ID,
        MS_CLIENT_SECRET: "test-secret",
        EMAIL_ADMINS: ADMIN.id ?? "",
        MS_LOGIN_URL: LOGIN,
        MS_GRAPH_URL: GRAPH,
        MS_TOKEN_ENCRYPTION_KEY: TEST_KEY,
      }).settings,
      fetch: (u, i) => {
        upstream.push(u);
        return ms.fetch(u, i);
      },
      now: () => clock.t,
      sleep: async () => {},
    };
    // Alice connects her own mailbox (delegated) and it imports normally.
    const f = await startPersonal(d, A);
    await completeCallback(
      d,
      ms.approve(f.url, alice),
      { [f.cookie.name]: f.cookie.value },
      A,
    );
    personal = Number(
      (await tdb.raw(`SELECT id FROM ms_mailboxes WHERE owner = $1`, [A.id]))[0]
        .id,
    );
    ms.deliver(alice.oid, graphMsg(1, "Alice private crown"));
    expect(await syncMailbox(d, personal)).toMatchObject({ state: "complete" });
    aliceMsg = Number(
      (
        await tdb.raw(`SELECT id FROM ms_messages WHERE mailbox_id = $1`, [
          personal,
        ])
      )[0].id,
    );
    // Legacy organization state, as left by the former feature.
    await tdb.raw(
      `INSERT INTO ms_org_connections (tenant_id, display_name, status, connected_by) VALUES ($1, 'Contoso', 'connected', 'admin@practice.test')`,
      [T1],
    );
    orgBox = Number(
      (
        await tdb.raw(
          `INSERT INTO ms_mailboxes (kind, tenant_id, object_id, address, display_name, status, added_by, connected_at)
           VALUES ('organization', $1, $2, 'desk@contoso.test', 'Front Desk', 'active', 'admin@practice.test', now()) RETURNING id`,
          [T1, DESK],
        )
      )[0].id,
    );
    await tdb.raw(
      `INSERT INTO ms_mailbox_sync (mailbox_id, state, initial_complete, next_link, delta_link)
       VALUES ($1, 'complete', true, NULL, $2)`,
      [
        orgBox,
        `${GRAPH}/users/${DESK}/mailFolders('AAMkADinboxFolderId0001')/messages/delta?$deltatoken=1_x`,
      ],
    );
    orgMsg = Number(
      (
        await tdb.raw(
          `INSERT INTO ms_messages (mailbox_id, graph_id, subject, from_address, received_at, body_preview, body_text, body_newest)
           VALUES ($1, 'o1', 'Shared desk crown', 'lab@x.test', '2026-12-22', 'Shared desk crown', 'Shared desk crown', 'Shared desk crown') RETURNING id`,
          [orgBox],
        )
      )[0].id,
    );
    await tdb.raw(
      `INSERT INTO ms_read_audit (actor, mailbox_id, message_id, action) VALUES ('admin@practice.test', $1, $2, 'read')`,
      [orgBox, orgMsg],
    );
    await tdb.raw(
      `INSERT INTO ms_directory_people (tenant_id, object_id, display_name, mail) VALUES ($1, $2, 'Front Desk', 'desk@contoso.test')`,
      [T1, DESK],
    );
    await tdb.raw(
      `INSERT INTO ms_jobs (key, status, next_run_at) VALUES ('directory', 'ok', now())`,
    );
    await tdb.raw(
      `INSERT INTO jobs (kind, office, dedupe_key, status) VALUES ('msdir', 'org', 'msdir:org', 'queued'), ('mail', $1, $2, 'queued')`,
      [String(orgBox), `mail:${orgBox}`],
    );
    orgToken = "legacyOrgInviteToken_0123456789";
    const { sha256 } = await import("@/server/ms/crypto");
    await tdb.raw(
      `INSERT INTO ms_invitations (token_hash, purpose, created_by, expires_at) VALUES ($1, 'org_consent', 'admin@practice.test', now() + interval '5 days')`,
      [sha256(orgToken)],
    );
    await tdb.raw(
      `INSERT INTO ms_oauth_flows (state_hash, browser_hash, kind, initiator, expires_at) VALUES ($1, $2, 'org_consent', 'admin@practice.test', now() + interval '10 minutes')`,
      [
        sha256("legacyState_0123456789abcdef"),
        sha256("legacyBrowser_0123456789"),
      ],
    );
    // A saved chat of Alice's that relied on the shared mailbox and on her own.
    await tdb.raw(
      `INSERT INTO ms_chat_sessions (owner, title, messages, turns) VALUES ($1, 't', $2::jsonb, 2)`,
      [
        A.id,
        JSON.stringify([
          {
            at: "2026-12-22T10:00:00Z",
            user: "q1",
            assistant: "about desk",
            emailIds: [orgMsg],
            openEmailId: null,
          },
          {
            at: "2026-12-22T10:01:00Z",
            user: "q2",
            assistant: "about mine",
            emailIds: [aliceMsg],
            openEmailId: null,
          },
        ]),
      ],
    );
  }, 180000);
  afterAll(async () => {
    await tdb?.drop();
  });

  const expectOrgInvisible = async () => {
    for (const who of [A, ADMIN, C]) {
      expect(await getEmail(d, who, orgMsg)).toBeNull();
      const all = await listEmails(d, who, {});
      expect(all?.rows.map((r) => r.id)).not.toContain(orgMsg);
      expect(await listEmails(d, who, { mailboxId: orgBox })).toBeNull();
      expect(
        (await emailState(d, who)).mailboxes.map((m) => m.id),
      ).not.toContain(orgBox);
      expect((await searchMessages(d, who, "desk")).length).toBe(0);
      const st = JSON.stringify(await msStatus(d, who));
      expect(st).not.toContain("Front Desk");
      expect(st).not.toContain("Contoso");
    }
    expect(await countMessages(d, ADMIN)).toBe(0);
    expect(await countMessages(d, A)).toBe(1);
    expect(await dueMailboxes(d)).not.toContain(orgBox);
  };

  it("legacy organization rows are unreadable BEFORE the retirement routine", async () => {
    await expectOrgInvisible();
  }, 60000);

  it("stale jobs, old links, the gateway and background sync make zero upstream requests", async () => {
    const before = upstream.length;
    await expect(openMailbox(d, orgBox)).rejects.toThrow(/not enabled/);
    expect(await syncMailbox(d, orgBox)).toMatchObject({
      state: "unavailable",
    });
    await expect(requestMailboxCheck(d, ADMIN, orgBox)).rejects.toMatchObject({
      code: "removed",
    });
    await expect(
      createInvitation(d, ADMIN, "org_consent"),
    ).rejects.toMatchObject({ code: "removed" });
    expect(await readInvitation(d, orgToken)).toEqual({
      ok: false,
      reason: "removed",
    });
    const cb = await completeCallback(
      d,
      new URLSearchParams({
        state: "legacyState_0123456789abcdef",
        admin_consent: "True",
        tenant: T1,
      }),
      {},
      ADMIN,
    );
    expect(cb).toMatchObject({ ok: false, code: "feature_removed" });
    // The callback changed nothing.
    expect(
      await tdb.raw(
        `SELECT consumed_at, outcome FROM ms_oauth_flows WHERE kind = 'org_consent'`,
      ),
    ).toEqual([{ consumed_at: null, outcome: null }]);
    // Graph outside /me is refused in the central gateway, before fetch.
    await expect(graphGet(d, "tok", `/users/${DESK}/messages`)).rejects.toThrow(
      /outside/,
    );
    await expect(graphGet(d, "tok", "/organization")).rejects.toThrow(
      /outside/,
    );
    expect(upstream.length).toBe(before);
    expect(
      upstream.some((u) => /\/users|\/organization\b|adminconsent/.test(u)),
    ).toBe(false);
  }, 60000);

  it("startup retires organization rows once and is idempotent", async () => {
    const tokensBefore = await tdb.raw(
      `SELECT mailbox_id, ciphertext, version FROM ms_tokens ORDER BY mailbox_id`,
    );
    const syncBefore = await tdb.raw(
      `SELECT * FROM ms_mailbox_sync WHERE mailbox_id = $1`,
      [personal],
    );
    const before = upstream.length;
    const first = await retireOrganizationFeature(d);
    expect(first).toEqual({
      mailboxes: 1,
      cursors: 1,
      jobs: 3,
      invitations: 1,
      flows: 1,
      organizations: 1,
    });
    expect(
      await tdb.raw(`SELECT status FROM ms_mailboxes WHERE id = $1`, [orgBox]),
    ).toEqual([{ status: "retired" }]);
    expect(
      await tdb.raw(
        `SELECT state, next_link, delta_link FROM ms_mailbox_sync WHERE mailbox_id = $1`,
        [orgBox],
      ),
    ).toEqual([{ state: "retired", next_link: null, delta_link: null }]);
    expect(
      await count(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'cancelled'`),
    ).toBe(2);
    expect(await tdb.raw(`SELECT status FROM ms_org_connections`)).toEqual([
      { status: "retired" },
    ]);
    expect(
      await tdb.raw(`SELECT next_run_at FROM ms_jobs WHERE key = 'directory'`),
    ).toEqual([{ next_run_at: null }]);
    // Archives retained, personal data untouched.
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM ms_messages WHERE mailbox_id = ${orgBox}`,
      ),
    ).toBe(1);
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM ms_read_audit WHERE mailbox_id = ${orgBox}`,
      ),
    ).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM ms_directory_people`)).toBe(
      1,
    );
    expect(
      await tdb.raw(
        `SELECT mailbox_id, ciphertext, version FROM ms_tokens ORDER BY mailbox_id`,
      ),
    ).toEqual(tokensBefore);
    expect(
      await tdb.raw(`SELECT * FROM ms_mailbox_sync WHERE mailbox_id = $1`, [
        personal,
      ]),
    ).toEqual(syncBefore);
    expect(
      await tdb.raw(`SELECT status, owner FROM ms_mailboxes WHERE id = $1`, [
        personal,
      ]),
    ).toEqual([{ status: "active", owner: A.id }]);
    // Re-running (startup again) changes nothing and logs nothing more.
    const snap = async () =>
      JSON.stringify([
        await tdb.raw(`SELECT * FROM ms_mailboxes ORDER BY id`),
        await tdb.raw(`SELECT * FROM ms_mailbox_sync ORDER BY mailbox_id`),
        await tdb.raw(`SELECT * FROM jobs ORDER BY id`),
        await tdb.raw(`SELECT * FROM ms_invitations ORDER BY id`),
        await tdb.raw(`SELECT * FROM ms_oauth_flows ORDER BY id`),
        await tdb.raw(`SELECT * FROM ms_org_connections ORDER BY id`),
        await tdb.raw(`SELECT * FROM ms_jobs ORDER BY key`),
      ]);
    const s1 = await snap();
    clock.t = new Date(clock.t.getTime() + 60000);
    expect(await retireOrganizationFeature(d)).toEqual({
      mailboxes: 0,
      cursors: 0,
      jobs: 0,
      invitations: 0,
      flows: 0,
      organizations: 0,
    });
    expect(await snap()).toBe(s1);
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM ms_activity WHERE event = '${RETIRED_EVENT}'`,
      ),
    ).toBe(1);
    expect(upstream.length).toBe(before);
  }, 120000);

  it("legacy organization rows stay unreadable AFTER retirement", async () => {
    await expectOrgInvisible();
  }, 60000);

  it("personal synchronization continues normally via /me; stale org jobs are never run", async () => {
    ms.deliver(alice.oid, graphMsg(2, "Alice second crown"));
    upstream.length = 0;
    clock.t = new Date(clock.t.getTime() + 3600000);
    await tdb.raw(
      `INSERT INTO jobs (kind, office, dedupe_key, status) VALUES ('msdir', 'org', 'msdir:org', 'queued')`,
    );
    const r = await mailTick(d, { workerId: "w-u1" });
    expect(r).toMatchObject({ queued: [`mail:${personal}`] });
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM ms_messages WHERE mailbox_id = ${personal}`,
      ),
    ).toBe(2);
    expect(upstream.length).toBeGreaterThan(0);
    for (const u of upstream)
      expect(u.startsWith(`${GRAPH}/me`) || u.startsWith(LOGIN), u).toBe(true);
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM jobs WHERE kind = 'msdir' AND status = 'queued'`,
      ),
    ).toBe(1);
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM ms_activity WHERE event = '${RETIRED_EVENT}'`,
      ),
    ).toBe(1);
  }, 120000);

  it("administrators cannot read other users' private mail, but can see status and disconnect", async () => {
    expect(await getEmail(d, ADMIN, aliceMsg)).toBeNull();
    expect((await listEmails(d, ADMIN, {}))?.total).toBe(0);
    expect(await listEmails(d, ADMIN, { mailboxId: personal })).toBeNull();
    expect(await searchMessages(d, ADMIN, "Alice")).toEqual([]);
    const st = await msStatus(d, ADMIN);
    expect(st.personalMailboxes.map((m) => m.id)).toContain(personal);
    expect(JSON.stringify(st)).not.toMatch(
      /Alice private crown|Alice second crown/,
    );
    expect((await getEmail(d, A, aliceMsg))?.subject).toBe(
      "Alice private crown",
    );
  }, 60000);

  it("every assistant email tool and saved-session access applies personal ownership", async () => {
    for (const who of [ADMIN, C, A]) {
      const s = JSON.stringify(
        await runTool(ctx(who), "search_emails", { query: "crown" }),
      );
      expect(s, `search ${who.id}`).not.toContain("Shared desk");
      if (who !== A) expect(s).not.toContain("Alice");
      await expect(
        runTool(ctx(who), "get_email", { id: orgMsg }),
      ).rejects.toThrow(/not available/);
      if (who !== A)
        await expect(
          runTool(ctx(who), "get_email", { id: aliceMsg }),
        ).rejects.toThrow(/not available/);
      const stats = JSON.stringify(
        await runTool(ctx(who), "email_stats", { group_by: "domain" }),
      );
      expect(stats).not.toContain("x.test");
      if (who !== A) expect(stats).not.toContain("lab.test");
    }
    expect(
      JSON.stringify(
        await runTool(ctx(A), "search_emails", { query: "crown" }),
      ),
    ).toContain("Alice private crown");
    const sid = Number(
      (
        await tdb.raw(`SELECT id FROM ms_chat_sessions WHERE owner = $1`, [
          A.id,
        ])
      )[0].id,
    );
    const s = await loadSession(d, A, sid);
    expect(s?.turns.map((t) => t.withheld)).toEqual([true, false]);
    expect(JSON.stringify(s)).not.toContain("about desk");
    expect(await loadSession(d, ADMIN, sid)).toBeNull();
  }, 120000);

  it("an administrator can disconnect a personal mailbox without gaining access", async () => {
    await disconnectPersonal(d, ADMIN, personal);
    expect(await getEmail(d, ADMIN, aliceMsg)).toBeNull();
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM ms_tokens WHERE mailbox_id = ${personal}`,
      ),
    ).toBe(0);
    await expect(disconnectPersonal(d, ADMIN, orgBox)).rejects.toThrow(
      /not found/,
    );
  }, 60000);
});
