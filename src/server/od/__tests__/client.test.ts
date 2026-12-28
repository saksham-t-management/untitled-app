// @vitest-environment node
import { describe, expect, it } from "vitest";
import { fakeOd, syntheticPractice } from "@/server/sync/__tests__/fakeOd";
import { OdClient, OdError } from "@/server/od/client";
import { validateShortQuery } from "@/server/od/readonly";

const BASE = "https://od.test/api/v1";
const AUTH_A = "ODFHIR devA/custA";
const AUTH_B = "ODFHIR devB/custB";
const mk = (
  fetch: ReturnType<typeof fakeOd>["fetch"],
  office = "a",
  extra: Partial<ConstructorParameters<typeof OdClient>[0]> = {},
) =>
  new OdClient({
    office,
    developerKey: office === "a" ? "devA" : "devB",
    customerKey: office === "a" ? "custA" : "custB",
    baseUrl: BASE,
    fetch,
    retryBaseMs: 1,
    ...extra,
  });

describe("read-only enforcement", () => {
  it("accepts a single SELECT and rejects writes, comments, separators", () => {
    expect(
      validateShortQuery(
        "SELECT PatNum FROM patient WHERE LName = 'O''Brien; DROP'",
      ).ok,
    ).toBe(true);
    for (const bad of [
      "DELETE FROM patient",
      "SELECT 1; SELECT 2",
      "SELECT 1 -- x",
      "SELECT 1 /* x */",
      "SELECT 1 # x",
      "SELECT * INTO OUTFILE '/tmp/x' FROM patient",
      "UPDATE patient SET LName='x'",
      "SELECT 'unterminated",
      "WITH x AS (SELECT 1) SELECT * FROM x",
      "  ",
    ])
      expect(validateShortQuery(bad).ok, bad).toBe(false);
  });
  it("refuses non-GET methods and invalid ShortQuery before any network call", async () => {
    const f = fakeOd({ tenants: { [AUTH_A]: {} } });
    const c = mk(f.fetch);
    await expect(
      c.request("PUT", "/patients/1", {}, { LName: "x" }),
    ).rejects.toMatchObject({ kind: "readonly" });
    await expect(
      c.shortQuery("SELECT 1; DELETE FROM patient"),
    ).rejects.toMatchObject({ kind: "readonly" });
    // @ts-expect-error write methods are not even typed
    await expect(c.request("POST", "/patients")).rejects.toMatchObject({
      kind: "readonly",
    });
    expect(f.log).toHaveLength(0);
  });
  it("requires an explicit office and never serializes credentials", () => {
    expect(
      () =>
        new OdClient({
          office: "",
          developerKey: "d",
          customerKey: "c",
          baseUrl: BASE,
        }),
    ).toThrow();
    expect(JSON.stringify(mk(fakeOd({ tenants: {} }).fetch))).not.toContain(
      "devA",
    );
  });
});

