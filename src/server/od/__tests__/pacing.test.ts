// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseSyncSettings } from "@/lib/syncSettings";
import { badRequestCause } from "@/server/od/badRequest";
import { type FetchLike, OdClient } from "@/server/od/client";
import {
  backoffMs,
  LANE,
  memoryPaceStore,
  type PaceStore,
  paceKey,
  parseRetryAfter,
} from "@/server/od/pacing";

/** Virtual time: sleeping advances the clock only when nothing else can run. */
function fakeClock(start = Date.parse("2026-12-23T12:00:00Z")) {
  let t = start;
  let timers: Array<{ at: number; go: () => void }> = [];
  let pumping = false;
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    while (timers.length) {
      await new Promise((r) => setImmediate(r));
      timers.sort((a, b) => a.at - b.at);
      const n = timers.shift();
      if (!n) break;
      t = Math.max(t, n.at);
      n.go();
    }
    pumping = false;
  };
  return {
    start,
    now: () => t,
    sleep: (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        const timer = { at: t + ms, go: resolve };
        signal?.addEventListener("abort", () => {
          timers = timers.filter((x) => x !== timer);
          reject(new Error("aborted"));
        });
        timers.push(timer);
        void pump();
      }),
  };
}

let seq = 0;
function rig(
  reply: (n: number, url: string) => Response = () => Response.json([]),
) {
  const clock = fakeClock();
  const store = memoryPaceStore(clock.now);
  const log: Array<{ at: number; office: string; auth: string }> = [];
  const run = ++seq;
  const client = (
    office: string,
    customerKey: string,
    extra: Partial<ConstructorParameters<typeof OdClient>[0]> = {},
  ) => {
    const fetch: FetchLike = async (url, init) => {
      log.push({
        at: (clock.now() - clock.start) / 1000,
        office,
        auth: String((init.headers as Record<string, string>).Authorization),
      });
      return reply(log.length, url);
    };
    return new OdClient({
      office: `${office}-${run}`,
      developerKey: "dev",
      customerKey: `${customerKey}-${run}`,
      baseUrl: "https://od.test/api/v1",
      fetch,
      retries: 2,
      pacer: { store, intervalMs: 5000 },
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0,
      ...extra,
    });
  };
  return { clock, store, log, client };
}

describe("request pacing (fake clock)", () => {
  it("spaces requests sharing a customer key across sync and report clients and offices", async () => {
    const r = rig();
    const sync = r.client("a", "shared", { lane: LANE.sync });
    const report = r.client("b", "shared", { lane: LANE.report });
    await Promise.all([
      ...[1, 2, 3].map(() => sync.list("/providers")),
      ...[1, 2].map(() => report.list("/providers")),
    ]);
    expect(r.log.map((l) => l.at)).toEqual([0, 5, 10, 15, 20]);
    // The report lane goes ahead of the sync requests still waiting.
    expect(r.log.map((l) => l.office)).toEqual(["a", "b", "b", "a", "a"]);
  });

  it("different customer keys progress independently", async () => {
    const r = rig();
    await Promise.all(
      ["k1", "k2"].flatMap((k) => {
        const c = r.client(k, k);
        return [c.list("/providers"), c.list("/providers")];
      }),
    );
    expect(r.log.map((l) => l.at)).toEqual([0, 0, 5, 5]);
  });

  it("a cutoff request goes before queued report and sync requests", async () => {
    const r = rig();
    const s = r.client("s", "k", { lane: LANE.sync });
    const first = [1, 2, 3].map(() => s.list("/providers"));
    const c = r.client("c", "k", { lane: LANE.cutoff }).list("/providers");
    await Promise.all([...first, c]);
    expect(r.log.map((l) => l.office)).toEqual(["s", "c", "s", "s"]);
  });

  it.each([
    ["seconds", "30"],
    ["an HTTP-date", "Wed, 23 Dec 2026 12:00:30 GMT"],
  ])("Retry-After in %s delays the retry and other requests for the key only", async (_n, header) => {
    const r = rig((n) =>
      n === 1
        ? new Response("slow down", {
            status: 429,
            headers: { "Retry-After": header },
          })
        : Response.json([]),
    );
    const a = r.client("a", "k").list("/providers");
    const b = r.client("b", "k").list("/providers");
    await a;
    await b;
    expect(r.log.map((l) => l.at)).toEqual([0, 30, 35]);
    await r.client("z", "other").list("/providers");
    expect(r.log[3].at).toBe(35);
  });

  it("without a usable Retry-After a 429 backs off with bounds and still cools the key", async () => {
    const r = rig((n) =>
      n === 1
        ? new Response("busy", {
            status: 429,
            headers: { "Retry-After": "soon" },
          })
        : Response.json([]),
    );
    await r.client("a", "k", { random: () => 1 }).list("/providers");
    expect(r.log.map((l) => l.at)).toEqual([0, 5]);
    expect(backoffMs(500, 1, () => 0)).toBe(250);
    expect(backoffMs(500, 1, () => 1)).toBe(500);
    expect(backoffMs(500, 30, () => 1)).toBe(60_000);
  });

  it("a cooldown longer than one request may wait fails it without sending anything", async () => {
    const r = rig(
      () =>
        new Response("busy", {
          status: 429,
          headers: { "Retry-After": "7200" },
        }),
    );
    const c = r.client("a", "k");
    await expect(c.list("/providers")).rejects.toMatchObject({
      kind: "rate_limited",
    });
    await expect(c.list("/providers")).rejects.toMatchObject({
      kind: "rate_limited",
    });
    expect(r.log).toHaveLength(1);
  });

  it("cancelling a waiting request frees its place", async () => {
    const r = rig();
    const ctrl = new AbortController();
    const first = r.client("a", "k").list("/providers");
    const waiting = r
      .client("b", "k", { signal: ctrl.signal })
      .list("/providers");
    const last = r.client("c", "k").list("/providers");
    ctrl.abort();
    await expect(waiting).rejects.toMatchObject({ kind: "cancelled" });
    await Promise.all([first, last]);
    expect(r.log.map((l) => l.office)).toEqual(["a", "c"]);
  });

  it("the pacing store sees only a one-way key identity", async () => {
    const seen: string[] = [];
    const store: PaceStore = {
      reserve: async (k) => {
        seen.push(k);
        return 0;
      },
      cooldownLeft: async (k) => {
        seen.push(k);
        return 0;
      },
      cooldown: async () => {},
    };
    const c = rig().client("a", "raw-secret", {
      pacer: { store, intervalMs: 1000 },
    });
    await c.list("/providers");
    expect(seen.length).toBeGreaterThan(0);
    for (const k of seen) expect(k).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(c)).not.toContain("raw-secret");
    expect(paceKey("a")).not.toBe(paceKey("b"));
  });
});

