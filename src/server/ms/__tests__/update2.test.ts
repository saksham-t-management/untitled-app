// @vitest-environment node
/**
 * Update 2 regressions: customer-specific delegated approval links, and
 * token storage encryption independent of the Microsoft client secret.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseMsSettings } from "@/lib/msSettings";
import {
  decryptToken,
  encryptLegacyV1,
  keyRingOf,
  parseStorageKey,
} from "@/server/ms/crypto";
import {
  APPROVAL_SCOPE,
  clearKeyCache,
  customerAdminConsentUrl,
  type MsDeps,
} from "@/server/ms/identity";
import { syncMailbox } from "@/server/ms/mail";
import {
  completeCallback,
  createInvitation,
  delegatedAccessToken,
  FLOW_MINUTES,
  msStatus,
  readInvitation,
  startFromInvitation,
  startPersonal,
  type Who,
} from "@/server/ms/service";
import { upgradeTokenEncryption } from "@/server/ms/tokenUpgrade";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";
import {
  type Account,
  CLIENT_ID,
  CUSTOMER_TENANT,
  fakeMicrosoft,
  GRAPH,
  LOGIN,
  TEST_KEY,
  TEST_KEY_2,
} from "@/server/ms/__tests__/fakeMicrosoft";

const OTHER_TENANT = "bbbbbbbb-0000-4000-8000-000000000002";
const alice: Account = {
  tid: CUSTOMER_TENANT,
  oid: "a11ce000-0000-4000-8000-00000000000a",
  name: "Alice Ng",
  upn: "alice@contoso.test",
};
const bob: Account = {
  tid: CUSTOMER_TENANT,
  oid: "b0b00000-0000-4000-8000-00000000000b",
  name: "Bob Ray",
  upn: "bob@contoso.test",
};
const A: Who = { id: "alice@practice.test" };
const C: Who = { id: "carol@practice.test" };
const ADMIN: Who = { id: "admin@practice.test" };

const env = (extra: Record<string, string> = {}) => ({
  PUBLIC_URL: "https://tm.test",
  MS_CLIENT_ID: CLIENT_ID,
  MS_CLIENT_SECRET: "test-secret",
  MS_TOKEN_ENCRYPTION_KEY: TEST_KEY,
  MS_CUSTOMER_TENANT_ID: CUSTOMER_TENANT,
  EMAIL_ADMINS: ADMIN.id ?? "",
  MS_LOGIN_URL: LOGIN,
  MS_GRAPH_URL: GRAPH,
  ...extra,
});

describe("Update 2 settings and URLs", () => {
  it("MS_CUSTOMER_TENANT_ID is validated and normalized; missing/invalid disables links only", () => {
    const ok = parseMsSettings(
      env({ MS_CUSTOMER_TENANT_ID: ` {${CUSTOMER_TENANT.toUpperCase()}} ` }),
    );
    expect(ok.settings.customerTenantId).toBe(CUSTOMER_TENANT);
    expect(ok.settings.approvalLinkReason).toBeNull();
    const missing = parseMsSettings(env({ MS_CUSTOMER_TENANT_ID: "" }));
    expect(missing.settings.configured).toBe(true); // personal connection continues
    expect(missing.settings.customerTenantId).toBeNull();
    expect(missing.settings.approvalLinkReason).toMatch(
      /set MS_CUSTOMER_TENANT_ID/,
    );
    const bad = parseMsSettings(env({ MS_CUSTOMER_TENANT_ID: "contoso.com" }));
    expect(bad.settings.configured).toBe(true);
    expect(bad.settings.customerTenantId).toBeNull();
    expect(bad.settings.approvalLinkReason).toMatch(/not a valid tenant/);
    expect(bad.warnings.join(" ")).toMatch(/MS_CUSTOMER_TENANT_ID/);
    // Never a generic organizations/common destination.
    expect(() => customerAdminConsentUrl(bad.settings, "s")).toThrow(
      /disabled/,
    );
  });

  it("the storage key is required, validated and independent of the client secret", () => {
    const none = parseMsSettings(env({ MS_TOKEN_ENCRYPTION_KEY: "" }));
    expect(none.settings.configured).toBe(false);
    expect(none.settings.reason).toMatch(/MS_TOKEN_ENCRYPTION_KEY/);
    const bad = parseMsSettings(env({ MS_TOKEN_ENCRYPTION_KEY: "short" }));
    expect(bad.settings.configured).toBe(false);
    expect(bad.errors.join(" ")).toMatch(/openssl rand -base64 32/);
    expect(
      parseMsSettings(env({ MS_TOKEN_ENCRYPTION_KEY: "ab".repeat(32) }))
        .settings.configured,
    ).toBe(true);
    const k1 = parseStorageKey(TEST_KEY);
    const k2 = parseStorageKey(TEST_KEY);
    expect(k1?.id).toBe(k2?.id);
    expect(k1?.id).not.toBe(parseStorageKey(TEST_KEY_2)?.id);
    const a = keyRingOf(parseMsSettings(env()).settings).current?.id;
    const b = keyRingOf(
      parseMsSettings(env({ MS_CLIENT_SECRET: "rotated" })).settings,
    ).current?.id;
    expect(a).toBe(b);
  });

  it("admin-consent URL: customer tenant path and only named delegated scopes", () => {
    const u = new URL(
      customerAdminConsentUrl(parseMsSettings(env()).settings, "st"),
    );
    expect(`${u.origin}${u.pathname}`).toBe(
      `${LOGIN}/${CUSTOMER_TENANT}/v2.0/adminconsent`,
    );
    expect(u.searchParams.get("scope")).toBe(
      "openid profile email offline_access https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.Read",
    );
    expect(APPROVAL_SCOPE).not.toMatch(/\.default|Send|Write|ReadBasic\.All/);
    expect(u.searchParams.get("redirect_uri")).toBe(
      "https://tm.test/microsoft/approved",
    );
    expect(u.searchParams.get("client_id")).toBe(CLIENT_ID);
  });
});

describe.skipIf(!hasDb)("Update 2 (simulated Microsoft)", () => {
  let tdb: Awaited<ReturnType<typeof createTestDb>>;
  let ms: Awaited<ReturnType<typeof fakeMicrosoft>>;
  const clock = { t: new Date("2026-12-23T15:00:00Z") };
  const upstream: string[] = [];
  const deps = (extra: Record<string, string> = {}): MsDeps => ({
    db: tdb.db,
    settings: parseMsSettings(env(extra)).settings,
    fetch: (u, i) => {
      upstream.push(u);
      return ms.fetch(u, i);
    },
    now: () => clock.t,
    sleep: async () => {},
  });
  let d: MsDeps;
  const cookieOf = (f: { cookie: { name: string; value: string } }) => ({
    [f.cookie.name]: f.cookie.value,
  });
  const tokenOf = (url: string) => url.split("/microsoft/connect/")[1];
  const n = async (q: string, p: unknown[] = []) =>
    Number((await tdb.raw(q, p))[0].n);
  const connect = async (dd: MsDeps, who: Who, acct: Account) => {
    const f = await startPersonal(dd, who);
    return completeCallback(dd, ms.approve(f.url, acct), cookieOf(f), who);
  };
  const mailboxOf = async (who: Who) =>
    Number(
      (
        await tdb.raw(`SELECT id FROM ms_mailboxes WHERE owner = $1`, [who.id])
      )[0].id,
    );

  beforeAll(async () => {
    tdb = await createTestDb();
    ms = await fakeMicrosoft();
    clearKeyCache();
    d = deps();
  }, 120000);
  afterAll(async () => {
    await tdb?.drop();
  });

  it("links are disabled without a valid customer tenant (no generic fallback)", async () => {
    for (const v of ["", "not-a-guid"]) {
      const off = deps({ MS_CUSTOMER_TENANT_ID: v });
      await expect(
        createInvitation(off, C, "delegated_approval"),
      ).rejects.toThrow(/MS_CUSTOMER_TENANT_ID/);
      expect((await msStatus(off, C)).capability.canCreateDelegatedLink).toBe(
        false,
      );
    }
    expect(await n(`SELECT COUNT(*) AS n FROM ms_invitations`)).toBe(0);
    // A link created while configured cannot be opened once the tenant is removed.
    const link = await createInvitation(d, C, "delegated_approval");
    const off = deps({ MS_CUSTOMER_TENANT_ID: "" });
    expect(await readInvitation(off, tokenOf(link.url))).toEqual({
      ok: false,
      reason: "disabled",
    });
    expect(await startFromInvitation(off, tokenOf(link.url))).toEqual({
      ok: false,
      reason: "disabled",
    });
  });

  it("any app user creates a 7-day one-use link stored as a hash; a new link replaces the old", async () => {
    const first = await createInvitation(d, C, "delegated_approval");
    const t1 = tokenOf(first.url);
    expect(t1).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(Date.parse(first.expiresAt) - clock.t.getTime()).toBe(7 * 86400000);
    const stored = JSON.stringify(
      await tdb.raw(`SELECT * FROM ms_invitations`),
    );
    expect(stored).not.toContain(t1);
    const second = await createInvitation(d, A, "delegated_approval");
    expect(await readInvitation(d, t1)).toEqual({
      ok: false,
      reason: "replaced",
    });
    expect(await readInvitation(d, tokenOf(second.url))).toMatchObject({
      ok: true,
    });
    expect(
      await n(
        `SELECT COUNT(*) AS n FROM ms_invitations WHERE used_at IS NULL AND revoked_at IS NULL`,
      ),
    ).toBe(1);
  });

  it("correct tenant: browser-bound 15-minute flow; approval recorded atomically; nothing connected", async () => {
    const link = await createInvitation(d, C, "delegated_approval");
    const before = upstream.length;
    const f = await startFromInvitation(d, tokenOf(link.url));
    if (!("url" in f)) throw new Error("not started");
    expect(new URL(f.url).pathname).toBe(
      `/${CUSTOMER_TENANT}/v2.0/adminconsent`,
    );
    expect(f.cookie.maxAge).toBe(FLOW_MINUTES * 60);
    const [flow] = await tdb.raw(
      `SELECT kind, code_verifier, nonce, extract(epoch from expires_at - created_at)::int AS secs FROM ms_oauth_flows ORDER BY id DESC LIMIT 1`,
    );
    expect(flow).toEqual({
      kind: "delegated_approval",
      code_verifier: null,
      nonce: null,
      secs: 900,
    });
    const q = ms.adminConsent(f.url, CUSTOMER_TENANT.toUpperCase());
    const o = await completeCallback(d, q, cookieOf(f), { id: null });
    expect(o).toMatchObject({ ok: true, code: "delegated_approved" });
    expect(o.message).toMatch(/connected no mailbox/);
    // Consumed and recorded; no mailbox, token, organization or Microsoft request.
    expect(await readInvitation(d, tokenOf(link.url))).toEqual({
      ok: false,
      reason: "used",
    });
    expect(
      await tdb.raw(
        `SELECT used_tenant FROM ms_invitations WHERE used_at IS NOT NULL`,
      ),
    ).toEqual([{ used_tenant: CUSTOMER_TENANT }]);
    expect(
      await n(
        `SELECT COUNT(*) AS n FROM ms_activity WHERE event = 'delegated_approved'`,
      ),
    ).toBe(1);
    expect(await n(`SELECT COUNT(*) AS n FROM ms_mailboxes`)).toBe(0);
    expect(await n(`SELECT COUNT(*) AS n FROM ms_tokens`)).toBe(0);
    expect(await n(`SELECT COUNT(*) AS n FROM ms_org_connections`)).toBe(0);
    expect(upstream.length).toBe(before);
    // Replay of the same return.
    expect(
      await completeCallback(d, q, cookieOf(f), { id: null }),
    ).toMatchObject({ ok: false, code: "replayed" });
  });

  it("missing, malformed and different tenants are rejected and logged sanitized; denial is clear", async () => {
    const cases: Array<[string | null, RegExp]> = [
      [null, /^missing tenant$/],
      ["<script>x</script>", /^malformed tenant$/],
      [OTHER_TENANT, new RegExp(`^different tenant ${OTHER_TENANT}$`)],
    ];
    const link = await createInvitation(d, C, "delegated_approval");
    for (const [tenant, detail] of cases) {
      const f = await startFromInvitation(d, tokenOf(link.url));
      if (!("url" in f)) throw new Error("not started");
      const q = new URLSearchParams({
        admin_consent: "True",
        state: new URL(f.url).searchParams.get("state") ?? "",
      });
      if (tenant !== null) q.set("tenant", tenant);
      expect(
        await completeCallback(d, q, cookieOf(f), { id: null }),
      ).toMatchObject({ ok: false, code: "wrong_tenant" });
      const [ev] = await tdb.raw(
        `SELECT detail FROM ms_activity WHERE event = 'approval_tenant_mismatch' ORDER BY id DESC LIMIT 1`,
      );
      expect(String(ev.detail)).toMatch(detail);
    }
    expect(
      JSON.stringify(await tdb.raw(`SELECT * FROM ms_activity`)),
    ).not.toContain("script");
    // The link is still usable: mismatches consume only their own flow.
    expect(await readInvitation(d, tokenOf(link.url))).toMatchObject({
      ok: true,
    });
    // Declined / cancelled, and a return without admin_consent=True.
    for (const q of [
      { error: "access_denied", error_description: "cancelled" } as Record<
        string,
        string
      >,
      { tenant: CUSTOMER_TENANT },
    ]) {
      const f = await startFromInvitation(d, tokenOf(link.url));
      if (!("url" in f)) throw new Error("not started");
      const r = await completeCallback(
        d,
        new URLSearchParams({
          ...q,
          state: new URL(f.url).searchParams.get("state") ?? "",
        }),
        cookieOf(f),
        { id: null },
      );
      expect(r).toMatchObject({ ok: false, code: "denied" });
    }
    expect(await n(`SELECT COUNT(*) AS n FROM ms_mailboxes`)).toBe(0);
  });

  it("wrong browser, expired and replayed approval flows are refused", async () => {
    const link = await createInvitation(d, C, "delegated_approval");
    const f = await startFromInvitation(d, tokenOf(link.url));
    if (!("url" in f)) throw new Error("not started");
    const q = ms.adminConsent(f.url, CUSTOMER_TENANT);
    expect(
      await completeCallback(d, q, { [f.cookie.name]: "forged" }, { id: null }),
    ).toMatchObject({ code: "wrong_browser" });
    expect(await completeCallback(d, q, {}, { id: null })).toMatchObject({
      code: "wrong_browser",
    });
    clock.t = new Date(clock.t.getTime() + (FLOW_MINUTES + 1) * 60000);
    expect(
      await completeCallback(d, q, cookieOf(f), { id: null }),
    ).toMatchObject({ code: "expired" });
    expect(
      await completeCallback(d, q, cookieOf(f), { id: null }),
    ).toMatchObject({ code: "replayed" });
    clock.t = new Date("2026-12-23T15:00:00Z");
    expect(await readInvitation(d, tokenOf(link.url))).toMatchObject({
      ok: true,
    });
    // An expired link (8 days) cannot be opened.
    clock.t = new Date(clock.t.getTime() + 8 * 86400000);
    expect(await startFromInvitation(d, tokenOf(link.url))).toEqual({
      ok: false,
      reason: "expired",
    });
    clock.t = new Date("2026-12-23T15:00:00Z");
  });

  it("personal connection stays owner-bound with full validation", async () => {
    const f = await startPersonal(d, A);
    expect(
      await completeCallback(d, ms.approve(f.url, alice), cookieOf(f), C),
    ).toMatchObject({ ok: false, code: "wrong_user" });
    expect(await n(`SELECT COUNT(*) AS n FROM ms_mailboxes`)).toBe(0);
    expect(await connect(d, A, alice)).toMatchObject({
      ok: true,
      code: "personal_connected",
    });
    expect(await tdb.raw(`SELECT owner, kind FROM ms_mailboxes`)).toEqual([
      { owner: A.id, kind: "personal" },
    ]);
    const [t] = await tdb.raw(`SELECT ciphertext FROM ms_tokens`);
    expect(String(t.ciphertext)).toMatch(
      new RegExp(`^v2\\.${parseStorageKey(TEST_KEY)?.id}\\.`),
    );
  });

  it("rotating MS_CLIENT_SECRET keeps stored tokens readable and refresh working", async () => {
    const box = await mailboxOf(A);
    ms.rotateClientSecret("new-client-secret");
    const rotated = deps({ MS_CLIENT_SECRET: "new-client-secret" });
    const refreshes = ms.calls.refresh;
    expect(await delegatedAccessToken(rotated, box)).toMatch(/^at-/);
    expect(ms.calls.refresh).toBe(refreshes + 1);
    expect(await syncMailbox(rotated, box)).toMatchObject({
      state: "complete",
    });
    expect(
      await tdb.raw(`SELECT status FROM ms_mailboxes WHERE id = $1`, [box]),
    ).toEqual([{ status: "active" }]);
    d = rotated;
  });

  it("legacy ciphertext upgrade: verified, compare-and-swap, resumable after interruption", async () => {
    // Bob (Carol's mailbox) connected before Update 2: v1 ciphertext keyed from the OLD client secret.
    await connect(d, C, bob);
    const box = await mailboxOf(C);
    const plain = decryptToken(
      String(
        (
          await tdb.raw(
            `SELECT ciphertext FROM ms_tokens WHERE mailbox_id = $1`,
            [box],
          )
        )[0].ciphertext,
      ),
      keyRingOf(d.settings),
    );
    const legacy = encryptLegacyV1(String(plain), "test-secret");
    await tdb.raw(
      `UPDATE ms_tokens SET ciphertext = $2 WHERE mailbox_id = $1`,
      [box, legacy],
    );
    // Secret already rotated; the old one is supplied as legacy material.
    const up = deps({
      MS_CLIENT_SECRET: "new-client-secret",
      MS_TOKEN_LEGACY_CLIENT_SECRETS: "test-secret",
    });
    await expect(
      upgradeTokenEncryption(up, {
        beforeWrite: () => {
          throw new Error("interrupted");
        },
      }),
    ).rejects.toThrow("interrupted");
    // Original untouched after the interruption.
    expect(
      (
        await tdb.raw(
          `SELECT ciphertext FROM ms_tokens WHERE mailbox_id = $1`,
          [box],
        )
      )[0].ciphertext,
    ).toBe(legacy);
    expect(await upgradeTokenEncryption(up)).toEqual({
      upgraded: 1,
      unreadable: 0,
      raced: 0,
    });
    const [row] = await tdb.raw(
      `SELECT ciphertext FROM ms_tokens WHERE mailbox_id = $1`,
      [box],
    );
    expect(String(row.ciphertext)).toMatch(/^v2\./);
    expect(decryptToken(String(row.ciphertext), keyRingOf(up.settings))).toBe(
      plain,
    );
    // Works without any legacy material now, and a re-run changes nothing.
    expect(await delegatedAccessToken(d, box)).toMatch(/^at-/);
    expect(await upgradeTokenEncryption(d)).toEqual({
      upgraded: 0,
      unreadable: 0,
      raced: 0,
    });
  });

  it("storage-key change: previous key opens and re-encrypts; old key alone then no longer needed", async () => {
    const box = await mailboxOf(A);
    const newKey = deps({
      MS_CLIENT_SECRET: "new-client-secret",
      MS_TOKEN_ENCRYPTION_KEY: TEST_KEY_2,
      MS_TOKEN_ENCRYPTION_KEYS_PREVIOUS: TEST_KEY,
    });
    const st = await msStatus(newKey, ADMIN);
    expect(st.settings.tokensPendingUpgrade).toBe(2);
    expect((await upgradeTokenEncryption(newKey)).upgraded).toBe(2);
    const only2 = deps({
      MS_CLIENT_SECRET: "new-client-secret",
      MS_TOKEN_ENCRYPTION_KEY: TEST_KEY_2,
    });
    expect(await delegatedAccessToken(only2, box)).toMatch(/^at-/);
    expect((await msStatus(only2, ADMIN)).settings.tokensPendingUpgrade).toBe(
      0,
    );
    d = only2;
  });

  it("unavailable old key: only that mailbox is Reconnect required; ciphertext kept; no repeat", async () => {
    const a = await mailboxOf(A);
    const c = await mailboxOf(C);
    const lost = encryptLegacyV1("rt-unknown", "lost-secret");
    await tdb.raw(
      `UPDATE ms_tokens SET ciphertext = $2 WHERE mailbox_id = $1`,
      [c, lost],
    );
    expect(await upgradeTokenEncryption(d)).toEqual({
      upgraded: 0,
      unreadable: 1,
      raced: 0,
    });
    expect(
      await tdb.raw(`SELECT id, status FROM ms_mailboxes ORDER BY id`),
    ).toEqual(
      [
        { id: a, status: "active" },
        { id: c, status: "reconnect_required" },
      ].sort((x, y) => x.id - y.id),
    );
    expect(
      (
        await tdb.raw(
          `SELECT ciphertext FROM ms_tokens WHERE mailbox_id = $1`,
          [c],
        )
      )[0].ciphertext,
    ).toBe(lost);
    expect(await upgradeTokenEncryption(d)).toEqual({
      upgraded: 0,
      unreadable: 0,
      raced: 0,
    });
    expect(
      await n(
        `SELECT COUNT(*) AS n FROM ms_activity WHERE event = 'token_key_unavailable'`,
      ),
    ).toBe(1);
    expect(await syncMailbox(d, a)).toMatchObject({ state: "complete" });
  });

  it("status and logs never contain keys, secrets, tokens or plaintext", async () => {
    const st = JSON.stringify(await msStatus(d, ADMIN));
    const acts = JSON.stringify(await tdb.raw(`SELECT * FROM ms_activity`));
    for (const secret of [
      TEST_KEY,
      TEST_KEY_2,
      "test-secret",
      "new-client-secret",
      ...ms.refreshTokens(),
    ]) {
      expect(st).not.toContain(secret);
      expect(acts).not.toContain(secret);
    }
    expect(JSON.parse(st).settings).toMatchObject({
      tokenKeySet: true,
      customerTenantSet: true,
    });
  });
});