describe("pagination", () => {
  it("uses Limit<=100/Offset until a short page", async () => {
    const data = {
      patients: Array.from({ length: 250 }, (_, i) => ({ PatNum: i + 1 })),
    };
    const f = fakeOd({ tenants: { [AUTH_A]: data } });
    const c = mk(f.fetch);
    const it = c.pages("/patients", {}, { limit: 500 });
    let rows = 0;
    let r = await it.next();
    while (!r.done) {
      rows += r.value.length;
      r = await it.next();
    }
    expect(rows).toBe(250);
    expect(r.value).toEqual({ truncated: false, pages: 3, rows: 250 });
    expect(
      f.log.map((l) => [l.params.get("Limit"), l.params.get("Offset")]),
    ).toEqual([
      ["100", "0"],
      ["100", "100"],
      ["100", "200"],
    ]);
  });
  it("follows the page size the office actually uses", async () => {
    const data = {
      patients: Array.from({ length: 2300 }, (_, i) => ({ PatNum: i + 1 })),
    };
    const read = async (serverMax: number, reject = false) => {
      const f = fakeOd({ tenants: { [AUTH_A]: data } });
      const sizes: string[] = [];
      const c = mk(
        async (url, init) => {
          const u = new URL(url);
          const asked = Number(u.searchParams.get("Limit"));
          sizes.push(String(asked));
          if (reject && asked > 100)
            return new Response("Limit is too large", { status: 400 });
          u.searchParams.set("Limit", String(Math.min(asked, serverMax)));
          return f.fetch(u.toString(), init);
        },
        "a",
        { pageLimit: 1000 },
      );
      const it = c.pages("/patients");
      let n = 0;
      for (let r = await it.next(); ; r = await it.next()) {
        if (r.done) return { n, end: r.value.rows, requests: sizes.length };
        n += r.value.length;
      }
    };
    expect(await read(1000)).toEqual({ n: 2300, end: 2300, requests: 3 });
    expect(await read(100)).toEqual({ n: 2300, end: 2300, requests: 24 });
    expect(await read(1000, true)).toEqual({
      n: 2300,
      end: 2300,
      requests: 25,
    });
  });
  it("flags caps as truncated", async () => {
    const data = {
      patients: Array.from({ length: 250 }, (_, i) => ({ PatNum: i + 1 })),
    };
    const c = mk(fakeOd({ tenants: { [AUTH_A]: data } }).fetch);
    const it = c.pages("/patients", {}, { cap: 200 });
    let r = await it.next();
    while (!r.done) r = await it.next();
    expect(r.value.truncated).toBe(true);
  });
  it("a failed page throws with pagesFetched instead of returning a partial result", async () => {
    const data = {
      patients: Array.from({ length: 250 }, (_, i) => ({ PatNum: i + 1 })),
    };
    const f = fakeOd({
      tenants: { [AUTH_A]: data },
      fail: (q) =>
        q.params.get("Offset") === "100"
          ? new Response("boom", { status: 400 })
          : undefined,
    });
    const it = mk(f.fetch).pages("/patients");
    await it.next();
    await expect(it.next()).rejects.toMatchObject({
      kind: "bad_request",
      pagesFetched: 1,
    });
  });
  it("classifies refused and malformed replies", async () => {
    const f = fakeOd({
      tenants: { [AUTH_A]: syntheticPractice() },
      fail: (q) =>
        q.path === "/claims"
          ? new Response("{oops", { status: 200 })
          : undefined,
    });
    await expect(mk(f.fetch, "b").list("/patients")).rejects.toMatchObject({
      kind: "refused",
    });
    await expect(mk(f.fetch).list("/claims")).rejects.toMatchObject({
      kind: "malformed",
    });
  });
});

describe("retries, timeouts, cancellation", () => {
  it("retries transient 5xx/429 then succeeds", async () => {
    let calls = 0;
    const f = fakeOd({
      tenants: { [AUTH_A]: { providers: [{ ProvNum: 1 }] } },
      fail: () =>
        calls++ < 2
          ? new Response("busy", { status: calls === 1 ? 503 : 429 })
          : undefined,
    });
    expect(await mk(f.fetch).list("/providers")).toHaveLength(1);
    expect(calls).toBe(3);
  });
  it("does not retry 400", async () => {
    let calls = 0;
    const f = fakeOd({
      tenants: { [AUTH_A]: {} },
      fail: () => (calls++, new Response("no", { status: 400 })),
    });
    await expect(mk(f.fetch).list("/x")).rejects.toBeInstanceOf(OdError);
    expect(calls).toBe(1);
  });
  it("retries Open Dental's generic internal-error 400, which stays a bad_request when it persists", async () => {
    const generic = () =>
      Response.json(
        "An unexpected error occurred while processing your request.",
        { status: 400 },
      );
    let calls = 0;
    const once = fakeOd({
      tenants: { [AUTH_A]: { providers: [{ ProvNum: 1 }] } },
      fail: () => (calls++ < 1 ? generic() : undefined),
    });
    expect(await mk(once.fetch).list("/providers")).toHaveLength(1);
    expect(calls).toBe(2);
    let n = 0;
    const always = fakeOd({
      tenants: { [AUTH_A]: {} },
      fail: () => (n++, generic()),
    });
    await expect(
      mk(always.fetch, "a", { retries: 2 }).list("/x"),
    ).rejects.toMatchObject({ kind: "bad_request" });
    expect(n).toBe(3);
  });
  it("times out", async () => {
    const f = fakeOd({ tenants: { [AUTH_A]: { providers: [] } }, delayMs: 50 });
    await expect(
      mk(f.fetch, "a", { timeoutMs: 10, retries: 0 }).list("/providers"),
    ).rejects.toMatchObject({
      kind: "timeout",
    });
  });
  it("cancels", async () => {
    const ctrl = new AbortController();
    const f = fakeOd({ tenants: { [AUTH_A]: { providers: [] } }, delayMs: 50 });
    const p = mk(f.fetch, "a", { signal: ctrl.signal }).list("/providers");
    ctrl.abort();
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
  });
});

