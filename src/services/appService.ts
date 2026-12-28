import { createServerFn } from "@tanstack/react-start";

export const getAppState = createServerFn({ method: "GET" }).handler(
  async () => {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess("read");
    const { getRequestHeaders } = await import("@tanstack/react-start/server");
    const { resolveViewer, locationsPayload, getConfig } = await import(
      "@/server/core"
    );
    const headers = new Headers(getRequestHeaders() as unknown as HeadersInit);
    const viewer = await resolveViewer(headers);
    if (!viewer.ok) return { viewer, locations: null, config: null };
    const { report } = getConfig();
    return {
      viewer,
      locations: await locationsPayload(),
      config: {
        production: report.production,
        errors: report.errors,
        warnings: report.warnings,
        openAccess: report.openAccess,
        allowedDomains: report.allowedDomains,
        timezone: report.timezone,
        featureExtendedTabs: report.featureExtendedTabs,
      },
    };
  },
);

/** Non-secret configuration status for the Settings page: set / unset only. */
export const getConfigStatus = createServerFn({ method: "GET" }).handler(
  async () => {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess("read");
    const { requireViewer, getConfig } = await import("@/server/core");
    await requireViewer();
    const { CONFIG_MANIFEST } = await import("@/lib/manifest");
    const { parseSyncSettings } = await import("@/lib/syncSettings");
    const { offices } = getConfig();
    const sync = parseSyncSettings(process.env).settings;
    const vars = CONFIG_MANIFEST.map((m) => ({
      name: m.name,
      set: !!process.env[m.name]?.trim(),
    }));
    const perOffice = offices.offices.map((o) => ({
      slug: o.slug,
      vars: ["DEVELOPER_KEY", "CUSTOMER_KEY", "NAME"].map((k) => ({
        name: `OD_LOC_${o.prefix}_${k}`,
        set: !!process.env[`OD_LOC_${o.prefix}_${k}`]?.trim(),
      })),
    }));
    return { vars, perOffice, effectiveSync: sync };
  },
);

export const getSyncStatus = createServerFn({ method: "GET" }).handler(
  async () => {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess("read");
    const { requireViewer } = await import("@/server/core");
    await requireViewer();
    const { collectStatuses } = await import("@/server/sync/status");
    const { runtimeState } = await import("@/server/sync/runtime");
    const { lastTickAt, lastTickError, dbProblem } = runtimeState();
    return {
      offices: await collectStatuses(),
      worker: { lastTickAt, lastTickError },
      database: dbProblem ?? null,
    };
  },
);

export const refreshSync = createServerFn({ method: "POST" })
  .inputValidator((input: { office?: string }) => ({
    office:
      typeof input?.office === "string" && input.office
        ? input.office
        : undefined,
  }))
  .handler(async ({ data }) => {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess("write");
    const { requireViewer, audit } = await import("@/server/core");
    const { viewer, headers } = await requireViewer();
    const { requestRefresh } = await import("@/server/sync/status");
    const res = await requestRefresh(data);
    await audit(data.office ? "sync_refresh" : "sync_refresh_all", {
      email: viewer.ok ? viewer.email : null,
      headers,
      detail: { office: data.office ?? "all", queued: res.queued.join(",") },
    });
    return res;
  });

export const getSnapshotDetail = createServerFn({ method: "GET" })
  .inputValidator((office: string) => String(office))
  .handler(async ({ data: office }) => {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess("read");
    const { requireViewer, getConfig } = await import("@/server/core");
    await requireViewer();
    if (!getConfig().offices.offices.some((o) => o.slug === office))
      throw new Error("Unknown location");
    const { snapshotDetail } = await import("@/server/sync/status");
    return snapshotDetail(office);
  });

type RangeInput = { preset?: string; from?: string; to?: string };
const rangeUrl = (r: RangeInput) => {
  const u = new URL("http://local/");
  for (const k of ["preset", "from", "to"] as const)
    if (typeof r?.[k] === "string" && r[k])
      u.searchParams.set(k, r[k] as string);
  return u;
};

