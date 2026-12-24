/**
 * The one client-IP resolver (Update 3), used by every audit/access log and
 * by any app-owned rate limit.
 *
 * Forwarding headers are client-controlled unless a proxy in front of the app
 * replaces them. Nothing establishes that boundary by default, so the default
 * is the direct peer address of the connection (which may be the platform's
 * proxy, or unknown). Forwarded values are used only when explicitly
 * configured:
 *
 * - CLIENT_IP_SOURCE=peer (default): direct peer only; headers ignored.
 * - CLIENT_IP_SOURCE=x-forwarded-for with TRUSTED_PROXY_HOPS=N (1–5): the
 *   N-th address from the right, i.e. the one appended by the outermost of
 *   the N trusted proxies. Left-hand (client-supplied) entries are ignored.
 * - CLIENT_IP_SOURCE=x-real-ip: only if the platform proxy overwrites it.
 *
 * CF-Connecting-IP is never trusted (the app is not behind Cloudflare).
 */
import type { EnvMap } from "@/lib/offices";

export type IpSource = "peer" | "x-forwarded-for" | "x-real-ip";
export type IpSettings = { source: IpSource; hops: number };

export function parseIpSettings(env: EnvMap): {
  settings: IpSettings;
  errors: string[];
} {
  const errors: string[] = [];
  const raw = (env.CLIENT_IP_SOURCE ?? "").trim().toLowerCase();
  let source: IpSource = "peer";
  if (raw === "x-forwarded-for" || raw === "x-real-ip") source = raw;
  else if (raw && raw !== "peer")
    errors.push(
      'CLIENT_IP_SOURCE must be "peer", "x-forwarded-for" or "x-real-ip".',
    );
  const hRaw = (env.TRUSTED_PROXY_HOPS ?? "").trim();
  let hops = 1;
  if (hRaw) {
    const n = Number(hRaw);
    if (/^\d+$/.test(hRaw) && n >= 1 && n <= 5) hops = n;
    else errors.push("TRUSTED_PROXY_HOPS must be a whole number 1–5.");
  }
  return { settings: { source, hops }, errors };
}

const V4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const V6 = /^[0-9a-f:.]{2,45}$/i;

/** A syntactically valid IPv4/IPv6 address (ports/brackets removed), or null. */
export function cleanIp(v: string | null | undefined): string | null {
  let s = (v ?? "").trim();
  if (!s) return null;
  const b = /^\[([^\]]+)\](?::\d+)?$/.exec(s);
  if (b) s = b[1];
  else if (/^[\d.]+:\d+$/.test(s)) s = s.split(":")[0];
  if (s.startsWith("::ffff:") && V4.test(s.slice(7))) s = s.slice(7);
  if (V4.test(s) && s.split(".").every((o) => Number(o) <= 255)) return s;
  if (s.includes(":") && V6.test(s)) return s.toLowerCase();
  return null;
}

export function resolveClientIp(
  headers: Headers,
  peer: string | null | undefined,
  s: IpSettings,
): string | null {
  if (s.source === "x-forwarded-for") {
    const list = (headers.get("x-forwarded-for") ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    if (list.length < s.hops) return null;
    return cleanIp(list[list.length - s.hops]);
  }
  if (s.source === "x-real-ip") return cleanIp(headers.get("x-real-ip"));
  return cleanIp(peer);
}
