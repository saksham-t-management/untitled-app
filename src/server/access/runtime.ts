import { createServerOnlyFn } from "@tanstack/react-start";

export const getAccessDeps = createServerOnlyFn(async () => {
  const { getDb } = await import("@/lib/db");
  const { parseAccessSettings } = await import("@/lib/accessSettings");
  const { mailerFromEnv } = await import("@/server/stage4/mail");
  const db = (await getDb()) as unknown as import("@/server/sync/store").Db;
  return {
    db,
    settings: parseAccessSettings(process.env),
    mailer: mailerFromEnv(process.env),
    publicUrl: process.env.PUBLIC_URL?.trim() || null,
  };
});