/** Office dashboards: stored rows and caches only (never waits on Open Dental). */
export const getOfficeReport = createServerFn({ method: "GET" })
  .inputValidator((input: RangeInput & { office: string }) => ({
    office: String(input?.office ?? ""),
    preset: input?.preset,
    from: input?.from,
    to: input?.to,
  }))
  .handler(async ({ data }) => {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess("read");
    const { requireViewer, getConfig } = await import("@/server/core");
    await requireViewer();
    if (!getConfig().offices.offices.some((o) => o.slug === data.office))
      throw new Error("Unknown location");
    const { reportContext } = await import("@/services/api");
    const ctx = await reportContext(rangeUrl(data));
    if ("error" in ctx.req) throw new Error(ctx.req.error);
    const { officeReport } = await import("@/server/reports/serve");
    return officeReport(ctx.deps.db, {
      office: data.office,
      req: ctx.req,
      today: ctx.today,
      extended: ctx.extended,
      settings: ctx.deps.report,
      tasks: ctx.deps.tasks,
      tz: ctx.deps.tz,
    });
  });

/** Ledger and AR aging for an office that has no published snapshot yet. */
export const getIndependentReport = createServerFn({ method: "GET" })
  .inputValidator((input: RangeInput & { office: string }) => ({
    office: String(input?.office ?? ""),
    preset: input?.preset,
    from: input?.from,
    to: input?.to,
  }))
  .handler(async ({ data }) => {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess("read");
    const { requireViewer, getConfig } = await import("@/server/core");
    await requireViewer();
    if (!getConfig().offices.offices.some((o) => o.slug === data.office))
      throw new Error("Unknown location");
    const { reportContext } = await import("@/services/api");
    const ctx = await reportContext(rangeUrl(data));
    if ("error" in ctx.req) throw new Error(ctx.req.error);
    const { independentReport } = await import("@/server/reports/serve");
    return independentReport(ctx.deps.db, {
      office: data.office,
      range: ctx.req.range,
      today: ctx.today,
      settings: ctx.deps.report,
      tz: ctx.deps.tz,
    });
  });

export const getOverviewReport = createServerFn({ method: "GET" })
  .inputValidator((input: RangeInput) => ({
    preset: input?.preset,
    from: input?.from,
    to: input?.to,
  }))
  .handler(async ({ data }) => {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess("read");
    const { requireViewer } = await import("@/server/core");
    await requireViewer();
    const { reportContext, overviewPayload } = await import("@/services/api");
    const ctx = await reportContext(rangeUrl(data));
    if ("error" in ctx.req) throw new Error(ctx.req.error);
    const { collectStatuses } = await import("@/server/sync/status");
    return overviewPayload(await collectStatuses(), ctx);
  });

/** Queue an AR aging refresh and return immediately. */
export const refreshArAging = createServerFn({ method: "POST" })
  .inputValidator((office: string) => String(office))
  .handler(async ({ data: office }) => {
    const { requireAppAccess } = await import("@/server/protectedServerFn");
    await requireAppAccess("write");
    const { requireViewer, audit } = await import("@/server/core");
    const { viewer, headers } = await requireViewer();
    const { getReportDeps, kickReports } = await import(
      "@/server/sync/runtime"
    );
    const deps = await getReportDeps();
    const o = deps.offices.find((x) => x.slug === office);
    if (!o) throw new Error("Unknown location");
    if (o.status !== "configured")
      return { queued: false, reason: "Office is not configured" };
    await deps.tasks.enqueue(
      "ar",
      office,
      { force: true, reason: "manual" },
      0,
    );
    kickReports();
    await audit("ar_refresh", {
      email: viewer.ok ? viewer.email : null,
      headers,
      detail: { office },
    });
    return { queued: true };
  });
