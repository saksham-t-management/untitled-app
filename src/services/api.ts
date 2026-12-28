import { databaseProblem, logMessage } from "@/server/db/problem";
import { createServerOnlyFn } from "@tanstack/react-start";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

export const methodNotAllowed = (allow: string) => () =>
  new Response(JSON.stringify({ error: "Method not allowed" }), {
    status: 405,
    headers: { "content-type": "application/json", allow },
  });

const processStartedAt = new Date(
  Date.now() - process.uptime() * 1000,
).toISOString();

/** Nonsecret build identity, plus the payments filter the loaded code produces. */
const buildInfo = createServerOnlyFn(async (timezone: string) => {
  const { odFilterValue } = await import("@/server/sync/engine");
  const { CHANGE_FILTERS } = await import("@/server/od/endpoints");
  const revision = [
    process.env.APP_REVISION,
    process.env.GIT_COMMIT_SHA,
    process.env.SOURCE_COMMIT,
  ].find((v) => v && /^[0-9a-f]{7,40}$/i.test(v.trim()));
  return {
    revision: revision?.trim() ?? null,
    processStartedAt,
    paymentsFilter: `${CHANGE_FILTERS.payments}=${odFilterValue(CHANGE_FILTERS.payments, new Date(), timezone)}`,
  };
});

export const handleHealth = createServerOnlyFn(async (request: Request) => {
  const { getConfig, resolveViewer, locationsPayload } = await import(
    "@/server/core"
  );
  const { report } = getConfig();
  let db = "unknown";
  let ref: string | undefined;
  try {
    const { getDb } = await import("@/lib/db");
    const { sql } = await import("drizzle-orm");
    const conn = await getDb();
    await conn.execute(sql`select 1`);
    const { readinessProblem } = await import("@/server/db/readiness");
    const p = await readinessProblem(
      conn as unknown as import("@/server/sync/store").Db,
    );
    db = p ? "not ready" : "ok";
    if (p) {
      console.error(`[db] health check ${p.logLine}`);
      ref = p.ref;
    }
  } catch {
    db = "unavailable";
  }
  const healthy =
    db === "ok" && !(report.production && report.errors.length > 0);
  const body: Record<string, unknown> = {
    status: healthy ? "ok" : "degraded",
    database: db,
    databaseRef: ref,
    time: new Date().toISOString(),
    build: await buildInfo(report.timezone),
  };
  const viewer = await resolveViewer(request.headers).catch(() => null);
  if (viewer?.ok) {
    const loc = await locationsPayload();
    body.offices = loc.offices.map((o) => ({
      slug: o.slug,
      status: o.status,
      label: o.sync?.label ?? null,
      health: o.sync?.health ?? null,
      publishedAt: o.sync?.snapshot?.publishedAt ?? null,
    }));
    body.configErrors = report.errors;
    if (loc.dbError) body.dbError = loc.dbError;
  }
  return json(healthy ? 200 : 503, body);
});

export const handleMe = createServerOnlyFn(async (request: Request) => {
  const { resolveViewer, audit } = await import("@/server/core");
  const v = await resolveViewer(request.headers);
  if (!v.ok) return json(v.status, { error: v.error, code: v.code });
  await audit("session_seen", { email: v.email, headers: request.headers });
  return json(200, v);
});

export const handleLocations = createServerOnlyFn(async (request: Request) => {
  const { resolveViewer, locationsPayload } = await import("@/server/core");
  const v = await resolveViewer(request.headers);
  if (!v.ok) return json(v.status, { error: v.error, code: v.code });
  return json(200, await locationsPayload());
});

/** Spec auth endpoints: replaced by platform sign-in (decision recorded). */
export const handleAuthReplaced = createServerOnlyFn(
  async (request: Request) => {
    const { audit } = await import("@/server/core");
    await audit("auth_endpoint_replaced", {
      headers: request.headers,
      detail: { path: new URL(request.url).pathname },
    });
    return json(404, {
      error:
        "Not available: sign-in and registration are handled by the AI Squared platform.",
    });
  },
);

const dbFailure = (e: unknown) => {
  console.error("[db]", logMessage(e));
  return json(500, {
    error: "Database unavailable; this is not the same as having no snapshot.",
    ref: databaseProblem(e)?.ref,
  });
};

