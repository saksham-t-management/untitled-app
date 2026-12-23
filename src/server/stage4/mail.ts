/**
 * Outgoing mail over SMTP with STARTTLS (or implicit TLS on port 465), using
 * Node's own net/tls. Credentials stay server-side and are never logged.
 * Plain-text sessions are refused except to a loopback capture service.
 */
import { randomUUID } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

export type Attachment = {
  filename: string;
  contentType: string;
  content: Uint8Array | string;
};
export type MailMessage = {
  to: string[];
  subject: string;
  text: string;
  html?: string;
  attachments?: Attachment[];
};
export type SendResult = { messageId: string; accepted: string[] };
export type Mailer = {
  configured: boolean;
  reason?: string;
  send(msg: MailMessage): Promise<SendResult>;
};

export type SmtpConfig = {
  server: string;
  port: number;
  username?: string | null;
  password?: string | null;
  from?: string | null;
  timeoutMs?: number;
  /** Test-only: trust a self-signed capture certificate. */
  rejectUnauthorized?: boolean;
};

export const isLoopback = (host: string) =>
  host === "localhost" || host === "::1" || /^127\./.test(host);

/** TLS policy: implicit TLS on 465; otherwise STARTTLS is required unless loopback. */
export function tlsPlan(
  host: string,
  port: number,
  startTlsOffered: boolean,
): "implicit" | "starttls" | "plain" {
  if (port === 465) return "implicit";
  if (startTlsOffered) return "starttls";
  if (isLoopback(host)) return "plain";
  throw new Error(
    "The mail server does not offer STARTTLS; refusing to send credentials or mail in clear text.",
  );
}

const clean = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
const b64 = (s: string | Uint8Array) =>
  Buffer.from(s as never).toString("base64");
const wrap76 = (s: string) => s.replace(/.{1,76}/g, "$&\r\n");
function encodeHeader(s: string) {
  const c = clean(s);
  return /^[\x20-\x7e]*$/.test(c) ? c : `=?UTF-8?B?${b64(c)}?=`;
}

export function buildMime(
  from: string,
  msg: MailMessage,
  now = new Date(),
): { data: string; messageId: string } {
  const messageId = `<${randomUUID()}@tmanagement.local>`;
  const boundary = `tm-${randomUUID()}`;
  const alt = `tm-alt-${randomUUID()}`;
  const head = [
    `From: ${clean(from)}`,
    `To: ${msg.to.map(clean).join(", ")}`,
    `Subject: ${encodeHeader(msg.subject)}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];
  const parts: string[] = [];
  const textPart = `Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(b64(msg.text))}`;
  if (msg.html) {
    const htmlPart = `Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(b64(msg.html))}`;
    parts.push(
      `Content-Type: multipart/alternative; boundary="${alt}"\r\n\r\n--${alt}\r\n${textPart}--${alt}\r\n${htmlPart}--${alt}--\r\n`,
    );
  } else parts.push(textPart);
  for (const a of msg.attachments ?? [])
    parts.push(
      `Content-Type: ${clean(a.contentType)}; name="${clean(a.filename).replace(/"/g, "")}"\r\nContent-Disposition: attachment; filename="${clean(a.filename).replace(/"/g, "")}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(b64(a.content))}`,
    );
  const body = `${parts.map((p) => `--${boundary}\r\n${p}`).join("")}--${boundary}--\r\n`;
  return { data: `${head.join("\r\n")}\r\n\r\n${body}`, messageId };
}

class Conn {
  private buf = "";
  private waiters: Array<(line: string) => void> = [];
  private lines: string[] = [];
  private err: Error | null = null;
  constructor(
    public sock: net.Socket | tls.TLSSocket,
    private timeoutMs: number,
  ) {
    this.attach(sock);
  }
  attach(sock: net.Socket | tls.TLSSocket) {
    this.sock = sock;
    sock.setEncoding("utf8");
    sock.on("data", (d: string) => {
      this.buf += d;
      let i = this.buf.indexOf("\r\n");
      while (i >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        const w = this.waiters.shift();
        if (w) w(line);
        else this.lines.push(line);
        i = this.buf.indexOf("\r\n");
      }
    });
    sock.on("error", (e) => {
      this.err = e;
      for (const w of this.waiters.splice(0)) w(`599 ${e.message}`);
    });
  }
  detach() {
    this.sock.removeAllListeners("data");
    this.sock.removeAllListeners("error");
  }
  private line(): Promise<string> {
    if (this.err) return Promise.resolve(`599 ${this.err.message}`);
    const l = this.lines.shift();
    if (l !== undefined) return Promise.resolve(l);
    return new Promise((resolve) => {
      const t = setTimeout(
        () => resolve("599 timeout waiting for the mail server"),
        this.timeoutMs,
      );
      this.waiters.push((x) => {
        clearTimeout(t);
        resolve(x);
      });
    });
  }
  async reply(): Promise<{ code: number; text: string[] }> {
    const text: string[] = [];
    for (;;) {
      const l = await this.line();
      text.push(l.slice(4));
      if (l[3] !== "-") return { code: Number(l.slice(0, 3)), text };
    }
  }
  async cmd(c: string, expect: number[], redacted = c) {
    this.sock.write(`${c}\r\n`);
    const r = await this.reply();
    if (!expect.includes(r.code))
      throw new Error(
        `SMTP ${redacted.split(" ")[0]} failed: ${r.code} ${r.text.join(" ").slice(0, 200)}`,
      );
    return r;
  }
}

