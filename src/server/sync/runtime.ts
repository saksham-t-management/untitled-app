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
    mailDraining?: boolean;
    indexDraining?: boolean;
    lastMailAt?: string | null;
    lastMailError?: string | null;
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

/**
 * Microsoft 365 lane: personal Inbox sync. Independent of Open
 * Dental (runs even with SYNC_ENABLED=false) and of anyone being signed in.
 */
export const mailLaneTick = createServerOnlyFn(async (reason: string) => {
  if (state.mailDraining) return { skipped: true };
  state.mailDraining = true;
  try {
    const { getConfig } = await import("@/server/core");
    const { report } = getConfig();
    if (report.production && report.errors.length)
      throw new Error("configuration invalid; mail sync paused");
    const { getMsDeps } = await import("@/server/ms/runtime");
    const d = await getMsDeps();
    // Update 1: retire the removed organization feature even without credentials.
    const { ensureRetired } = await import("@/server/ms/retire");
    await ensureRetired(d);
    if (!d.settings.configured) return { skipped: true, notConfigured: true };
    const { mailTick } = await import("@/server/ms/mail");
    const r = await mailTick(d, { workerId });
    state.lastMailAt = new Date().toISOString();
    state.lastMailError = null;
    return { reason, ...r };
  } catch (e) {
    // Message only: never bodies, tokens, URLs or headers.
    state.lastMailError = (e as Error).message.slice(0, 200);
    console.error(`[mail] tick failed: ${state.lastMailError}`);
    return { error: state.lastMailError };
  } finally {
    state.mailDraining = false;
  }
});

/** Patient lookup upkeep: rebuild offices whose published generation changed. Never pulls. */
export const patientIndexTick = createServerOnlyFn(async (reason: string) => {
  if (state.indexDraining) return { skipped: true };
  state.indexDraining = true;
  try {
    const { getDb } = await import("@/lib/db");
    const { getConfig } = await import("@/server/core");
    const { patientIndexUpkeep } = await import(
      "@/server/assistant/patientIndex"
    );
    const db = (await getDb()) as unknown as import("@/server/sync/store").Db;
    const rebuilt = await patientIndexUpkeep(
      db,
      getConfig().offices.offices.map((o) => o.slug),
    );
    return { reason, rebuilt };
  } catch (e) {
    console.error(`[patient-index] upkeep failed: ${(e as Error).name}`);
    return { error: true };
  } finally {
    state.indexDraining = false;
  }
});

/** Schedule due offices, then drain the queue. Re-entrant calls are no-ops. */
export const tick = createServerOnlyFn(async (reason: string) => {
  // The report lane runs on its own: a long sync never delays report upkeep.
  setTimeout(() => void reportTick(reason), 0);
  setTimeout(() => void opsTick(reason), 0);
  setTimeout(() => void mailLaneTick(reason), 0);
  setTimeout(() => void patientIndexTick(reason), 0);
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
  // Patient lookup index: at boot and every five minutes when a snapshot changed.
  setTimeout(() => {
    void patientIndexTick("boot");
    setInterval(() => void patientIndexTick("interval"), 300000).unref?.();
  }, s.bootDelaySec * 1000).unref?.();
  // Mail lane starts at boot regardless of Open Dental sync; checks every 15 s, polls per MAIL_POLL_SECONDS.
  setTimeout(() => {
    void mailLaneTick("boot");
    setInterval(() => void mailLaneTick("interval"), 15000).unref?.();
  }, s.bootDelaySec * 1000).unref?.();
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

export const kickMail = createServerOnlyFn(() => {
  setTimeout(() => void mailLaneTick("check now"), 0);
});

export const kick = createServerOnlyFn(() => {
  setTimeout(() => void tick("refresh"), 0);
});

export const kickReports = createServerOnlyFn(() => {
  setTimeout(() => void reportTick("refresh"), 0);
});

export const runtimeState = () => ({ ...state });
