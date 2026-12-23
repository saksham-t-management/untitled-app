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