describe("office credentials and concurrency", () => {
  it("uses each office's own credentials", async () => {
    const f = fakeOd({
      tenants: {
        [AUTH_A]: { providers: [{ ProvNum: 1 }] },
        [AUTH_B]: { providers: [{ ProvNum: 2 }, { ProvNum: 3 }] },
      },
    });
    expect(await mk(f.fetch, "a").list("/providers")).toHaveLength(1);
    expect(await mk(f.fetch, "b").list("/providers")).toHaveLength(2);
    expect(f.log.map((l) => l.auth)).toEqual([AUTH_A, AUTH_B]);
  });
  it("caps at 4 in-flight per office, with independent office queues", async () => {
    const fA = fakeOd({
      tenants: { [AUTH_A]: { providers: [] } },
      delayMs: 20,
    });
    const fB = fakeOd({
      tenants: { [AUTH_B]: { providers: [] } },
      delayMs: 20,
    });
    const a = mk(fA.fetch, "conc-a");
    a.toJSON();
    const ca = new OdClient({
      office: "conc-a",
      developerKey: "devA",
      customerKey: "custA",
      baseUrl: BASE,
      fetch: fA.fetch,
    });
    const cb = new OdClient({
      office: "conc-b",
      developerKey: "devB",
      customerKey: "custB",
      baseUrl: BASE,
      fetch: fB.fetch,
    });
    await Promise.all([
      ...Array.from({ length: 12 }, () => ca.list("/providers")),
      ...Array.from({ length: 12 }, () => cb.list("/providers")),
    ]);
    expect(fA.maxInFlight).toBe(4);
    expect(fB.maxInFlight).toBe(4);
  });
});

describe("response body handling", () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const interrupted = () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc('[{"PatNum": 1}, {"Pat'));
          c.error(new Error("connection reset"));
        },
      }),
      { status: 200 },
    );
  const stalled = () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc("[{"));
        },
      }),
      { status: 200 },
    );

  it("an interrupted body is a retryable network failure, never an empty list", async () => {
    let calls = 0;
    const always = mk(
      async () => {
        calls++;
        return interrupted();
      },
      "a",
      { retries: 2 },
    );
    await expect(always.list("/patients")).rejects.toMatchObject({
      kind: "network",
    });
    expect(calls).toBe(3);
    let n = 0;
    const recovers = mk(
      async () => (n++ === 0 ? interrupted() : Response.json([{ PatNum: 7 }])),
      "a",
      { retries: 2 },
    );
    expect(await recovers.list("/patients")).toEqual([{ PatNum: 7 }]);
  });

  it("a stalled body times out (timeout covers the body read) and is retried", async () => {
    let calls = 0;
    const c = mk(
      async () => {
        calls++;
        return stalled();
      },
      "a",
      { timeoutMs: 30, retries: 1 },
    );
    await expect(c.list("/patients")).rejects.toMatchObject({
      kind: "timeout",
    });
    expect(calls).toBe(2);
  });

  it("cancellation during a stalled body read reports cancelled", async () => {
    const ctrl = new AbortController();
    const c = mk(async () => stalled(), "a", {
      timeoutMs: 10_000,
      signal: ctrl.signal,
    });
    const p = c.list("/patients");
    setTimeout(() => ctrl.abort(), 20);
    await expect(p).rejects.toMatchObject({ kind: "cancelled" });
  });

  it("a genuine empty array is a valid empty result; an empty body is not", async () => {
    const ok = mk(async () => new Response("[]", { status: 200 }));
    expect(await ok.list("/operatories")).toEqual([]);
    const it = ok.pages("/operatories");
    const r = await it.next();
    expect(r).toMatchObject({
      done: true,
      value: { truncated: false, rows: 0 },
    });
    let calls = 0;
    const blank = mk(
      async () => {
        calls++;
        return new Response("", { status: 200 });
      },
      "a",
      { retries: 1 },
    );
    await expect(blank.list("/operatories")).rejects.toMatchObject({
      kind: "empty_body",
    });
    expect(calls).toBe(2);
  });
});
