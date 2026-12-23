/**
 * Mail normalization: safe HTML → plain text (never rendered or executed),
 * newest message vs quoted history, recipients and Graph message mapping.
 */

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n =
        e[1] === "x" || e[1] === "X"
          ? Number.parseInt(e.slice(2), 16)
          : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff
        ? String.fromCodePoint(n)
        : "";
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Readable text from HTML. Scripts, styles and comments are dropped; nothing is fetched. */
export function htmlToText(html: string): string {
  let s = html
    .replace(/\u2063/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<(script|style|head|title|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi,
      "",
    )
    .replace(/<(script|style)\b[^>]*\/?>/gi, "");
  // Block boundaries become one sentinel each; runs collapse to a single line break.
  const B = "\u2063"; // invisible separator used only as an internal marker
  s = s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, `${B}- `)
    .replace(
      /<\/(p|div|h[1-6]|li|tr|table|ul|ol|section|article|header|footer|blockquote)\s*>/gi,
      B,
    )
    .replace(/<(p|div|h[1-6]|tr|table|ul|ol|blockquote)\b[^>]*>/gi, B)
    .replace(/<\/t[dh]\s*>/gi, "\t")
    .replace(/<hr\b[^>]*>/gi, `${B}__________${B}`)
    .replace(/<[^>]+>/g, "")
    .replace(/[ \t]*\u2063[\s\u2063]*/g, "\n");
  return tidy(decodeEntities(s));
}

export function tidy(s: string): string {
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200b\ufeff]/g, "")
    .replace(/[ \t\u00a0]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Split the newest message from quoted history. Markers: "On … wrote:",
 * "-----Original Message-----", Outlook reply headers (From:/Sent:/To:/Subject:)
 * optionally after an underscore separator, and runs of ">"-quoted lines.
 */
export function splitQuoted(text: string): { newest: string; quoted: string } {
  const lines = text.split("\n");
  let cut = -1;
  for (let i = 0; i < lines.length && cut < 0; i++) {
    const l = lines[i];
    const two = `${l} ${lines[i + 1] ?? ""}`;
    if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(l)) cut = i;
    else if (/^On\s.{3,200}\swrote:$/i.test(l)) cut = i;
    else if (
      /^On\s.{3,200}$/i.test(l) &&
      /^On\s.{3,300}\swrote:$/i.test(two.trim())
    )
      cut = i;
    else if (/^_{8,}$/.test(l) && /^From:\s/i.test(lines[i + 1] ?? "")) cut = i;
    else if (/^From:\s.+/i.test(l)) {
      const next = lines.slice(i + 1, i + 6).join("\n");
      if (/^(Sent|Date):\s/im.test(next) && /^(To|Subject):\s/im.test(next))
        cut = i;
    } else if (/^>/.test(l) && i > 0) {
      const rest = lines.slice(i).filter((x) => x.trim() !== "");
      if (
        rest.length &&
        rest.filter((x) => /^>/.test(x)).length / rest.length >= 0.6
      )
        cut = i;
    }
  }
  if (cut <= 0)
    return cut === 0
      ? { newest: "", quoted: text.trim() }
      : { newest: text.trim(), quoted: "" };
  return {
    newest: lines.slice(0, cut).join("\n").trim(),
    quoted: lines.slice(cut).join("\n").trim(),
  };
}

export type Recipient = { name: string | null; address: string | null };
type GraphAddr = {
  emailAddress?: { name?: string | null; address?: string | null };
};
const recips = (v: unknown): Recipient[] =>
  Array.isArray(v)
    ? (v as GraphAddr[]).map((r) => ({
        name: r.emailAddress?.name?.slice(0, 300) ?? null,
        address: r.emailAddress?.address?.slice(0, 320)?.toLowerCase() ?? null,
      }))
    : [];

/** Safe "Open in Outlook" link: https on Microsoft Outlook hosts only. */
export function safeWebLink(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:") return null;
    return /^(outlook\.office(365)?\.com|outlook\.live\.com|outlook\.office\.de|outlook\.office365\.us)$/i.test(
      u.hostname,
    )
      ? u.toString()
      : null;
  } catch {
    return null;
  }
}

export type NormalizedMessage = {
  graphId: string;
  internetMessageId: string | null;
  conversationId: string | null;
  subject: string | null;
  fromAddress: string | null;
  fromName: string | null;
  to: Recipient[];
  cc: Recipient[];
  receivedAt: string | null;
  categories: string[];
  hasAttachments: boolean;
  webLink: string | null;
  bodyText: string;
  bodyNewest: string;
  bodyQuoted: string;
  bodyWasHtml: boolean;
  preview: string;
};

/** Graph message → stored shape. Returns null for drafts and @removed entries. */
export function normalizeGraphMessage(
  m: Record<string, unknown>,
): NormalizedMessage | null {
  if (m["@removed"] !== undefined || m.isDraft === true) return null;
  const id = typeof m.id === "string" ? m.id : null;
  if (!id) return null;
  const body = (m.body ?? {}) as { contentType?: string; content?: string };
  const isHtml = String(body.contentType ?? "").toLowerCase() === "html";
  const text = isHtml
    ? htmlToText(body.content ?? "")
    : tidy(body.content ?? "");
  const { newest, quoted } = splitQuoted(text);
  const from = ((m.from ?? {}) as GraphAddr).emailAddress ?? {};
  const received =
    typeof m.receivedDateTime === "string" &&
    !Number.isNaN(Date.parse(m.receivedDateTime))
      ? new Date(m.receivedDateTime).toISOString()
      : null;
  const str = (v: unknown, n: number) =>
    typeof v === "string" ? v.slice(0, n) : null;
  return {
    graphId: id,
    internetMessageId: str(m.internetMessageId, 998),
    conversationId: str(m.conversationId, 500),
    subject: str(m.subject, 1000),
    fromAddress: from.address?.toLowerCase().slice(0, 320) ?? null,
    fromName: from.name?.slice(0, 300) ?? null,
    to: recips(m.toRecipients),
    cc: recips(m.ccRecipients),
    receivedAt: received,
    categories: Array.isArray(m.categories)
      ? (m.categories as unknown[])
          .filter((c): c is string => typeof c === "string")
          .slice(0, 50)
      : [],
    hasAttachments: m.hasAttachments === true,
    webLink: safeWebLink(m.webLink),
    bodyText: text.slice(0, 500000),
    bodyNewest: newest.slice(0, 500000),
    bodyQuoted: quoted.slice(0, 500000),
    bodyWasHtml: isHtml,
    preview: (newest || text).replace(/\s+/g, " ").slice(0, 240),
  };
}
