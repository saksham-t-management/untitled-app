/**
 * Microsoft identity platform and Graph calls (server-only): authorization
 * URLs with PKCE S256 and OIDC nonce, code redemption, validated ID tokens
 * (signature via the tenant's published keys, issuer, audience, nonce,
 * expiry), refresh-token rotation, client-credentials tokens and Graph reads.
 * Error messages never contain tokens, codes or the client secret.
 */
import {
  createLocalJWKSet,
  decodeJwt,
  type JSONWebKeySet,
  jwtVerify,
} from "jose";
import { MS_DELEGATED_SCOPES, type MsSettings } from "@/lib/msSettings";
import { pkceChallenge } from "@/server/ms/crypto";
import type { Db } from "@/server/sync/store";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type MsDeps = {
  db: Db;
  settings: MsSettings;
  fetch: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};
export const nowOf = (d: MsDeps) => (d.now ? d.now() : new Date());

/** Plain-language error with a stable code; safe to show and log. */
export class MsError extends Error {
  constructor(
    public code:
      | "not_configured"
      | "denied"
      | "consent_required"
      | "invalid_grant"
      | "wrong_tenant"
      | "invalid_token"
      | "account_mismatch"
      | "graph"
      | "network"
      | "forbidden"
      | "bad_request",
    message: string,
    public status?: number,
  ) {
    super(message);
    this.name = "MsError";
  }
}

const GRAPH_RESOURCE = "https://graph.microsoft.com";
export const DELEGATED_SCOPE = MS_DELEGATED_SCOPES.join(" ");
export const APP_SCOPE = `${GRAPH_RESOURCE}/.default`;

const authorityFor = (s: MsSettings) => s.tenantId ?? s.linkAuthority;

export function personalAuthorizeUrl(
  s: MsSettings,
  p: { state: string; nonce: string; verifier: string; adminConsent?: boolean },
): string {
  const u = new URL(`${s.loginUrl}/${authorityFor(s)}/oauth2/v2.0/authorize`);
  u.search = new URLSearchParams({
    client_id: s.clientId,
    response_type: "code",
    redirect_uri: s.redirectUri,
    response_mode: "query",
    scope: DELEGATED_SCOPE,
    state: p.state,
    nonce: p.nonce,
    code_challenge: pkceChallenge(p.verifier),
    code_challenge_method: "S256",
    prompt: p.adminConsent ? "admin_consent" : "select_account",
  }).toString();
  return u.toString();
}

/** Organization (application permission) admin consent: /.default only. */
export function orgConsentUrl(s: MsSettings, state: string): string {
  const u = new URL(
    `${s.loginUrl}/${s.tenantId ?? "organizations"}/v2.0/adminconsent`,
  );
  u.search = new URLSearchParams({
    client_id: s.clientId,
    scope: APP_SCOPE,
    redirect_uri: s.redirectUri,
    state,
  }).toString();
  return u.toString();
}

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  error?: string;
  error_codes?: number[];
};

