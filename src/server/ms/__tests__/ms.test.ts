// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseMsSettings } from "@/lib/msSettings";
import { decryptToken, encryptToken } from "@/server/ms/crypto";
import { clearKeyCache, type MsDeps } from "@/server/ms/identity";
import {
  addOrgMailbox,
  checkMailbox,
  completeCallback,
  countMessages,
  createInvitation,
  delegatedAccessToken,
  disconnectOrg,
  disconnectPersonal,
  FLOW_COOKIE,
  getMessage,
  listMessages,
  msStatus,
  readInvitation,
  refreshDirectory,
  removeOrgMailbox,
  searchDirectory,
  searchMessages,
  startFromInvitation,
  startOrgConsent,
  startPersonal,
  type Who,
} from "@/server/ms/service";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";
import {
  type Account,
  CLIENT_ID,
  fakeMicrosoft,
  GRAPH,
  LOGIN,
} from "@/server/ms/__tests__/fakeMicrosoft";

const T1 = "aaaaaaaa-0000-4000-8000-000000000001";
const T2 = "bbbbbbbb-0000-4000-8000-000000000002";
const alice: Account = {
  tid: T1,
  oid: "a11ce000-0000-4000-8000-00000000000a",
  name: "Alice Ng",
  upn: "alice@contoso.test",
};
const bob: Account = {
  tid: T1,
  oid: "b0b00000-0000-4000-8000-00000000000b",
  name: "Bob Ray",
  upn: "bob@contoso.test",
};
const outsider: Account = {
  tid: T2,
  oid: "0c0c0c0c-0000-4000-8000-00000000000c",
  name: "Eve",
  upn: "eve@other.test",
};
const A: Who = { id: "alice@practice.test" };
const B: Who = { id: "admin@practice.test" }; // email administrator
const C: Who = { id: "carol@practice.test" };

const env = (extra: Record<string, string> = {}) => ({
  PUBLIC_URL: "https://tm.test",
  MS_CLIENT_ID: CLIENT_ID,
  MS_CLIENT_SECRET: "test-secret",
  EMAIL_ADMINS: "Admin@practice.test, ops@practice.test",
  MS_LOGIN_URL: LOGIN,
  MS_GRAPH_URL: GRAPH,
  ...extra,
});

describe("Microsoft 365 settings", () => {
  it("defaults, redaction-safe status and honest 'Not configured'", () => {
    const none = parseMsSettings({});
    expect(none.settings.configured).toBe(false);
    expect(none.settings.reason).toMatch(
      /Not configured: set PUBLIC_URL, MS_CLIENT_ID, MS_CLIENT_SECRET/,
    );
    expect(none.errors).toEqual([]);
    const s = parseMsSettings(env()).settings;
    expect(s).toMatchObject({
      configured: true,
      linkAuthority: "organizations",
      redirectUri: "https://tm.test/microsoft/approved",
      pollSec: 60,
      backfillDays: 30,
      directoryRefreshHours: 6,
      emailAdmins: ["admin@practice.test", "ops@practice.test"],
      loginUrl: LOGIN,
    });
    expect(
      parseMsSettings(env({ MS_LINK_AUTHORITY: "common" })).settings
        .linkAuthority,
    ).toBe("common");
    expect(
      parseMsSettings(env({ MS_LINK_AUTHORITY: "consumers" })).errors[0],
    ).toMatch(/MS_LINK_AUTHORITY/);
    expect(parseMsSettings(env({ MS_TENANT_ID: "nope" })).errors[0]).toMatch(
      /GUID/,
    );
    expect(parseMsSettings(env({ MAIL_POLL_SECONDS: "5" })).errors[0]).toMatch(
      /MAIL_POLL_SECONDS/,
    );
    const prod = parseMsSettings(env({ NODE_ENV: "production" }));
    expect(prod.settings.loginUrl).toBe("https://login.microsoftonline.com");
    expect(prod.warnings.join(" ")).toMatch(
      /MS_LOGIN_URL is a test override and is ignored/,
    );
  });

  it("encrypts refresh tokens; a rotated client secret makes them unreadable", () => {
    const ct = encryptToken("rt-secret-value", "s1");
    expect(ct).not.toContain("rt-secret-value");
    expect(decryptToken(ct, "s1")).toBe("rt-secret-value");
    expect(decryptToken(ct, "s2")).toBeNull();
  });
});