/** Shared context for report reads (stored rows / caches only). */
export const reportContext = createServerOnlyFn(async (url: URL) => {
  const { getReportDeps } = await import("@/server/sync/runtime");
  const { getConfig } = await import("@/server/core");
  const { parseRangeRequest } = await import("@/lib/reports/ranges");
  const { practiceToday } = await import("@/lib/dates");
  const deps = await getReportDeps();
  const now = new Date();
  const req = parseRangeRequest(
    {
      preset: url.searchParams.get("preset"),
      from: url.searchParams.get("from"),
      to: url.searchParams.get("to"),
    },
    now,
    deps.tz,
  );
  return {
    deps,
    req,
    today: practiceToday(now, deps.tz),
    extended: getConfig().report.featureExtendedTabs,
  };
});

const wantsRefresh = (url: URL) =>
  /^(1|true|yes)$/i.test(url.searchParams.get("refresh") ?? "");

export const handleSync = createServerOnlyFn(async (request: Request) => {
  const { resolveViewer } = await import("@/server/core");
  const v = await resolveViewer(request.headers);
  if (!v.ok) return json(v.status, { error: v.error, code: v.code });
  const { collectStatuses } = await import("@/server/sync/status");
  const { runtimeState } = await import("@/server/sync/runtime");
  try {
    const offices = await collectStatuses();
    const { lastTickAt, lastTickError, draining } = runtimeState();
    return json(200, {
      offices,
      worker: { lastTickAt, lastTickError, draining },
    });
  } catch (e) {
    return dbFailure(e);
  }
});

export const handleSnapshot = createServerOnlyFn(async (request: Request) => {
  const { resolveViewer, audit } = await import("@/server/core");
  const v = await resolveViewer(request.headers);
  if (!v.ok) return json(v.status, { error: v.error, code: v.code });
  const url = new URL(request.url);
  const slug = url.searchParams.get("location");
  if (!slug) return json(400, { error: "location is required" });
  const { collectStatuses, requestRefresh, snapshotDetail } = await import(
    "@/server/sync/status"
  );
  try {
    let refresh: Awaited<ReturnType<typeof requestRefresh>> | null = null;
    const statuses = await collectStatuses();
    const status = statuses.find((s) => s.slug === slug);
    if (!status) return json(404, { error: "Unknown location" });
    if (wantsRefresh(url)) {
      refresh = await requestRefresh({ office: slug });
      await audit("sync_refresh", {
        email: v.email,
        headers: request.headers,
        detail: { office: slug },
      });
    }
    const detail = await snapshotDetail(slug);
    const current = refresh
      ? ((await collectStatuses()).find((s) => s.slug === slug) ?? status)
      : status;
    if (!detail) {
      const reason =
        current.keys === "pending"
          ? "Office is awaiting Open Dental keys; it is not fetched."
          : current.keys === "error"
            ? `Configuration error: ${current.configError}`
            : current.activity !== "idle"
              ? `No snapshot yet; pull is ${current.activity}${current.queuePosition ? ` (position ${current.queuePosition})` : ""}.`
              : current.lastError
                ? `No snapshot yet; last attempt failed: ${current.lastError}`
                : "No snapshot yet; the first pull has not run.";
      // The ledger and AR aging do not depend on the snapshot.
      const ctx = await reportContext(url);
      if ("error" in ctx.req) return json(400, { error: ctx.req.error });
      const { independentReport } = await import("@/server/reports/serve");
      return json(503, {
        error: "No snapshot",
        reason,
        independent: await independentReport(ctx.deps.db, {
          office: slug,
          range: ctx.req.range,
          today: ctx.today,
          settings: ctx.deps.report,
          tz: ctx.deps.tz,
        }),
        status: current,
        refresh,
      });
    }
    const ctx = await reportContext(url);
    if ("error" in ctx.req) return json(400, { error: ctx.req.error });
    const { officeReport } = await import("@/server/reports/serve");
    const report = await officeReport(ctx.deps.db, {
      office: slug,
      req: ctx.req,
      today: ctx.today,
      extended: ctx.extended,
      settings: ctx.deps.report,
      tasks: ctx.deps.tasks,
      tz: ctx.deps.tz,
    });
    return json(200, { status: current, ...detail, ...report, refresh });
  } catch (e) {
    return dbFailure(e);
  }
});

export const handleOverview = createServerOnlyFn(async (request: Request) => {
  const { resolveViewer, audit } = await import("@/server/core");
  const v = await resolveViewer(request.headers);
  if (!v.ok) return json(v.status, { error: v.error, code: v.code });
  const url = new URL(request.url);
  const { collectStatuses, requestRefresh } = await import(
    "@/server/sync/status"
  );
  try {
    let refresh = null;
    if (wantsRefresh(url)) {
      refresh = await requestRefresh({});
      await audit("sync_refresh_all", {
        email: v.email,
        headers: request.headers,
      });
    }
    const offices = await collectStatuses();
    const ctx = await reportContext(url);
    if ("error" in ctx.req) return json(400, { error: ctx.req.error });
    const report = await overviewPayload(offices, ctx);
    return json(200, {
      report,
      offices: offices.map(({ snapshot, ...s }) => ({
        ...s,
        snapshot: snapshot
          ? {
              generationId: snapshot.generationId,
              publishedAt: snapshot.publishedAt,
              complete: snapshot.complete,
              counts: snapshot.counts,
              findingCount: snapshot.findings.length,
            }
          : null,
      })),
      refresh,
    });
  } catch (e) {
    return dbFailure(e);
  }
});

