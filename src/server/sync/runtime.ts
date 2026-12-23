import { createServerOnlyFn } from "@tanstack/react-start";

type G = typeof globalThis & {
  __tmSync?: {
    started: boolean;
    draining: boolean;
    lastTickAt: string | null;
    lastTickError: string | null;
  };
};
const g = globalThis as G;
g.__tmSync ??= {
  started: false,
  draining: false,
  lastTickAt: null,
  lastTickError: null,
};
const state = g.__tmSync;

export const workerId = `w-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

export const getDeps = createServerOnlyFn(async () => {
  const { getDb } = await import("@/lib/db");
  const { parseSyncSettings } = await import("@/lib/syncSettings");
  const { getConfig } = await import("@/server/core");
  const { createSyncStore } = await import("@/server/sync/store");
  const { createQueue } = await import("@/server/sync/queue");
  const db = (await getDb()) as unknown as import("@/server/sync/store").Db;
  const { offices, report } = getConfig();
  return {
    store: createSyncStore(db),
    queue: createQueue(db),
    offices: offices.offices,
    settings: parseSyncSettings(process.env).settings,
    tz: report.timezone,
    workerId,
    log: (m: string) => console.log(m),
  };
});

/** Schedule due offices, then drain the queue. Re-entrant calls are no-ops. */
export const tick = createServerOnlyFn(async (reason: string) => {
  if (state.draining) return { skipped: true };
  state.draining = true;
  try {
    const { getConfig } = await import("@/server/core");
    const { report } = getConfig();
    if (report.production && report.errors.length)
      throw new Error("configuration invalid; sync paused");
    const deps = await getDeps();
    if (!deps.settings.enabled) return { skipped: true, disabled: true };
    const { scheduleDue, drain } = await import("@/server/sync/runner");
    const queued = await scheduleDue(deps);
    const results = await drain(deps);
    state.lastTickAt = new Date().toISOString();
    state.lastTickError = null;
    await recordTick(reason).catch(() => undefined);
    return { queued, results };
  } catch (e) {
    state.lastTickError = (e as Error).message;
    console.error(`[sync] tick failed: ${(e as Error).message}`);
    return { error: (e as Error).message };
  } finally {
    state.draining = false;
  }
});

const recordTick = createServerOnlyFn(async (reason: string) => {
  const { getDb } = await import("@/lib/db");
  const { appSettings } = await import("@/server/db/schema");
  const db = await getDb();
  const value = { at: new Date().toISOString(), reason, workerId };
  await db
    .insert(appSettings)
    .values({ key: "sync.lastTick", value, updatedBy: "worker" })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value, updatedAt: new Date() },
    });
});

/** Start the in-process scheduler once per process (boot delay, then periodic ticks). */
export const startBackground = createServerOnlyFn(async () => {
  if (state.started) return;
  state.started = true;
  if (!process.env.DATABASE_URL) return;
  const { parseSyncSettings } = await import("@/lib/syncSettings");
  const s = parseSyncSettings(process.env).settings;
  if (!s.enabled) return;
  setTimeout(() => {
    void tick("boot");
    setInterval(() => void tick("interval"), s.tickSec * 1000).unref?.();
  }, s.bootDelaySec * 1000).unref?.();
});

export const kick = createServerOnlyFn(() => {
  setTimeout(() => void tick("refresh"), 0);
});

export const runtimeState = () => ({ ...state });