async function tokenRequest(
  d: MsDeps,
  authority: string,
  form: Record<string, string>,
): Promise<TokenResponse> {
  const s = d.settings;
  let res: Response;
  try {
    res = await d.fetch(`${s.loginUrl}/${authority}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: s.clientId,
        client_secret: s.clientSecret,
        ...form,
      }).toString(),
    });
  } catch {
    throw new MsError("network", "Could not reach Microsoft sign-in.");
  }
  let body: TokenResponse;
  try {
    body = (await res.json()) as TokenResponse;
  } catch {
    throw new MsError(
      "network",
      "Microsoft sign-in returned an unreadable response.",
    );
  }
  if (!res.ok || body.error) {
    const e = body.error ?? `http_${res.status}`;
    const codes = body.error_codes ?? [];
    if (e === "invalid_grant" || e === "interaction_required")
      throw new MsError(
        codes.includes(65001) ? "consent_required" : "invalid_grant",
        codes.includes(65001)
          ? "Your organization has not approved this app yet."
          : "Microsoft no longer accepts this connection; it must be reconnected.",
        res.status,
      );
    if (e === "consent_required")
      throw new MsError(
        "consent_required",
        "Your organization has not approved this app yet.",
        res.status,
      );
    throw new MsError(
      "bad_request",
      `Microsoft sign-in refused the request (${e.replace(/[^a-z_0-9]/gi, "").slice(0, 40)}).`,
      res.status,
    );
  }
  return body;
}

export function redeemCode(
  d: MsDeps,
  code: string,
  verifier: string,
): Promise<TokenResponse> {
  return tokenRequest(d, authorityFor(d.settings), {
    grant_type: "authorization_code",
    code,
    redirect_uri: d.settings.redirectUri,
    code_verifier: verifier,
    scope: DELEGATED_SCOPE,
  });
}

export function refreshDelegated(
  d: MsDeps,
  tenantId: string,
  refreshToken: string,
): Promise<TokenResponse> {
  return tokenRequest(d, tenantId, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    scope: DELEGATED_SCOPE,
  });
}

export async function appToken(d: MsDeps, tenantId: string): Promise<string> {
  const t = await tokenRequest(d, tenantId, {
    grant_type: "client_credentials",
    scope: APP_SCOPE,
  });
  if (!t.access_token)
    throw new MsError("invalid_token", "Microsoft returned no app token.");
  return t.access_token;
}

const jwksCache = new Map<string, { at: number; set: JSONWebKeySet }>();

async function tenantKeys(d: MsDeps, tid: string): Promise<JSONWebKeySet> {
  const key = `${d.settings.loginUrl}|${tid}`;
  const hit = jwksCache.get(key);
  if (hit && Date.now() - hit.at < 3600000) return hit.set;
  const res = await d
    .fetch(`${d.settings.loginUrl}/${tid}/discovery/v2.0/keys`)
    .catch(() => null);
  if (!res?.ok)
    throw new MsError("network", "Could not load Microsoft signing keys.");
  const set = (await res.json()) as JSONWebKeySet;
  jwksCache.set(key, { at: Date.now(), set });
  return set;
}
export const clearKeyCache = () => jwksCache.clear();

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type VerifiedAccount = {
  tenantId: string;
  objectId: string;
  name: string | null;
  username: string | null;
};

/**
 * Validate the ID token: tenant-specific issuer, audience = this app, nonce,
 * expiry and signature from the tenant's published keys; enforce MS_TENANT_ID.
 */
export async function verifyIdToken(
  d: MsDeps,
  idToken: string | undefined,
  nonce: string,
): Promise<VerifiedAccount> {
  if (!idToken)
    throw new MsError("invalid_token", "Microsoft returned no identity token.");
  let tid: string;
  try {
    tid = String(decodeJwt(idToken).tid ?? "").toLowerCase();
  } catch {
    throw new MsError(
      "invalid_token",
      "Microsoft identity token is malformed.",
    );
  }
  if (!GUID.test(tid))
    throw new MsError(
      "invalid_token",
      "Microsoft identity token has no tenant.",
    );
  if (d.settings.tenantId && tid !== d.settings.tenantId)
    throw new MsError(
      "wrong_tenant",
      "That Microsoft account belongs to a different organization than the one this app is set up for.",
    );
  let payload: Record<string, unknown>;
  try {
    const r = await jwtVerify(
      idToken,
      createLocalJWKSet(await tenantKeys(d, tid)),
      {
        issuer: `${d.settings.loginUrl}/${tid}/v2.0`,
        audience: d.settings.clientId,
        currentDate: nowOf(d),
        clockTolerance: 300,
      },
    );
    payload = r.payload as Record<string, unknown>;
  } catch (e) {
    if (e instanceof MsError) throw e;
    throw new MsError(
      "invalid_token",
      "Microsoft identity token could not be verified.",
    );
  }
  if (payload.nonce !== nonce)
    throw new MsError(
      "invalid_token",
      "Sign-in response did not match this request.",
    );
  const oid = String(payload.oid ?? "");
  if (!GUID.test(oid))
    throw new MsError(
      "invalid_token",
      "Microsoft identity token has no account ID.",
    );
  return {
    tenantId: tid,
    objectId: oid.toLowerCase(),
    name: typeof payload.name === "string" ? payload.name : null,
    username:
      typeof payload.preferred_username === "string"
        ? payload.preferred_username
        : null,
  };
}

/** GET from Graph; follows nothing implicitly. */
export async function graphGet<T>(
  d: MsDeps,
  accessToken: string,
  pathOrUrl: string,
): Promise<T> {
  const base = d.settings.graphUrl;
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${base}${pathOrUrl}`;
  if (!url.startsWith(`${base}/`))
    throw new MsError(
      "graph",
      "Refusing to follow a link outside Microsoft Graph.",
    );
  let res: Response;
  try {
    res = await d.fetch(url, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
      },
    });
  } catch {
    throw new MsError("network", "Could not reach Microsoft Graph.");
  }
  if (res.status === 401 || res.status === 403)
    throw new MsError(
      "forbidden",
      "Microsoft Graph refused access (permission missing or revoked).",
      res.status,
    );
  if (!res.ok)
    throw new MsError(
      "graph",
      `Microsoft Graph error (HTTP ${res.status}).`,
      res.status,
    );
  return (await res.json()) as T;
}

/** All pages of a Graph collection (nextLink must stay inside Graph). */
export async function graphAll<T>(
  d: MsDeps,
  accessToken: string,
  path: string,
  maxPages = 200,
): Promise<T[]> {
  const out: T[] = [];
  let next: string | undefined = path;
  for (let i = 0; next && i < maxPages; i++) {
    const page: { value?: T[]; "@odata.nextLink"?: string } = await graphGet(
      d,
      accessToken,
      next,
    );
    out.push(...(page.value ?? []));
    next = page["@odata.nextLink"];
  }
  if (next)
    throw new MsError("graph", "Directory is larger than the read limit.");
  return out;
}
