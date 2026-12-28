/** Shared Stage 4 test helpers: deps, synthetic offices and an isolated SMTP capture service. */
import net from "node:net";
import type { Office } from "@/lib/offices";
import { parseReportSettings } from "@/lib/reportSettings";
import { parseStage4Settings } from "@/lib/stage4Settings";
import { parseSyncSettings } from "@/lib/syncSettings";
import { prepareRows } from "@/lib/resources";
import type { FetchLike } from "@/server/od/client";
import { createTaskQueue, OPS_KINDS } from "@/server/reports/tasks";
import type { OpsDeps } from "@/server/stage4/deps";
import { type Mailer, smtpMailer } from "@/server/stage4/mail";
import { createSyncStore, type Db } from "@/server/sync/store";

export const TZ = "America/New_York";
export const sync = {
  ...parseSyncSettings({ OD_RETRIES: "0", OD_TIMEOUT_MS: "5000" }).settings,
  // Pacing has its own fake-clock tests.
  odIntervalSec: 0,
};
export const rs = parseReportSettings({}).settings;

export const office = (
  slug: string,
  prefix: string,
  name: string,
  key: string,
  status: Office["status"] = "configured",
): Office => ({
  slug,
  prefix,
  name,
  status,
  ...(status === "configured"
    ? { credentials: { developerKey: `d${key}`, customerKey: `c${key}` } }
    : {}),
});
export const authOf = (key: string) => `ODFHIR d${key}/c${key}`;

export function makeDeps(p: {
  db: Db;
  fetch: FetchLike;
  offices: Office[];
  clock: { t: Date };
  mailer?: Mailer;
  env?: Record<string, string>;
  workerId?: string;
}): OpsDeps {
  return {
    db: p.db,
    tasks: createTaskQueue(p.db),
    ops: createTaskQueue(p.db, OPS_KINDS),
    offices: p.offices,
    sync: { ...sync, baseUrl: "https://od.test/api/v1" },
    report: rs,
    s4: parseStage4Settings({ ...(p.env ?? {}) }).settings,
    tz: TZ,
    fetch: p.fetch,
    now: () => p.clock.t,
    workerId: p.workerId ?? "w-test",
    log: () => undefined,
    mailer: p.mailer ?? {
      configured: false,
      reason: "test",
      send: async () => Promise.reject(new Error("no mail")),
    },
    sleep: async () => undefined,
  };
}

/** Practice-time instant helper: "2026-12-23 18:00" ET → Date. */
export const et = (s: string) => {
  const [d, t] = s.split(" ");
  const utcGuess = new Date(`${d}T${t}:00Z`);
  // America/New_York is UTC−5 in winter test dates (and −4 in summer).
  const off = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    timeZoneName: "shortOffset",
  })
    .formatToParts(utcGuess)
    .find((x) => x.type === "timeZoneName")?.value;
  const h = Number(/GMT([+-]\d+)/.exec(off ?? "GMT-5")?.[1] ?? -5);
  return new Date(utcGuess.getTime() - h * 3600000);
};

/** Publish a minimal generation with the given stored rows (and pull windows). */
export async function publishGeneration(
  db: Db,
  officeSlug: string,
  resources: Record<string, Record<string, unknown>[]>,
  pulls: Array<{
    resource: string;
    status?: "ok" | "partial" | "failed";
    rangeFrom?: string | null;
    rangeTo?: string | null;
  }> = [],
  findings: Array<{ code: string; severity: string; detail: string }> = [],
) {
  const store = createSyncStore(db);
  const g = await store.begin(officeSlug, "full", null);
  const counts: Record<string, number> = {};
  for (const [res, rows] of Object.entries(resources)) {
    await store.write(g.id, officeSlug, res, prepareRows(res, rows).rows);
    counts[res] = rows.length;
  }
  for (const p of pulls)
    await store.recordPull({
      generationId: g.id,
      office: officeSlug,
      resource: p.resource,
      status: p.status ?? "ok",
      rows: 0,
      rangeFrom: p.rangeFrom ?? null,
      rangeTo: p.rangeTo ?? null,
      finishedAt: new Date(),
    });
  const r = await store.publish(g.id, {
    complete: true,
    counts,
    coverage: {},
    failures: [],
    findings: findings as never,
  });
  if (r !== "published") throw new Error("publish failed");
  return g;
}

export type Captured = {
  from: string;
  to: string[];
  data: string;
  auth: boolean;
};

/** Isolated SMTP capture service on 127.0.0.1 (no real recipients ever). */
export async function smtpCapture(opts: { failMail?: () => boolean } = {}) {
  const messages: Captured[] = [];
  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    sock.write("220 capture.test ESMTP\r\n");
    let buf = "";
    let inData = false;
    let cur: Captured = { from: "", to: [], data: "", auth: false };
    sock.on("data", (d: string) => {
      buf += d;
      let i = buf.indexOf("\r\n");
      while (i >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            messages.push(cur);
            cur = { from: "", to: [], data: "", auth: cur.auth };
            sock.write("250 queued\r\n");
          } else
            cur.data += `${line.startsWith("..") ? line.slice(1) : line}\r\n`;
        } else {
          const cmd = line.slice(0, 4).toUpperCase();
          if (cmd === "EHLO")
            sock.write("250-capture.test\r\n250-AUTH PLAIN\r\n250 OK\r\n");
          else if (cmd === "AUTH") {
            cur.auth = true;
            sock.write("235 ok\r\n");
          } else if (cmd === "MAIL") {
            if (opts.failMail?.()) sock.write("451 temporary failure\r\n");
            else {
              cur.from = line.slice(10).replace(/[<>]/g, "");
              sock.write("250 ok\r\n");
            }
          } else if (cmd === "RCPT") {
            cur.to.push(line.slice(8).replace(/[<>]/g, ""));
            sock.write("250 ok\r\n");
          } else if (cmd === "DATA") {
            inData = true;
            sock.write("354 go\r\n");
          } else if (cmd === "QUIT") {
            sock.write("221 bye\r\n");
            sock.end();
          } else if (line) sock.write("250 ok\r\n");
        }
        i = buf.indexOf("\r\n");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    messages,
    port,
    mailer: smtpMailer({
      server: "127.0.0.1",
      port,
      username: "reports@example.test",
      password: "synthetic-password",
      timeoutMs: 5000,
    }),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** Decode the base64 parts of a captured MIME message. */
export function mimeParts(data: string) {
  const parts: Array<{
    type: string;
    filename: string | null;
    body: string;
    raw: Buffer;
  }> = [];
  const re =
    /Content-Type: ([^;\r\n]+)[^\r\n]*(?:\r\n(?:Content-Disposition: attachment; filename="([^"]+)"))?\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)/g;
  for (const m of data.matchAll(re)) {
    const raw = Buffer.from(m[3].replace(/\r\n/g, ""), "base64");
    parts.push({
      type: m[1],
      filename: m[2] ?? null,
      body: raw.toString("utf8"),
      raw,
    });
  }
  return parts;
}

/** Decoded Subject header of a captured message. */
export function subjectOf(data: string) {
  const m = /Subject: ([^\r\n]+)/.exec(data)?.[1] ?? "";
  const b = /^=\?UTF-8\?B\?(.*)\?=$/.exec(m);
  return b ? Buffer.from(b[1], "base64").toString("utf8") : m;
}
