/** Server-only secrets handling for Microsoft 365: hashes, PKCE, token encryption. */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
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

const keyFor = (clientSecret: string) =>
  Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(clientSecret, "utf8"),
      Buffer.from("tm-ms-token-v1"),
      Buffer.from("refresh-token"),
      32,
    ),
  );

/** AES-256-GCM, keyed from MS_CLIENT_SECRET. */
export function encryptToken(plain: string, clientSecret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyFor(clientSecret), iv);
  const ct = Buffer.concat([
    c.update(plain, "utf8"),
    c.final(),
    c.getAuthTag(),
  ]);
  return `v1.${iv.toString("base64url")}.${ct.toString("base64url")}`;
}

/** Returns null when the value cannot be decrypted (e.g. the client secret was rotated). */
export function decryptToken(
  stored: string,
  clientSecret: string,
): string | null {
  const [v, ivS, ctS] = stored.split(".");
  if (v !== "v1" || !ivS || !ctS) return null;
  try {
    const iv = Buffer.from(ivS, "base64url");
    const all = Buffer.from(ctS, "base64url");
    const d = createDecipheriv("aes-256-gcm", keyFor(clientSecret), iv);
    d.setAuthTag(all.subarray(all.length - 16));
    return Buffer.concat([
      d.update(all.subarray(0, all.length - 16)),
      d.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}
