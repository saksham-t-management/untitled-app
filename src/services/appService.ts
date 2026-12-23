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
    const { CONFIG_MANIFEST } = await import("@/lib/manifest");
    const { getConfig } = await import("@/server/core");
    const { offices } = getConfig();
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
    return { vars, perOffice };
  },
);