function connect(cfg: SmtpConfig): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const done = (s: net.Socket | tls.TLSSocket) => {
      s.removeListener("error", reject);
      resolve(s);
    };
    const s =
      cfg.port === 465
        ? tls.connect(
            {
              host: cfg.server,
              port: cfg.port,
              servername: cfg.server,
              rejectUnauthorized: cfg.rejectUnauthorized ?? true,
            },
            () => done(s),
          )
        : net.connect({ host: cfg.server, port: cfg.port }, () => done(s));
    s.once("error", reject);
    s.setTimeout(cfg.timeoutMs ?? 30000, () =>
      s.destroy(new Error("SMTP connection timed out")),
    );
  });
}

export function smtpMailer(cfg: SmtpConfig): Mailer {
  const from = cfg.from || cfg.username || "reports@tmanagement.local";
  return {
    configured: true,
    async send(msg) {
      if (!msg.to.length) throw new Error("No recipients");
      const sock = await connect(cfg);
      const c = new Conn(sock, cfg.timeoutMs ?? 30000);
      try {
        const hello = await c.reply();
        if (hello.code !== 220) throw new Error(`SMTP greeting ${hello.code}`);
        let ehlo = await c.cmd("EHLO tmanagement.local", [250]);
        const plan = tlsPlan(
          cfg.server,
          cfg.port,
          ehlo.text.some((t) => /^STARTTLS\b/i.test(t)),
        );
        if (plan === "starttls") {
          await c.cmd("STARTTLS", [220]);
          c.detach();
          const secure = await new Promise<tls.TLSSocket>((resolve, reject) => {
            const t = tls.connect(
              {
                socket: c.sock as net.Socket,
                servername: cfg.server,
                rejectUnauthorized: cfg.rejectUnauthorized ?? true,
              },
              () => resolve(t),
            );
            t.once("error", reject);
          });
          c.attach(secure);
          ehlo = await c.cmd("EHLO tmanagement.local", [250]);
        }
        if (cfg.username && cfg.password) {
          await c.cmd(
            `AUTH PLAIN ${b64(`\0${cfg.username}\0${cfg.password}`)}`,
            [235],
            "AUTH PLAIN",
          );
        }
        await c.cmd(`MAIL FROM:<${clean(from)}>`, [250]);
        const accepted: string[] = [];
        for (const r of msg.to) {
          await c.cmd(`RCPT TO:<${clean(r)}>`, [250, 251]);
          accepted.push(r);
        }
        await c.cmd("DATA", [354]);
        const { data, messageId } = buildMime(from, msg);
        const stuffed = data.replace(/\r\n\./g, "\r\n..");
        await c.cmd(`${stuffed}\r\n.`, [250], "DATA-END");
        await c.cmd("QUIT", [221]).catch(() => undefined);
        return { messageId, accepted };
      } finally {
        c.sock.destroy();
      }
    },
  };
}

/** Mailer from environment (SMTP_SERVER, SMTP_PORT, SMTP_USERNAME, SMTP_PASSWORD). */
export function mailerFromEnv(env: Record<string, string | undefined>): Mailer {
  const server = env.SMTP_SERVER?.trim();
  if (!server)
    return {
      configured: false,
      reason: "SMTP_SERVER is not set",
      send: async () => {
        throw new Error("Email is not configured (SMTP_SERVER is not set).");
      },
    };
  return smtpMailer({
    server,
    port: Number(env.SMTP_PORT?.trim() || 587),
    username: env.SMTP_USERNAME?.trim() || null,
    password: env.SMTP_PASSWORD || null,
    from: env.SMTP_USERNAME?.trim() || null,
  });
}
