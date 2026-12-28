def sub(path,pairs):
    t=open(path).read()
    for a,b,*n in pairs:
        k=n[0] if n else 1
        assert t.count(a)==k,(path,t.count(a),a[:90])
        t=t.replace(a,b)
    open(path,'w').write(t)
c='src/server/od/client.ts'
sub(c,[
("export class OdError extends Error {","""/**
 * Whether more rows may follow. Offices return up to 100 or up to 1,000 rows
 * per request depending on their API permissions and version, whatever was
 * asked for, so either size can be a full page; any other size is the last.
 */
export const mayHaveMore = (rows: number) => rows === 100 || rows === 1000;
export const MAX_PAGE = 1000;

/** The office's own connection to Open Dental is down: nothing can be read. */
export const isOfficeOffline = (e: unknown) =>
  e instanceof OdError && /e-?connector/i.test(e.detail);

export class OdError extends Error {"""),
("  concurrency?: number;\n  signal?: AbortSignal;\n  /** Shared","  concurrency?: number;\n  /** Rows asked for per page (100–1000); offices that allow fewer send fewer. */\n  pageLimit?: number;\n  signal?: AbortSignal;\n  /** Shared"),
("      signal: opts.signal,\n      pacer","      pageLimit: Math.min(MAX_PAGE, Math.max(100, opts.pageLimit ?? 100)),\n      signal: opts.signal,\n      pacer"),
("""    const limit = Math.min(100, Math.max(1, opts.limit ?? 100));""","""    let limit =
      (opts.limit ?? 100) >= 100 ? this.o.pageLimit : Math.max(1, opts.limit ?? 1);"""),
("""        const err = e as OdError;
        err.pagesFetched""","""        const err = e as OdError;
        // A large page may be too slow or not accepted: read the same rows in small ones.
        if (
          limit > 100 &&
          ["timeout", "server", "bad_request"].includes(err.kind) &&
          !isOfficeOffline(err)
        ) {
          limit = 100;
          continue;
        }
        err.pagesFetched"""),
("      if (rows.length < limit) return { truncated: false, pages, rows: offset };","""      if (limit > 100 ? !mayHaveMore(rows.length) : rows.length < limit)
        return { truncated: false, pages, rows: offset };"""),
])
sub('src/server/sync/runner.ts',[("    concurrency: deps.settings.odConcurrency,\n","    concurrency: deps.settings.odConcurrency,\n    pageLimit: deps.settings.odPageLimit,\n")])
sub('src/lib/syncSettings.ts',[("  odConcurrency: {","  odPageLimit: {\n    env: \"OD_PAGE_LIMIT\",\n    def: 1000,\n    min: 100,\n    max: 1000,\n    whole: true,\n  },\n  odConcurrency: {")])
sub('src/lib/manifest.ts',[('  OD_CONCURRENCY: "','  OD_PAGE_LIMIT:\n    "Rows asked for per page (100–1000). Offices that allow only 100 send 100 and are paged accordingly",\n  OD_CONCURRENCY: "')])
sub('.env.example',[("OD_CONCURRENCY=4\n","OD_CONCURRENCY=4\nOD_PAGE_LIMIT=1000\n")])
sub('src/server/reports/ledger.ts',[
(" * provider, stored per calendar month. ShortQuery returns at most 100 rows per\n * call,"," * provider, stored per calendar month. ShortQuery returns at most 100 or 1,000\n * rows per call depending on the office,"),
("export const SHORT_QUERY_PAGE = 100;\n\n",""),
("/** Run one ShortQuery to completion with explicit 100-row paging. */","/** Run one ShortQuery to completion, whatever page size the office uses. */"),
("""    if (rows.length > SHORT_QUERY_PAGE)
      throw new OdError("malformed", "ShortQuery returned more than 100 rows");""","""    if (rows.length > MAX_PAGE)
      throw new OdError(
        "malformed",
        `ShortQuery returned more than ${MAX_PAGE} rows`,
      );"""),
("    if (rows.length < SHORT_QUERY_PAGE) return out;","    if (!mayHaveMore(rows.length)) return out;"),
('import { type OdClient, OdError } from "@/server/od/client";','import {\n  MAX_PAGE,\n  mayHaveMore,\n  type OdClient,\n  OdError,\n} from "@/server/od/client";'),
])
sub('src/server/reports/qr62314.ts',[
("const PAGE = 100;\n",""),
("""        if (got.length > PAGE)
          throw new OdError("malformed", "QR62314 page larger than 100 rows");""","""        if (got.length > MAX_PAGE)
          throw new OdError(
            "malformed",
            `QR62314 page larger than ${MAX_PAGE} rows`,
          );"""),
("        if (got.length < PAGE) break;","        if (!mayHaveMore(got.length)) break;"),
('import { OdError, type OdClient } from "@/server/od/client";','import {\n  MAX_PAGE,\n  mayHaveMore,\n  OdError,\n  type OdClient,\n} from "@/server/od/client";'),
])
sub('src/server/reports/ar.ts',[
(" * AR aging from GET reports/Aging (DateAsOf, Limit=1000, Offset by 1000)."," * AR aging from GET reports/Aging (DateAsOf, Limit=1000). Some offices send only\n * 100 rows per page, so the offset follows the rows actually received."),
("      Offset: page * AR_PAGE,","      Offset: rows.length,"),
("    if (batch.length < AR_PAGE) return rows;","    if (!mayHaveMore(batch.length)) return rows;"),
("export const AR_MAX_PAGES = 500;","export const AR_MAX_PAGES = 500;\n/** Open Dental computes the whole report for each page; about 30 s at some offices. */\nexport const AR_TIMEOUT_MS = 120_000;"),
('import type { OdClient } from "@/server/od/client";','import { mayHaveMore, type OdClient } from "@/server/od/client";'),
])
sub('src/server/reports/worker.ts',[
("  lane: number = LANE.report,\n) {","  lane: number = LANE.report,\n  minTimeoutMs = 0,\n) {"),
("    timeoutMs: deps.sync.odTimeoutMs,","    timeoutMs: Math.max(deps.sync.odTimeoutMs, minTimeoutMs),"),
("""  return refreshAr(
    deps.db,
    clientFor(deps, office, signal),""","""  return refreshAr(
    deps.db,
    clientFor(deps, office, signal, LANE.report, AR_TIMEOUT_MS),"""),
('import { arIsStale,','import { AR_TIMEOUT_MS, arIsStale,'),
])
e='src/server/sync/engine.ts'
sub(e,[
('import { OdError, type OdClient, type Params } from "@/server/od/client";','import {\n  isOfficeOffline,\n  mayHaveMore,\n  OdError,\n  type OdClient,\n  type Params,\n} from "@/server/od/client";'),
("        if (rows.length < 100)","        if (!mayHaveMore(rows.length))"),
("""          if (mustStop(e)) throw e;
          failed.push(p);
        }
      },
      ctx.signal,
    );
    const dropped""","""          if (mustStop(e) || isOfficeOffline(e)) throw e;
          failed.push(p);
        }
      },
      ctx.signal,
    );
    const dropped"""),
("            if (mustStop(first)) throw first;","            if (mustStop(first) || isOfficeOffline(first)) throw first;"),
("              if (mustStop(e)) throw e;\n              dropped.push(p);","              if (mustStop(e) || isOfficeOffline(e)) throw e;\n              dropped.push(p);"),
("          if (mustStop(e)) throw e;\n          failedPays.push(payNum);","          if (mustStop(e) || isOfficeOffline(e)) throw e;\n          failedPays.push(payNum);"),
("            if (mustStop(e)) throw e;\n            // A deleted","            if (mustStop(e) || isOfficeOffline(e)) throw e;\n            // A deleted"),
("        if (mustStop(e)) throw e;\n        claimFails++;","        if (mustStop(e) || isOfficeOffline(e)) throw e;\n        claimFails++;"),
("        if (mustStop(e)) throw e;\n        if (isDeleted","        if (mustStop(e) || isOfficeOffline(e)) throw e;\n        if (isDeleted"),
("          if (mustStop(e)) throw e;\n          if (isDeleted","          if (mustStop(e) || isOfficeOffline(e)) throw e;\n          if (isDeleted"),
])
# optional tables during an outage must stop the pull too
sub(e,[("          return { ok: x.ok, kind: x.error?.kind, error: x.error?.message };","          if (x.error && isOfficeOffline(x.error)) throw x.error;\n          return { ok: x.ok, kind: x.error?.kind, error: x.error?.message };")])
p='src/server/od/__tests__/client.test.ts'
t=open(p).read()
m='  it("flags caps as truncated", async () => {'
t=t.replace(m,'''  it("follows the page size the office actually uses", async () => {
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
    expect(await read(1000, true)).toEqual({ n: 2300, end: 2300, requests: 25 });
  });
'''+m,1)
open(p,'w').write(t)
p='src/server/sync/__tests__/resume.test.ts'
t=open(p).read()
m='    it("a worker that lost its job cannot'
t=t.replace(m,'''    it("an office going offline stops the pull and keeps its progress", async () => {
      let n = 0;
      const down = rig("offline", practice(), undefined, {
        fail: (q) =>
          q.path === "/claimprocs" && ++n > 3
            ? Response.json("The office's eConnector is not running.", {
                status: 400,
              })
            : undefined,
      });
      const a = await runFullSync(down.ctx);
      expect(a.status).toBe("failed");
      expect(a.error).toMatch(/eConnector is not running/);
      const b = await runFullSync(rig("offline", practice()).ctx);
      expect(b).toMatchObject({
        status: "published",
        generationId: a.generationId,
      });
    });

'''+m,1)
open(p,'w').write(t)