describe("Retry-After parsing", () => {
  const now = Date.parse("1994-11-06T08:49:07Z");
  it("accepts seconds and every HTTP-date form; rejects anything else", () => {
    expect(parseRetryAfter("120", now)).toBe(120_000);
    for (const d of [
      "Sun, 06 Nov 1994 08:49:37 GMT",
      "Sunday, 06-Nov-94 08:49:37 GMT",
      "Sun Nov  6 08:49:37 1994",
    ])
      expect(parseRetryAfter(d, now), d).toBe(30_000);
    expect(parseRetryAfter("Sun, 06 Nov 1994 08:00:00 GMT", now)).toBe(0);
    for (const v of [null, "", "-5", "1.5", "soon", "2026-12"])
      expect(parseRetryAfter(v, now), String(v)).toBeNull();
  });
});

describe("pacing settings", () => {
  const p = (env: Record<string, string>) => parseSyncSettings(env);
  it("defaults to 5 seconds and allows 1 only with confirmed permissions", () => {
    expect(p({}).settings).toMatchObject({
      odIntervalSec: 5,
      officeConcurrency: 2,
    });
    const refused = p({ OD_REQUEST_INTERVAL_SECONDS: "1" });
    expect(refused.settings.odIntervalSec).toBe(5);
    expect(refused.errors.join()).toMatch(/OD_EXTRA_PERMISSIONS_CONFIRMED/);
    const ok = p({
      OD_REQUEST_INTERVAL_SECONDS: "1",
      OD_EXTRA_PERMISSIONS_CONFIRMED: "true",
    });
    expect(ok).toMatchObject({ errors: [], settings: { odIntervalSec: 1 } });
    const fast = p({
      OD_REQUEST_INTERVAL_SECONDS: "0",
      OD_EXTRA_PERMISSIONS_CONFIRMED: "true",
    });
    expect(fast.settings.odIntervalSec).toBe(1);
    expect(fast.errors).toHaveLength(1);
  });
  it("does not pace a loopback Local API unless asked", () => {
    const base = { OD_BASE_URL: "http://localhost:30222/api/v1" };
    expect(p(base).settings.odIntervalSec).toBe(0);
    expect(
      p({ ...base, OD_REQUEST_INTERVAL_SECONDS: "2" }).settings.odIntervalSec,
    ).toBe(2);
  });
  it("rejects a fractional office limit", () => {
    expect(p({ SYNC_OFFICE_CONCURRENCY: "2.5" }).errors).toHaveLength(1);
  });
});

describe("HTTP 400 causes", () => {
  it("separates filter rejections from other 400s", () => {
    const c = (d: string) => badRequestCause(d, "SecDateTEdit");
    expect(c("SecDateTEdit not supported")).toBe("filter");
    expect(c("SecDateTEdit requires version 23.3.11")).toBe("filter");
    expect(c("PatNum is required.")).toBe("patient_required");
    expect(c("SecDateTEdit format must be yyyy-MM-dd HH:mm:ss.")).toBe(
      "format",
    );
    expect(c("The eConnector is not running")).toBe("connection");
    expect(c("Request timed out")).toBe("connection");
    expect(c("Office version is too low for this method")).toBe("version");
    expect(c("Bad Request")).toBe("other");
  });
});