describe.skipIf(!hasDb)(
  "Microsoft 365 connections (simulated Microsoft)",
  () => {
    let tdb: Awaited<ReturnType<typeof createTestDb>>;
    let ms: Awaited<ReturnType<typeof fakeMicrosoft>>;
    const clock = { t: new Date("2026-12-23T15:00:00Z") };
    let d: MsDeps;
    const depsWith = (extra: Record<string, string> = {}): MsDeps => ({
      db: tdb.db,
      settings: parseMsSettings(env(extra)).settings,
      fetch: (u, i) => ms.fetch(u, i),
      now: () => clock.t,
    });
    /** Run a started flow through simulated Microsoft and the callback, in "this" browser. */
    const cookieOf = (f: { cookie: { name: string; value: string } }) => ({
      [f.cookie.name]: f.cookie.value,
    });

    beforeAll(async () => {
      tdb = await createTestDb();
      ms = await fakeMicrosoft();
      clearKeyCache();
      d = depsWith();
    }, 120000);
    afterAll(async () => {
      await tdb?.drop();
    });

    it("personal: PKCE S256 + OIDC with the exact scopes; verified account; token stored encrypted only", async () => {
      const f = await startPersonal(d, A);
      const u = new URL(f.url);
      expect(`${u.origin}${u.pathname}`).toBe(
        `${LOGIN}/organizations/oauth2/v2.0/authorize`,
      );
      expect(u.searchParams.get("scope")).toBe(
        "openid profile email offline_access User.Read Mail.Read",
      );
      expect(u.searchParams.get("code_challenge_method")).toBe("S256");
      expect(u.searchParams.get("redirect_uri")).toBe(
        "https://tm.test/microsoft/approved",
      );
      expect(u.searchParams.get("nonce")).toBeTruthy();
      const q = ms.approve(f.url, alice);
      const o = await completeCallback(d, q, cookieOf(f), A);
      expect(o).toMatchObject({ ok: true, code: "personal_connected" });
      const mb = await tdb.raw(
        `SELECT id, kind, owner, object_id, tenant_id, address, status FROM ms_mailboxes`,
      );
      expect(mb).toEqual([
        expect.objectContaining({
          kind: "personal",
          owner: A.id,
          object_id: alice.oid,
          tenant_id: T1,
          address: alice.upn,
          status: "active",
        }),
      ]);
      const tok = await tdb.raw(`SELECT ciphertext, version FROM ms_tokens`);
      const rt = ms.refreshTokens();
      expect(rt).toHaveLength(1);
      expect(String(tok[0].ciphertext)).not.toContain(rt[0]);
      // Nothing secret in the status payload or the activity log.
      const st = JSON.stringify(await msStatus(d, A));
      expect(st).not.toContain(rt[0]);
      expect(st).not.toContain("test-secret");
      expect(st).not.toContain(String(tok[0].ciphertext));
      const act = JSON.stringify(await tdb.raw(`SELECT * FROM ms_activity`));
      expect(act).not.toMatch(/rt-|at-\d|code-\d|test-secret/);
      // Replay of the same response is refused.
      expect(await completeCallback(d, q, cookieOf(f), A)).toMatchObject({
        ok: false,
        code: "replayed",
      });
    });

    it("refuses wrong browser, expired flows, a different app user, denial, consent-required and bad signatures", async () => {
      const f1 = await startPersonal(d, A);
      const q1 = ms.approve(f1.url, alice);
      expect(await completeCallback(d, q1, {}, A)).toMatchObject({
        code: "wrong_browser",
      });
      expect(
        await completeCallback(d, q1, { [f1.cookie.name]: "forged" }, A),
      ).toMatchObject({ code: "wrong_browser" });
      // The real browser can still finish (the wrong-browser attempt did not consume it).
      expect(await completeCallback(d, q1, cookieOf(f1), A)).toMatchObject({
        ok: true,
      });

      const f2 = await startPersonal(d, A);
      const q2 = ms.approve(f2.url, alice);
      clock.t = new Date(clock.t.getTime() + 16 * 60000);
      expect(await completeCallback(d, q2, cookieOf(f2), A)).toMatchObject({
        code: "expired",
      });
      clock.t = new Date("2026-12-23T16:00:00Z");

      const f3 = await startPersonal(d, A);
      expect(
        await completeCallback(d, ms.approve(f3.url, alice), cookieOf(f3), C),
      ).toMatchObject({ code: "wrong_user" });

      const f4 = await startPersonal(d, A);
      const denied = new URLSearchParams({
        state: new URL(f4.url).searchParams.get("state") ?? "",
        error: "access_denied",
        error_description: "secret trace 123",
      });
      const o4 = await completeCallback(d, denied, cookieOf(f4), A);
      expect(o4).toMatchObject({ code: "denied" });
      expect(o4.message).not.toMatch(/trace/);

      const f5 = await startPersonal(d, A);
      ms.failNextToken({ error: "invalid_grant", error_codes: [65001] });
      const o5 = await completeCallback(
        d,
        ms.approve(f5.url, alice),
        cookieOf(f5),
        A,
      );
      expect(o5).toMatchObject({ code: "consent_required" });
      expect(o5.message).toMatch(/delegated approval link/);

      const f6 = await startPersonal(d, A);
      ms.useBadSignature(true);
      const o6 = await completeCallback(
        d,
        ms.approve(f6.url, alice),
        cookieOf(f6),
        A,
      );
      ms.useBadSignature(false);
      expect(o6).toMatchObject({ code: "sign_in_failed" });
      expect(o6.message).toMatch(/could not be verified/);
      expect(
        await completeCallback(d, new URLSearchParams(), {}, A),
      ).toMatchObject({ code: "missing_state" });
      expect(
        await completeCallback(
          d,
          new URLSearchParams({ state: "nope" }),
          {},
          A,
        ),
      ).toMatchObject({ code: "unknown_flow" });
      // Still exactly one mailbox for Alice (reconnect reused it).
      expect(
        await tdb.raw(`SELECT id FROM ms_mailboxes WHERE kind = 'personal'`),
      ).toHaveLength(1);
    });

    it("rotates refresh tokens atomically; revocation marks Reconnect required and pauses attempts", async () => {
      const [{ id }] = await tdb.raw(
        `SELECT id FROM ms_mailboxes WHERE owner = $1`,
        [A.id],
      );
      const mid = Number(id);
      const before = await tdb.raw(
        `SELECT version, ciphertext FROM ms_tokens WHERE mailbox_id = $1`,
        [mid],
      );
      const t = await delegatedAccessToken(d, mid);
      expect(t).toMatch(/^at-/);
      const after = await tdb.raw(
        `SELECT version, ciphertext FROM ms_tokens WHERE mailbox_id = $1`,
        [mid],
      );
      expect(Number(after[0].version)).toBe(Number(before[0].version) + 1);
      expect(after[0].ciphertext).not.toBe(before[0].ciphertext);
      // The stored (rotated) token is the one that works next time.
      await delegatedAccessToken(d, mid);
      expect(await checkMailbox(d, A, mid)).toEqual({ ok: true, error: null });
      ms.revokeAll();
      const r = await checkMailbox(d, A, mid);
      expect(r.ok).toBe(false);
      const [mb] = await tdb.raw(
        `SELECT status, last_error FROM ms_mailboxes WHERE id = $1`,
        [mid],
      );
      expect(mb.status).toBe("reconnect_required");
      const calls = ms.calls.refresh;
      await expect(delegatedAccessToken(d, mid)).rejects.toThrow(/reconnected/);
      expect(ms.calls.refresh).toBe(calls); // paused: no repeated attempt
      // Reconnecting restores the same durable mailbox.
      const f = await startPersonal(d, A);
      await completeCallback(d, ms.approve(f.url, alice), cookieOf(f), A);
      const again = await tdb.raw(
        `SELECT id, status FROM ms_mailboxes WHERE owner = $1`,
        [A.id],
      );
      expect(again).toEqual([{ id: mid, status: "active" }]);
    });

    it("organization: administrators only; /.default admin consent; tenant validated; directory read in background", async () => {
      await expect(startOrgConsent(d, C)).rejects.toThrow(
        /Only email administrators/,
      );
      await expect(createInvitation(d, C, "org_consent")).rejects.toThrow(
        /Only email administrators/,
      );
      const f = await startOrgConsent(d, B);
      const u = new URL(f.url);
      expect(`${u.origin}${u.pathname}`).toBe(
        `${LOGIN}/organizations/v2.0/adminconsent`,
      );
      expect(u.searchParams.get("scope")).toBe(
        "https://graph.microsoft.com/.default",
      );
      // A forged tenant in the redirect (no consent there) is not accepted.
      const forged = new URLSearchParams({
        admin_consent: "True",
        tenant: T2,
        state: u.searchParams.get("state") ?? "",
      });
      expect(await completeCallback(d, forged, cookieOf(f), B)).toMatchObject({
        ok: false,
        code: "sign_in_failed",
      });
      expect(await tdb.raw(`SELECT * FROM ms_org_connections`)).toHaveLength(0);
      const f2 = await startOrgConsent(d, B);
      expect(
        await completeCallback(d, ms.adminConsent(f2.url, T1), cookieOf(f2), B),
      ).toMatchObject({ ok: true, code: "org_connected" });
      ms.setUsers(T1, [
        {
          id: alice.oid,
          displayName: "Alice Ng",
          mail: "alice@contoso.test",
          userPrincipalName: alice.upn,
          accountEnabled: true,
        },
        {
          id: bob.oid,
          displayName: "Bob Ray",
          mail: "bob@contoso.test",
          userPrincipalName: bob.upn,
          accountEnabled: true,
        },
        {
          id: "f0f0f0f0-0000-4000-8000-0000000000f0",
          displayName: "Front Desk",
          mail: "frontdesk@contoso.test",
          userPrincipalName: "frontdesk@contoso.test",
          accountEnabled: true,
        },
      ]);
      expect(await refreshDirectory(d)).toEqual({ people: 3 }); // two Graph pages
      expect(await searchDirectory(d, B, "front")).toHaveLength(1);
      await expect(searchDirectory(d, C, "front")).rejects.toThrow(
        /Only email administrators/,
      );
      await expect(
        addOrgMailbox(d, C, "f0f0f0f0-0000-4000-8000-0000000000f0"),
      ).rejects.toThrow(/Only email administrators/);
      await expect(
        addOrgMailbox(d, B, "00000000-0000-4000-8000-000000000999"),
      ).rejects.toThrow(/not in the stored directory/);
      const id = await addOrgMailbox(
        d,
        B,
        "F0F0F0F0-0000-4000-8000-0000000000F0",
      );
      const [mb] = await tdb.raw(
        `SELECT address, display_name, kind FROM ms_mailboxes WHERE id = $1`,
        [id],
      );
      expect(mb).toEqual({
        address: "frontdesk@contoso.test",
        display_name: "Front Desk",
        kind: "organization",
      });
      expect(await checkMailbox(d, B, id)).toEqual({ ok: true, error: null });
      await expect(checkMailbox(d, C, id)).rejects.toThrow(
        /Only email administrators/,
      );
      const job = await tdb.raw(
        `SELECT status, detail FROM ms_jobs WHERE key = 'directory'`,
      );
      expect(job[0]).toMatchObject({ status: "ok", detail: { people: 3 } });
    });

    it("private mailbox isolation across lists, counts, search and lookups; admins see status only", async () => {
      // Alice's own Microsoft account also chosen as an organization mailbox: a separate row, never a conversion.
      const orgAlice = await addOrgMailbox(d, B, alice.oid);
      const rows = await tdb.raw(
        `SELECT id, kind, owner FROM ms_mailboxes WHERE object_id = $1 ORDER BY id`,
        [alice.oid],
      );
      expect(rows.map((r) => r.kind)).toEqual(["personal", "organization"]);
      const personalId = Number(rows[0].id);
      const [front] = await tdb.raw(
        `SELECT id FROM ms_mailboxes WHERE address = 'frontdesk@contoso.test'`,
      );
      await tdb.raw(
        `INSERT INTO ms_messages (mailbox_id, graph_id, subject, from_address, received_at, body_preview) VALUES
       ($1, 'p1', 'Private lab result', 'lab@x.test', '2026-12-20', 'confidential'),
       ($2, 'o1', 'Front desk schedule', 'desk@x.test', '2026-12-21', 'schedule'),
       ($3, 'o2', 'Org copy', 'x@x.test', '2026-12-22', 'org')`,
        [personalId, Number(front.id), orgAlice],
      );
      const [priv] = await tdb.raw(
        `SELECT id FROM ms_messages WHERE graph_id = 'p1'`,
      );
      // Owner sees personal + shared.
      expect(await countMessages(d, A)).toBe(3);
      // Administrator (not the owner) and another user see only shared mailboxes.
      for (const who of [B, C]) {
        expect(await countMessages(d, who)).toBe(2);
        expect(
          (await listMessages(d, who)).map((m) => m.subject),
        ).not.toContain("Private lab result");
        expect(await searchMessages(d, who, "lab")).toEqual([]);
        expect(await getMessage(d, who, Number(priv.id))).toBeNull();
      }
      expect((await getMessage(d, A, Number(priv.id)))?.subject).toBe(
        "Private lab result",
      );
      expect(await tdb.raw(`SELECT actor, action FROM ms_read_audit`)).toEqual([
        { actor: A.id, action: "read" },
      ]);
      // Open-access (no identity) sees nothing.
      expect(await countMessages(d, { id: null })).toBe(0);
      // Admin status: personal metadata visible, no message content.
      const st = await msStatus(d, B);
      expect(st.personalMailboxes.map((m) => m.owner)).toContain(A.id);
      expect(JSON.stringify(st)).not.toContain("Private lab result");
      expect((await msStatus(d, C)).personalMailboxes).toEqual([]);
      // A non-owner, non-admin cannot disconnect; the admin can (metadata action only).
      await expect(disconnectPersonal(d, C, personalId)).rejects.toThrow(
        /only disconnect your own/,
      );
      await disconnectPersonal(d, B, personalId);
      expect(
        await tdb.raw(`SELECT * FROM ms_tokens WHERE mailbox_id = $1`, [
          personalId,
        ]),
      ).toEqual([]);
      expect(await countMessages(d, B)).toBe(2);
      // Another app user connecting the same Microsoft account gets a new mailbox; history stays with Alice.
      const f = await startPersonal(d, C);
      await completeCallback(d, ms.approve(f.url, alice), cookieOf(f), C);
      const carol = await tdb.raw(
        `SELECT id FROM ms_mailboxes WHERE owner = $1`,
        [C.id],
      );
      expect(Number(carol[0].id)).not.toBe(personalId);
      expect(await searchMessages(d, C, "lab")).toEqual([]);
      expect(await countMessages(d, A)).toBe(3);
      // Removing a shared mailbox hides it from everyone.
      await removeOrgMailbox(d, B, orgAlice);
      expect(await countMessages(d, C)).toBe(1);
    });

    it("approval links: seven-day, one-use; org link connects the organization, delegated link connects nothing", async () => {
      // Delegated approval: any signed-in user can create it.
      const del = await createInvitation(d, C, "delegated_approval");
      const token = del.url.split("/microsoft/connect/")[1];
      expect(del.url).toMatch(/^https:\/\/tm\.test\/microsoft\/connect\//);
      expect(await readInvitation(d, token)).toMatchObject({ ok: true });
      const started = await startFromInvitation(d, token);
      if (!("url" in started)) throw new Error("not started");
      const u = new URL(started.url);
      expect(u.pathname).toBe("/organizations/oauth2/v2.0/authorize");
      expect(u.searchParams.get("prompt")).toBe("admin_consent");
      expect(u.searchParams.get("scope")).toBe(
        "openid profile email offline_access User.Read Mail.Read",
      );
      expect(u.searchParams.get("scope")).not.toContain(".default");
      const before = await tdb.raw(
        `SELECT COUNT(*)::int AS n FROM ms_mailboxes`,
      );
      const tokensBefore = await tdb.raw(
        `SELECT COUNT(*)::int AS n FROM ms_tokens`,
      );
      const itAdmin: Account = { ...bob, name: "IT Admin" };
      const o = await completeCallback(
        d,
        ms.approve(started.url, itAdmin),
        cookieOf(started),
        { id: null },
      );
      expect(o).toMatchObject({ ok: true, code: "delegated_approved" });
      expect(
        await tdb.raw(`SELECT COUNT(*)::int AS n FROM ms_mailboxes`),
      ).toEqual(before);
      expect(await tdb.raw(`SELECT COUNT(*)::int AS n FROM ms_tokens`)).toEqual(
        tokensBefore,
      );
      expect(await readInvitation(d, token)).toEqual({
        ok: false,
        reason: "used",
      });
      expect(await startFromInvitation(d, token)).toEqual({
        ok: false,
        reason: "used",
      });

      // Organization link: created by an administrator, completed by IT without an app session.
      await disconnectOrg(d, B);
      const org = await createInvitation(d, B, "org_consent");
      const ot = org.url.split("/microsoft/connect/")[1];
      const s2 = await startFromInvitation(d, ot);
      if (!("url" in s2)) throw new Error("not started");
      expect(new URL(s2.url).pathname).toBe("/organizations/v2.0/adminconsent");
      // Two flows from the same link: only the first completion is accepted.
      const s3 = await startFromInvitation(d, ot);
      if (!("url" in s3)) throw new Error("not started");
      expect(
        await completeCallback(d, ms.adminConsent(s2.url, T1), cookieOf(s2), {
          id: null,
        }),
      ).toMatchObject({ ok: true, code: "org_connected" });
      expect(
        await completeCallback(d, ms.adminConsent(s3.url, T1), cookieOf(s3), {
          id: null,
        }),
      ).toMatchObject({ ok: false, code: "invitation_invalid" });
      expect(
        await tdb.raw(
          `SELECT connected_by FROM ms_org_connections WHERE status = 'connected'`,
        ),
      ).toEqual([{ connected_by: "approval link" }]);

      // Expiry after seven days.
      const old = await createInvitation(d, C, "delegated_approval");
      clock.t = new Date(clock.t.getTime() + 7 * 86400000 + 1000);
      expect(await readInvitation(d, old.url.split("/connect/")[1])).toEqual({
        ok: false,
        reason: "expired",
      });
      expect(await readInvitation(d, "x".repeat(43))).toEqual({
        ok: false,
        reason: "unknown",
      });
      clock.t = new Date("2026-12-23T16:00:00Z");
    });

    it("MS_TENANT_ID pins the tenant: authority, wrong-tenant accounts and consents refused, no switching", async () => {
      const p = depsWith({ MS_TENANT_ID: T1 });
      const f = await startPersonal(p, A);
      expect(new URL(f.url).pathname).toBe(`/${T1}/oauth2/v2.0/authorize`);
      const o = await completeCallback(
        p,
        ms.approve(f.url, outsider),
        cookieOf(f),
        A,
      );
      expect(o).toMatchObject({ ok: false, code: "wrong_tenant" });
      expect(
        await tdb.raw(`SELECT * FROM ms_mailboxes WHERE tenant_id = $1`, [T2]),
      ).toEqual([]);
      const g = await startOrgConsent(p, B);
      expect(new URL(g.url).pathname).toBe(`/${T1}/v2.0/adminconsent`);
      const wrong = await completeCallback(
        p,
        ms.adminConsent(g.url, T2),
        cookieOf(g),
        B,
      );
      expect(wrong).toMatchObject({ ok: false, code: "wrong_tenant" });
      expect(
        await tdb.raw(
          `SELECT tenant_id FROM ms_org_connections WHERE status = 'connected'`,
        ),
      ).toEqual([{ tenant_id: T1 }]);
      const st = await msStatus(p, B);
      expect(st.capability).toMatchObject({
        canManageOrg: true,
        canSwitchOrg: false,
      });
      expect(st.settings.tenantPinned).toBe(true);
    });

    it("without Microsoft credentials everything reports Not configured", async () => {
      const off: MsDeps = { ...d, settings: parseMsSettings({}).settings };
      const st = await msStatus(off, A);
      expect(st.configured).toBe(false);
      expect(st.capability.canConnectPersonal).toBe(false);
      await expect(startPersonal(off, A)).rejects.toThrow(/Not configured/);
      await expect(
        createInvitation(off, A, "delegated_approval"),
      ).rejects.toThrow(/Not configured/);
      expect(
        await completeCallback(off, new URLSearchParams({ state: "x" }), {}, A),
      ).toMatchObject({ code: "not_configured" });
      expect(FLOW_COOKIE(5)).toBe("tm_msf_5");
    });
  },
);
