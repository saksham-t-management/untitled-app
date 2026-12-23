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
    const { lastTickAt, lastTickError } = runtimeState();
    return {
      offices: await collectStatuses(),
      worker: { lastTickAt, lastTickError },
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