export const overviewPayload = createServerOnlyFn(
  async (
    offices: Awaited<
      ReturnType<typeof import("@/server/sync/status").collectStatuses>
    >,
    ctx: Awaited<ReturnType<typeof reportContext>>,
  ) => {
    const { overviewOffice, sumOverview } = await import(
      "@/server/reports/serve"
    );
    const req = ctx.req as import("@/lib/reports/ranges").RangeRequest;
    const { readTotals, withTotals } = await import("@/server/reports/totals");
    const totals = await readTotals(ctx.deps.db, req.range);
    const now = new Date();
    const stored = await Promise.all(
      offices
        .filter((o) => o.keys === "configured")
        .map((o) =>
          overviewOffice(ctx.deps.db, o.slug, req, ctx.today, ctx.deps.tasks),
        ),
    );
    const rows = stored.map((r) => withTotals(r, totals.get(r.slug), now));
    const byName = new Map(offices.map((o) => [o.slug, o]));
    return {
      range: req.range,
      counts: {
        configured: offices.filter((o) => o.keys === "configured").length,
        pending: offices.filter((o) => o.keys === "pending").length,
        reporting: rows.filter((r) => r.reporting).length,
        failed: offices.filter(
          (o) =>
            o.keys === "error" ||
            (o.health === "failed" && !o.lastErrorPrevious),
        ).length,
        downloading: offices.filter((o) => o.activity !== "idle").length,
      },
      totals: sumOverview(rows),
      offices: rows.map((r) => ({
        ...r,
        name: byName.get(r.slug)?.name ?? r.slug,
      })),
    };
  },
);

export const handleArAging = createServerOnlyFn(async (request: Request) => {
  const { resolveViewer, audit } = await import("@/server/core");
  const v = await resolveViewer(request.headers);
  if (!v.ok) return json(v.status, { error: v.error, code: v.code });
  const url = new URL(request.url);
  const slug = url.searchParams.get("location");
  if (!slug) return json(400, { error: "location is required" });
  const { getReportDeps, kickReports } = await import("@/server/sync/runtime");
  try {
    const deps = await getReportDeps();
    const office = deps.offices.find((o) => o.slug === slug);
    if (!office) return json(404, { error: "Unknown location" });
    let refresh: { queued: boolean; reason?: string } | null = null;
    if (wantsRefresh(url)) {
      if (office.status !== "configured")
        refresh = { queued: false, reason: "Office is not configured" };
      else {
        await deps.tasks.enqueue(
          "ar",
          slug,
          { force: true, reason: "manual" },
          0,
        );
        kickReports();
        refresh = { queued: true };
        await audit("ar_refresh", {
          email: v.email,
          headers: request.headers,
          detail: { office: slug },
        });
      }
    }
    const { readAr } = await import("@/server/reports/ar");
    const active = await deps.tasks.active(slug);
    return json(200, {
      office: slug,
      arAging: await readAr(deps.db, slug),
      queued: active.some((t) => t.kind === "ar"),
      refresh,
    });
  } catch (e) {
    return dbFailure(e);
  }
});

/** External scheduler entry: Authorization: Bearer <SYNC_CRON_SECRET>. */
export const handleCronTick = createServerOnlyFn(async (request: Request) => {
  const secret = process.env.SYNC_CRON_SECRET?.trim();
  if (!secret) return json(404, { error: "Not configured" });
  const got = (request.headers.get("authorization") ?? "").replace(
    /^Bearer\s+/i,
    "",
  );
  const { timingSafeEqual, createHash } = await import("node:crypto");
  const h = (s: string) => createHash("sha256").update(s).digest();
  if (!timingSafeEqual(h(got), h(secret)))
    return json(401, { error: "Unauthorized" });
  const { getConfig } = await import("@/server/core");
  const { report } = getConfig();
  if (report.production && report.errors.length)
    return json(503, { error: "Server configuration is invalid." });
  const { tick } = await import("@/server/sync/runtime");
  void tick("cron");
  return json(202, { accepted: true });
});
