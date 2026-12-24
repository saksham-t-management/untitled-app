/**
 * Server-only secrets handling for Microsoft 365: hashes, PKCE and token
 * encryption.
 *
 * Update 2: stored authorization is encrypted with a dedicated storage key
 * (MS_TOKEN_ENCRYPTION_KEY), independent of the Microsoft client secret.
 * Format v2: `v2.<keyId>.<iv>.<ciphertext+tag>`, AES-256-GCM with the
 * version, key ID and purpose bound as additional authenticated data.
 * Format v1 (legacy, keyed from MS_CLIENT_SECRET via HKDF) is read only, to
 * upgrade existing rows.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";

export const randomToken = (bytes = 32) =>
  randomBytes(bytes).toString("base64url");
export const sha256 = (s: string) =>
  createHash("sha256").update(s, "utf8").digest("hex");
/** PKCE S256 challenge for a verifier. */
export const pkceChallenge = (verifier: string) =>
  createHash("sha256").update(verifier, "ascii").digest("base64url");

/** A 32-byte storage key and its non-secret identifier. */
export type StorageKey = { id: string; key: Buffer };
/** Current key, previous storage keys, and legacy (v1) client secrets. */
export type KeyRing = {
  current: StorageKey | null;
  previous: StorageKey[];
  legacySecrets: string[];
};
export type TokenPurpose = "refresh" | "verifier";

/**
 * Parse a storage key: exactly 32 bytes as base64/base64url (43–44 chars)
 * or 64 hex characters. Returns null when invalid.
 */
export function parseStorageKey(raw: string): StorageKey | null {
  const v = raw.trim();
  let key: Buffer | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(v)) key = Buffer.from(v, "hex");
  else if (/^[A-Za-z0-9+/_-]{43}={0,1}$/.test(v))
    key = Buffer.from(v.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (!key || key.length !== 32) return null;
  // Identifier derived one-way from the key (does not reveal it).
  const id = createHmac("sha256", key)
    .update("tm-ms-token-key-id")
    .digest("hex")
    .slice(0, 12);
  return { id, key };
}

const aad = (keyId: string, purpose: TokenPurpose) =>
  Buffer.from(`tm-ms-token|v2|${keyId}|${purpose}`, "utf8");

export function encryptToken(
  plain: string,
  ring: KeyRing,
  purpose: TokenPurpose = "refresh",
): string {
  const k = ring.current;
  if (!k) throw new Error("Token encryption key is not configured.");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k.key, iv);
  c.setAAD(aad(k.id, purpose));
  const ct = Buffer.concat([
    c.update(plain, "utf8"),
    c.final(),
    c.getAuthTag(),
  ]);
  return `v2.${k.id}.${iv.toString("base64url")}.${ct.toString("base64url")}`;
}

function gcmOpen(key: Buffer, ivS: string, ctS: string, ad?: Buffer) {
  try {
    const iv = Buffer.from(ivS, "base64url");
    const all = Buffer.from(ctS, "base64url");
    if (iv.length !== 12 || all.length < 17) return null;
    const d = createDecipheriv("aes-256-gcm", key, iv);
    if (ad) d.setAAD(ad);
    d.setAuthTag(all.subarray(all.length - 16));
    return Buffer.concat([
      d.update(all.subarray(0, all.length - 16)),
      d.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

const legacyKey = (clientSecret: string) =>
  Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(clientSecret, "utf8"),
      Buffer.from("tm-ms-token-v1"),
      Buffer.from("refresh-token"),
      32,
    ),
  );

/** Legacy v1 encryption (kept only so tests can create pre-upgrade rows). */
export function encryptLegacyV1(plain: string, clientSecret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", legacyKey(clientSecret), iv);
  const ct = Buffer.concat([
    c.update(plain, "utf8"),
    c.final(),
    c.getAuthTag(),
  ]);
  return `v1.${iv.toString("base64url")}.${ct.toString("base64url")}`;
}

/** Key ID of a stored value ("v1" for legacy), or null when unrecognized. */
export function storedKeyId(stored: string): string | null {
  const p = stored.split(".");
  if (p[0] === "v2" && p.length === 4) return p[1];
  if (p[0] === "v1" && p.length === 3) return "v1";
  return null;
}

/**
 * Returns the plaintext, or null when no available key opens it (the
 * caller decides; nothing is discarded here).
 */
export function decryptToken(
  stored: string,
  ring: KeyRing,
  purpose: TokenPurpose = "refresh",
): string | null {
  const p = stored.split(".");
  if (p[0] === "v2" && p.length === 4) {
    const k = [ring.current, ...ring.previous].find((x) => x?.id === p[1]);
    return k ? gcmOpen(k.key, p[2], p[3], aad(k.id, purpose)) : null;
  }
  if (p[0] === "v1" && p.length === 3) {
    for (const s of ring.legacySecrets) {
      const v = gcmOpen(legacyKey(s), p[1], p[2]);
      if (v !== null) return v;
    }
  }
  return null;
}

/** Build the key ring from settings (server-only). */
export function keyRingOf(s: {
  tokenKey: string;
  tokenKeysPrevious: string[];
  legacyClientSecrets: string[];
}): KeyRing {
  return {
    current: s.tokenKey ? parseStorageKey(s.tokenKey) : null,
    previous: s.tokenKeysPrevious
      .map(parseStorageKey)
      .filter((k): k is StorageKey => k !== null),
    legacySecrets: s.legacyClientSecrets,
  };
}
