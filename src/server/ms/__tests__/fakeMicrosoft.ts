/**
 * Simulated Microsoft identity platform + Graph for tests. Issues RS256 ID
 * tokens from a local key, enforces PKCE, rotates refresh tokens, supports
 * revocation, admin-consent tenants and paged directory reads.
 */
import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";

export const LOGIN = "https://login.test";
export const GRAPH = "https://graph.test/v1.0";
export const CLIENT_ID = "11111111-2222-3333-4444-555555555555";

export type Account = {
  tid: string;
  oid: string;
  name: string;
  upn: string;
  mail?: string;
};

export async function fakeMicrosoft() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk: JWK = {
    ...(await exportJWK(publicKey)),
    kid: "k1",
    alg: "RS256",
    use: "sig",
  };
  const codes = new Map<
    string,
    { account: Account; nonce: string; challenge: string; used?: boolean }
  >();
  const refresh = new Map<string, Account>();
  const appTokens = new Map<string, string>(); // token → tenant
  const consentedTenants = new Set<string>();
  const orgNames = new Map<string, string>();
  const users = new Map<
    string,
    Array<{
      id: string;
      displayName: string;
      mail: string | null;
      userPrincipalName: string;
      accountEnabled: boolean;
    }>
  >();
  const accessTokens = new Map<string, Account>();
  const calls = { token: 0, refresh: 0, graph: 0 };
  let n = 0;
  let nextTokenError: Record<string, unknown> | null = null;
  let badSignature = false;

  const idToken = async (a: Account, nonce: string, audience = CLIENT_ID) =>
    new SignJWT({
      tid: a.tid,
      oid: a.oid,
      name: a.name,
      preferred_username: a.upn,
      nonce,
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(`${LOGIN}/${a.tid}/v2.0`)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(
        badSignature ? (await generateKeyPair("RS256")).privateKey : privateKey,
      );

  const issue = (a: Account) => {
    const access = `at-${++n}`;
    const rt = `rt-${n}-${a.oid.slice(0, 4)}`;
    accessTokens.set(access, a);
    refresh.set(rt, a);
    return { access, rt };
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const keys = /^\/([^/]+)\/discovery\/v2\.0\/keys$/.exec(u.pathname);
    if (url.startsWith(LOGIN) && keys) return json(200, { keys: [jwk] });
    const tok = /^\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(u.pathname);
    if (url.startsWith(LOGIN) && tok && init?.method === "POST") {
      calls.token++;
      const f = new URLSearchParams(String(init.body));
      if (
        f.get("client_id") !== CLIENT_ID ||
        f.get("client_secret") !== "test-secret"
      )
        return json(401, { error: "invalid_client" });
      if (nextTokenError) {
        const e = nextTokenError;
        nextTokenError = null;
        return json(400, e);
      }
      const g = f.get("grant_type");
      if (g === "authorization_code") {
        const c = codes.get(f.get("code") ?? "");
        if (!c || c.used) return json(400, { error: "invalid_grant" });
        const v = f.get("code_verifier") ?? "";
        if (createHash("sha256").update(v).digest("base64url") !== c.challenge)
          return json(400, {
            error: "invalid_grant",
            error_description: "PKCE mismatch",
          });
        c.used = true;
        const t = issue(c.account);
        return json(200, {
          access_token: t.access,
          refresh_token: t.rt,
          id_token: await idToken(c.account, c.nonce),
        });
      }
      if (g === "refresh_token") {
        calls.refresh++;
        const old = f.get("refresh_token") ?? "";
        const a = refresh.get(old);
        if (!a)
          return json(400, { error: "invalid_grant", error_codes: [70000] });
        refresh.delete(old); // rotation: the previous token stops working
        const t = issue(a);
        return json(200, { access_token: t.access, refresh_token: t.rt });
      }
      if (g === "client_credentials") {
        const tenant = tok[1];
        if (!consentedTenants.has(tenant))
          return json(400, { error: "unauthorized_client" });
        const at = `app-${tenant}-${++n}`;
        appTokens.set(at, tenant);
        return json(200, { access_token: at });
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (url.startsWith(GRAPH)) {
      calls.graph++;
      const bearer =
        new Headers(init?.headers).get("authorization")?.slice(7) ?? "";
      const path = url.slice(GRAPH.length);
      const delegated = accessTokens.get(bearer);
      const tenant = appTokens.get(bearer);
      if (path.startsWith("/me")) {
        if (!delegated)
          return json(401, { error: { code: "InvalidAuthenticationToken" } });
        return json(200, {
          id: delegated.oid,
          mail: delegated.mail ?? delegated.upn,
          userPrincipalName: delegated.upn,
          displayName: delegated.name,
        });
      }
      if (!tenant) return json(401, {});
      if (path.startsWith("/organization"))
        return json(200, {
          value: [{ id: tenant, displayName: orgNames.get(tenant) ?? "Org" }],
        });
      if (path.startsWith("/users/")) {
        const id = decodeURIComponent(path.slice(7).split("?")[0]);
        const p = (users.get(tenant) ?? []).find((x) => x.id === id);
        return p ? json(200, p) : json(404, {});
      }
      if (path.startsWith("/users")) {
        const all = users.get(tenant) ?? [];
        const skip = Number(u.searchParams.get("$skiptoken") ?? 0);
        const page = all.slice(skip, skip + 2);
        return json(200, {
          value: page,
          ...(skip + 2 < all.length
            ? { "@odata.nextLink": `${GRAPH}/users?$skiptoken=${skip + 2}` }
            : {}),
        });
      }
      return json(404, {});
    }
    return json(404, { error: "unknown endpoint" });
  };

  return {
    fetch,
    calls,
    /** Simulate the user signing in at Microsoft for an authorize URL; returns the callback query. */
    approve(authorizeUrl: string, account: Account) {
      const a = new URL(authorizeUrl);
      const code = `code-${++n}`;
      codes.set(code, {
        account,
        nonce: a.searchParams.get("nonce") ?? "",
        challenge: a.searchParams.get("code_challenge") ?? "",
      });
      return new URLSearchParams({
        code,
        state: a.searchParams.get("state") ?? "",
      });
    },
    /** Simulate tenant admin consent for /adminconsent; returns the callback query. */
    adminConsent(consentUrl: string, tenant: string, name = "Contoso Dental") {
      consentedTenants.add(tenant);
      orgNames.set(tenant, name);
      const a = new URL(consentUrl);
      return new URLSearchParams({
        admin_consent: "True",
        tenant,
        state: a.searchParams.get("state") ?? "",
      });
    },
    setUsers(
      tenant: string,
      list: Array<{
        id: string;
        displayName: string;
        mail: string | null;
        userPrincipalName: string;
        accountEnabled: boolean;
      }>,
    ) {
      users.set(tenant, list);
    },
    revokeAll() {
      refresh.clear();
    },
    failNextToken(e: Record<string, unknown>) {
      nextTokenError = e;
    },
    useBadSignature(v: boolean) {
      badSignature = v;
    },
    refreshTokens: () => [...refresh.keys()],
  };
}
