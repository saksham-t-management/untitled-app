import { createServerOnlyFn } from "@tanstack/react-start";

type G = typeof globalThis & {
  __tmSync?: {
    started: boolean;
    draining: boolean;
    lastTickAt: string | null;
    lastTickError: string | null;
    reportsDraining?: boolean;
    opsDraining?: boolean;
    lastOpsAt?: string | null;
    lastOpsError?: string | null;
    lastArCheckAt?: number;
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
    onPublished: async (office: string) => {
      const { createTaskQueue } = await import("@/server/reports/tasks");
      const tasks = createTaskQueue(db);
      await tasks.enqueue("views", office, { reason: "published" }, 20);
      // AR freshness is checked after every office pull.
      await tasks.enqueue("ar", office, { reason: "after pull" }, 70);
      setTimeout(() => void reportTick("published"), 0);
    },
  };
});

export const getReportDeps = createServerOnlyFn(async () => {
  const { getDb } = await import("@/lib/db");
  const { parseSyncSettings } = await import("@/lib/syncSettings");
  const { parseReportSettings } = await import("@/lib/reportSettings");
  const { getConfig } = await import("@/server/core");
  const { createTaskQueue } = await import("@/server/reports/tasks");
  const db = (await getDb()) as unknown as import("@/server/sync/store").Db;
  const { offices, report } = getConfig();
  const { parseStage4Settings } = await import("@/lib/stage4Settings");
  return {
    db,
    tasks: createTaskQueue(db),
    offices: offices.offices,
    sync: parseSyncSettings(process.env).settings,
    report: parseReportSettings(process.env).settings,
    s4: parseStage4Settings(process.env).settings,
    tz: report.timezone,
    workerId,
    log: (m: string) => console.log(m),
  };
});

export const getOpsDeps = createServerOnlyFn(async () => {
  const base = await getReportDeps();
  const { createTaskQueue, OPS_KINDS } = await import("@/server/reports/tasks");
  const { mailerFromEnv } = await import("@/server/stage4/mail");
  return {
    ...base,
    s4: base.s4,
    ops: createTaskQueue(base.db, OPS_KINDS),
    mailer: mailerFromEnv(process.env),
  };
});

/** Stage 4 operations lane (cutoffs, deliveries, freezes, data checks); checks every minute. */
export const opsTick = createServerOnlyFn(async (reason: string) => {
  if (state.opsDraining) return { skipped: true };
  state.opsDraining = true;
  try {
    const { getConfig } = await import("@/server/core");
    const { report } = getConfig();
    if (report.production && report.errors.length)
      throw new Error("configuration invalid; report operations paused");
    // Microsoft 365 directory upkeep (independent of Open Dental; failures are recorded, not thrown).
    try {
      const { getMsDeps } = await import("@/server/ms/runtime");
      const { msTick } = await import("@/server/ms/service");
      await msTick(await getMsDeps());
    } catch (e) {
      console.error(`[ms] tick failed: ${(e as Error).message}`);
    }
    const deps = await getOpsDeps();
    if (!deps.sync.enabled) return { skipped: true, disabled: true };
    const { opsStep } = await import("@/server/stage4/ops");
    const r = await opsStep(deps);
    state.lastOpsAt = new Date().toISOString();
    state.lastOpsError = null;
    return { reason, ...r };
  } catch (e) {
    state.lastOpsError = (e as Error).message;
    console.error(`[ops] tick failed: ${(e as Error).message}`);
    return { error: (e as Error).message };
  } finally {
    state.opsDraining = false;
  }
});

export const kickOps = createServerOnlyFn(() => {
  setTimeout(() => void opsTick("manual"), 0);
});

/** Report upkeep lane (views, ledger, AR); independent of the sync lane. */
export const reportTick = createServerOnlyFn(async (reason: string) => {
  if (state.reportsDraining) return { skipped: true };
  state.reportsDraining = true;
  try {
    const { getConfig } = await import("@/server/core");
    const { report } = getConfig();
    if (report.production && report.errors.length)
      throw new Error("configuration invalid; report upkeep paused");
    const deps = await getReportDeps();
    if (!deps.sync.enabled) return { skipped: true, disabled: true };
    const { scheduleReportTasks, drainTasks } = await import(
      "@/server/reports/worker"
    );
    const now = Date.now();
    const arCheck =
      reason === "boot" ||
      !state.lastArCheckAt ||
      now - state.lastArCheckAt >= deps.report.arCheckHours * 3600000;
    if (arCheck) state.lastArCheckAt = now;
    await scheduleReportTasks(deps, { arCheck });
    return { results: await drainTasks(deps) };
  } catch (e) {
    console.error(`[reports] tick failed: ${(e as Error).message}`);
    return { error: (e as Error).message };
  } finally {
    state.reportsDraining = false;
  }
});

/** Schedule due offices, then drain the queue. Re-entrant calls are no-ops. */
export const tick = createServerOnlyFn(async (reason: string) => {
  // The report lane runs on its own: a long sync never delays report upkeep.
  setTimeout(() => void reportTick(reason), 0);
  setTimeout(() => void opsTick(reason), 0);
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
    // Independent report interval (also fires while a sync tick is draining).
    setInterval(() => void reportTick("interval"), s.tickSec * 1000).unref?.();
    // Stage 4 operations check every minute in practice time (independent lane).
    setInterval(() => void opsTick("interval"), 60000).unref?.();
  }, s.bootDelaySec * 1000).unref?.();
});

export const kick = createServerOnlyFn(() => {
  setTimeout(() => void tick("refresh"), 0);
});

export const kickReports = createServerOnlyFn(() => {
  setTimeout(() => void reportTick("refresh"), 0);
});

export const runtimeState = () => ({ ...state });
