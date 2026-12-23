/** Server-only Microsoft 365 dependencies from the environment. */
import { createServerOnlyFn } from "@tanstack/react-start";

export const getMsDeps = createServerOnlyFn(async () => {
  const { getDb } = await import("@/lib/db");
  const { parseMsSettings } = await import("@/lib/msSettings");
  const db = (await getDb()) as unknown as import("@/server/sync/store").Db;
  return {
    db,
    settings: parseMsSettings(process.env).settings,
    fetch: (u: string, i?: RequestInit) => globalThis.fetch(u, i),
  };
});

export const getChatDeps = createServerOnlyFn(async () => {
  const ms = await getMsDeps();
  const { getConfig } = await import("@/server/core");
  const { parseAssistantSettings } = await import("@/lib/assistantSettings");
  const { anthropicModel } = await import("@/server/assistant/model");
  const { offices, report } = getConfig();
  const settings = parseAssistantSettings(process.env).settings;
  return {
    ms,
    tz: report.timezone,
    offices: offices.offices
      .filter((o) => o.status === "configured")
      .map((o) => ({ slug: o.slug, name: o.name })),
    model: () => anthropicModel(settings),
  };
});
