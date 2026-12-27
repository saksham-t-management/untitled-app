import { prepareRows } from "@/lib/resources";
import type { SyncSettings } from "@/lib/syncSettings";
import type { SyncFinding } from "@/server/db/schema";
import { OdError, type OdClient, type Params } from "@/server/od/client";
import {
  CHANGE_FILTERS,
  CRITICAL_GLOBALS,
  DATE_ONLY_FILTERS,
  GLOBAL_RESOURCES,
  OD_PATHS,
  PATIENT_HISTORY,
} from "@/server/od/endpoints";
import type { SyncStore } from "@/server/sync/store";

export type EngineCtx = {
  office: string;
  client: OdClient;
  store: SyncStore;
  settings: SyncSettings;
  tz: string;
  now?: () => Date;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  /** Sanitized diagnostics only: office, endpoint, filter and attempt ids. */
  log?: (msg: string) => void;
};

export type SyncResult = {
  status: "published" | "stale" | "rejected" | "failed";
  mode: "full" | "incremental";
  generationId: number | null;
  findings: SyncFinding[];
  error?: string;
  needsFull?: boolean;
  verified: boolean;
};

class Rejected extends Error {}

/** Open Dental local datetime "yyyy-MM-dd HH:mm:ss" in the practice timezone. */
export function odDateTime(d: Date, tz: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}
const odDate = (d: Date, tz: string) => odDateTime(d, tz).slice(0, 10);
/** Change-filter value in the format Open Dental documents for that filter. */
export const odFilterValue = (filter: string, d: Date, tz: string) =>
  DATE_ONLY_FILTERS.has(filter) ? odDate(d, tz) : odDateTime(d, tz);
const daysAgo = (now: Date, n: number) =>
  new Date(now.getTime() - n * 86400000);

async function pool<T>(
  items: T[],
  n: number,
  fn: (x: T) => Promise<void>,
  signal?: AbortSignal,
) {
  let i = 0;
  const workers = Array.from(
    { length: Math.min(n, items.length) },
    async () => {
      while (i < items.length) {
        if (signal?.aborted) throw new OdError("cancelled", "cancelled");
        const x = items[i++];
        await fn(x);
      }
    },
  );
  await Promise.all(workers);
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function makeRun(ctx: EngineCtx, gen: number) {
  const { client, store, office, settings } = ctx;
  const findings: SyncFinding[] = [];
  const failures: Array<{ resource: string; error: string }> = [];
  let verified = false;
  /** Resources actually retrieved in (or carried into) this generation. */
  const known = new Set<string>();

  /** Sweep one paged resource into the generation; never hides a failed page. */
  async function sweep(
    resource: string,
    path: string,
    params: Params,
    cap: number,
    onRows?: (rows: Record<string, unknown>[]) => void,
    window?: { from: string | null; to: string | null },
  ): Promise<{
    ok: boolean;
    truncated: boolean;
    rows: number;
    error?: OdError;
  }> {
    const startedAt = new Date();
    const it = client.pages(path, params, { cap });
    let rows = 0;
    let pages = 0;
    try {
      for (;;) {
        const n = await it.next();
        if (n.done) {
          verified = true;
          known.add(resource);
          await store.recordPull({
            generationId: gen,
            office,
            resource,
            status: n.value.truncated ? "partial" : "ok",
            rows,
            pages: n.value.pages,
            rangeFrom: window?.from ?? null,
            rangeTo: window?.to ?? null,
            startedAt,
          });
          if (n.value.truncated)
            findings.push({
              code: "truncated_sweep",
              severity: "gap",
              resource,
              count: rows,
              detail: `${resource} stopped at the cap of ${cap} rows; older or further rows were not retrieved.`,
            });
          return { ok: true, truncated: n.value.truncated, rows };
        }
        pages++;
        const prepared = prepareRows(resource, n.value);
        await store.write(gen, office, resource, prepared.rows);
        rows += n.value.length;
        onRows?.(n.value);
      }
    } catch (e) {
      const err =
        e instanceof OdError ? e : new OdError("network", (e as Error).message);
      if (err.kind === "cancelled") throw err;
      if (pages > 0 || err.kind !== "refused") verified = verified || pages > 0;
      await store.recordPull({
        generationId: gen,
        office,
        resource,
        status: "failed",
        rows,
        pages,
        rangeFrom: window?.from ?? null,
        rangeTo: window?.to ?? null,
        startedAt,
        error: err.message.slice(0, 500),
      });
      failures.push({ resource, error: err.message.slice(0, 300) });
      return { ok: false, truncated: false, rows, error: err };
    }
  }

  async function collectAll(path: string, params: Params, limit: number) {
    const out: Record<string, unknown>[] = [];
    for await (const page of client.pages(path, params, { limit }))
      out.push(...page);
    return out;
  }

  /** Whole history for one patient; throws if any page fails. */
  async function fetchHistory(
    patNum: number,
    resources: readonly string[],
    limit = 100,
  ) {
    const by: Record<string, ReturnType<typeof prepareRows>["rows"]> = {};
    for (const r of resources) {
      const raw = await collectAll(`/${r}`, { PatNum: patNum }, limit);
      by[r] = prepareRows(r, raw).rows;
    }
    return by;
  }

  /**
   * Fan-out with retry-after-delay, single-row fallback, then drop. Dropped
   * patients are recorded with their full target list so the next pull
   * (incremental or full) retries them.
   */
  async function patientHistories(
    patNums: number[],
    resources: readonly string[],
    code = "patient_history_dropped",
    inheritedFrom?: number,
  ) {
    const failed: number[] = [];
    const fetchOne = async (p: number, limit?: number) => {
      const by = await fetchHistory(p, resources, limit);
      await store.replacePatient(gen, office, p, by);
      verified = true;
      for (const r of resources) known.add(r);
    };
    await pool(
      patNums,
      settings.odConcurrency,
      async (p) => {
        try {
          await fetchOne(p);
        } catch (e) {
          if ((e as OdError).kind === "cancelled") throw e;
          failed.push(p);
        }
      },
      ctx.signal,
    );
    const dropped: number[] = [];
    if (failed.length) {
      await (ctx.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(
        settings.retryDelaySec * 1000,
      );
      await pool(
        failed,
        settings.odConcurrency,
        async (p) => {
          try {
            await fetchOne(p);
          } catch {
            try {
              await fetchOne(p, settings.fallbackPageSize);
            } catch (e) {
              if ((e as OdError).kind === "cancelled") throw e;
              dropped.push(p);
            }
          }
        },
        ctx.signal,
      );
    }
    dropped.sort((a, b) => a - b);
    if (dropped.length)
      findings.push({
        code,
        severity: "gap",
        resource: resources.length === 1 ? resources[0] : undefined,
        resources: [...resources],
        count: dropped.length,
        detail: `${dropped.length} patient ${resources.join("/")} histories could not be retrieved after retry and single-row fallback; they will be retried on the next pull.`,
        sample: dropped.slice(0, 20),
        targets: dropped,
        ...(inheritedFrom ? { inheritedFrom } : {}),
      });
    return { failedFirst: failed.length, dropped };
  }

  async function paysplitsFor(payNums: number[], inheritedFrom?: number) {
    const failedPays: number[] = [];
    await pool(
      payNums,
      settings.odConcurrency,
      async (payNum) => {
        try {
          const raw = await collectAll(
            OD_PATHS.paysplits,
            { PayNum: payNum },
            100,
          );
          known.add("paysplits");
          await store.replaceByRef(
            gen,
            office,
            "paysplits",
            String(payNum),
            prepareRows("paysplits", raw).rows,
          );
        } catch (e) {
          if ((e as OdError).kind === "cancelled") throw e;
          failedPays.push(payNum);
        }
      },
      ctx.signal,
    );
    failedPays.sort((a, b) => a - b);
    if (failedPays.length)
      findings.push({
        code: "paysplits_missing",
        severity: "gap",
        resource: "paysplits",
        count: failedPays.length,
        detail: `Payment splits could not be retrieved for ${failedPays.length} payments; they will be retried on the next pull.`,
        sample: failedPays.slice(0, 20),
        targets: failedPays,
        ...(inheritedFrom ? { inheritedFrom } : {}),
      });
  }

  /** Repairs, backfill, and completeness findings. Returns extra dropped lookups. */
  /**
   * Census-wide adjustment scan, independent of the recent-activity roster.
   * The pull row is "ok" only when every census patient was scanned.
   */
  async function adjustmentCensus(
    statuses: Map<number, string>,
    censusTruncated: boolean,
  ) {
    const startedAt = new Date();
    const all = [...statuses.keys()].sort((a, b) => a - b);
    const skipped = settings.adjIncludeInactive
      ? []
      : all.filter((p) => statuses.get(p) === "Inactive");
    const skip = new Set(skipped);
    const targets = all.filter((p) => !skip.has(p));
    const { dropped } = await patientHistories(
      targets,
      ["adjustments"],
      "adjustment_scan_dropped",
    );
    if (skipped.length)
      findings.push({
        code: "inactive_adjustments_skipped",
        severity: "gap",
        resource: "adjustments",
        count: skipped.length,
        detail:
          "Adjustment scan excluded inactive patients (SYNC_ADJ_INCLUDE_INACTIVE=false); their adjustments are not in this snapshot.",
      });
    const complete = !dropped.length && !skipped.length && !censusTruncated;
    await store.recordPull({
      generationId: gen,
      office,
      resource: "adjustments",
      status: complete ? "ok" : "partial",
      rows: (await store.counts(gen)).adjustments ?? 0,
      pages: targets.length,
      rangeFrom: null,
      rangeTo: null,
      startedAt,
      error: complete
        ? undefined
        : `scanned ${targets.length - dropped.length} of ${all.length} census patients${censusTruncated ? " (census truncated)" : ""}`,
    });
    return { dropped, scanned: targets.length };
  }

  async function repairAndCheck(extraRefs: number[] = []): Promise<number[]> {
    const missing = await store.completedApptPatientsMissingProcs(
      gen,
      settings.repairMax,
    );
    if (missing.length) {
      await patientHistories(missing, ["procedurelogs", "claimprocs"]);
      const still = await store.completedApptPatientsMissingProcs(
        gen,
        settings.repairMax,
      );
      if (still.length)
        findings.push({
          code: "completed_appt_without_procedures",
          severity: "info",
          resource: "procedurelogs",
          count: still.length,
          detail:
            "Patients with completed appointments still have no procedure records after repair.",
          sample: still.slice(0, 20),
        });
    }
    const claims = await store.claimsMissingProcs(gen, settings.repairMax);
    let claimFails = 0;
    await pool(claims, settings.odConcurrency, async (claimNum) => {
      try {
        const raw = await collectAll(
          OD_PATHS.claimprocs,
          { ClaimNum: claimNum },
          100,
        );
        await store.write(
          gen,
          office,
          "claimprocs",
          prepareRows("claimprocs", raw).rows,
        );
      } catch (e) {
        if ((e as OdError).kind === "cancelled") throw e;
        claimFails++;
      }
    });
    const stillClaims = await store.claimsMissingProcs(gen, settings.repairMax);
    if (stillClaims.length || claimFails)
      findings.push({
        code: "claims_missing_detail",
        severity: "gap",
        resource: "claimprocs",
        count: stillClaims.length,
        detail: `Claims without claim procedure detail after repair (${claimFails} lookups failed).`,
        sample: stillClaims.slice(0, 20),
      });

    const refs = [
      ...new Set([
        ...(await store.referencedPatientsMissing(gen, settings.repairMax)),
        ...extraRefs,
      ]),
    ];
    const lookupFailed: number[] = [];
    const lookup = async (p: number) => {
      const raw = await client.list(OD_PATHS.patient(p));
      known.add("patients");
      await store.write(
        gen,
        office,
        "patients",
        prepareRows("patients", raw).rows,
      );
    };
    const firstFail: number[] = [];
    await pool(refs, settings.odConcurrency, async (p) => {
      try {
        await lookup(p);
      } catch (e) {
        if ((e as OdError).kind === "cancelled") throw e;
        firstFail.push(p);
      }
    });
    if (firstFail.length) {
      await (ctx.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(
        settings.retryDelaySec * 1000,
      );
      for (const p of firstFail) {
        try {
          await lookup(p);
        } catch (e) {
          if ((e as OdError).kind === "cancelled") throw e;
          lookupFailed.push(p);
        }
      }
    }
    if (lookupFailed.length)
      findings.push({
        code: "patient_lookup_failed",
        severity: "gap",
        resource: "patients",
        count: lookupFailed.length,
        detail: "Referenced patients could not be retrieved after retry.",
        sample: lookupFailed.slice(0, 20),
        targets: lookupFailed,
      });
    return lookupFailed;
  }

  function enforceDropPolicy(dropped: number, population: number) {
    const pct = population ? (dropped / population) * 100 : 0;
    if (dropped > settings.dropMin && pct > settings.dropPct)
      throw new Rejected(
        `Rejected: ${dropped} dropped patient lookups (${pct.toFixed(1)}%) exceed ${settings.dropMin} and ${settings.dropPct}%.`,
      );
  }

  async function finish(): Promise<"published" | "stale"> {
    const counts = await store.counts(gen);
    for (const r of known) counts[r] ??= 0;
    const coverage = await store.coverage(gen);
    const complete =
      !findings.some((f) => f.severity !== "info") && failures.length === 0;
    return store.publish(gen, {
      complete,
      counts,
      coverage,
      failures,
      findings,
    });
  }

  return {
    sweep,
    patientHistories,
    adjustmentCensus,
    paysplitsFor,
    repairAndCheck,
    enforceDropPolicy,
    finish,
    findings,
    failures,
    known,
    collectAll,
    get verified() {
      return verified;
    },
  };
}

async function guarded(
  ctx: EngineCtx,
  mode: "full" | "incremental",
  gen: number,
  run: ReturnType<typeof makeRun>,
  body: () => Promise<"published" | "stale">,
): Promise<SyncResult> {
  try {
    const status = await body();
    return {
      status,
      mode,
      generationId: gen,
      findings: run.findings,
      verified: run.verified,
    };
  } catch (e) {
    const msg = (e as Error).message;
    const rejected = e instanceof Rejected;
    if (!rejected)
      run.findings.push({
        code: "fatal",
        severity: "fatal",
        detail: msg.slice(0, 500),
      });
    await ctx.store.fail(gen, msg, run.findings).catch(() => false);
    return {
      status: rejected ? "rejected" : "failed",
      mode,
      generationId: gen,
      findings: run.findings,
      error: msg,
      verified: run.verified,
      needsFull: run.findings.some(
        (f) =>
          f.code === "unsupported_change_filter" ||
          f.code === "change_sweep_truncated",
      ),
    };
  }
}

export async function runFullSync(ctx: EngineCtx): Promise<SyncResult> {
  const { store, office, settings, tz } = ctx;
  const now = (ctx.now ?? (() => new Date()))();
  await store.failOrphans(office);
  const { id: gen } = await store.begin(office, "full", null);
  const run = makeRun(ctx, gen);
  return guarded(ctx, "full", gen, run, async () => {
    const statuses = new Map<number, string>();
    const census = await run.sweep(
      "patients",
      OD_PATHS.patients,
      {},
      settings.patientCap,
      (rows) => {
        for (const r of rows) {
          const p = num(r.PatNum);
          if (p) statuses.set(p, String(r.PatStatus ?? ""));
        }
      },
    );
    if (!census.ok)
      throw new Error(`Patient census failed: ${census.error?.message}`);

    const roster = new Set<number>();
    const payNums: number[] = [];
    const addPat = (rows: Record<string, unknown>[]) => {
      for (const r of rows) {
        const p = num(r.PatNum);
        if (p) roster.add(p);
      }
    };
    const lookStart = odDate(daysAgo(now, settings.rosterLookbackDays), tz);
    const today = odDate(now, tz);
    const apts = await run.sweep(
      "appointments",
      OD_PATHS.appointments,
      {
        dateStart: lookStart,
        dateEnd: odDate(new Date(now.getTime() + 365 * 86400000), tz),
      },
      settings.rosterCap,
      addPat,
      { from: lookStart, to: null },
    );
    const payFrom = odFilterValue(
      CHANGE_FILTERS.payments,
      daysAgo(now, settings.paymentWindowDays),
      tz,
    );
    ctx.log?.(
      `[sync] office=${office} generation=${gen} mode=full GET ${OD_PATHS.payments} DateEntry=${payFrom}`,
    );
    const pays = await run.sweep(
      "payments",
      OD_PATHS.payments,
      { DateEntry: payFrom },
      settings.paymentCap,
      (rows) => {
        addPat(rows);
        for (const r of rows) {
          const n = num(r.PayNum);
          if (n) payNums.push(n);
        }
      },
      { from: payFrom, to: today },
    );
    const claimFrom = odDateTime(daysAgo(now, settings.rosterLookbackDays), tz);
    const claims = await run.sweep(
      "claims",
      OD_PATHS.claims,
      { SecDateTEdit: claimFrom },
      settings.rosterCap,
      addPat,
      { from: claimFrom.slice(0, 10), to: today },
    );
    for (const [name, r] of [
      ["appointments", apts],
      ["payments", pays],
      ["claims", claims],
    ] as const)
      if (!r.ok)
        throw new Error(
          `Finance roster sweep failed (${name}): ${r.error?.message}`,
        );

    const patients = [...roster].sort((a, b) => a - b);
    const hist = await run.patientHistories(patients, [
      "procedurelogs",
      "claimprocs",
    ]);
    const adj = await run.adjustmentCensus(statuses, census.truncated);
    await run.paysplitsFor(payNums);

    for (const res of GLOBAL_RESOURCES) {
      const r = await run.sweep(res, `/${res}`, {}, settings.resourceCap);
      if (!r.ok) {
        if (CRITICAL_GLOBALS.has(res))
          throw new Error(
            `Required resource ${res} failed: ${r.error?.message}`,
          );
        run.findings.push({
          code: "resource_failed",
          severity: "gap",
          resource: res,
          detail: `${res} could not be retrieved (${r.error?.kind}); this is a failure, not an empty table.`,
        });
      }
    }

    const sample = patients.slice(0, settings.samplePatients);
    let sampleFails = 0;
    for (const p of sample) {
      for (const [res, path, params] of [
        ["documents", OD_PATHS.documents, { PatNum: p }],
        ["patientnotes", OD_PATHS.patientnote(p), {}],
        ["sheets", OD_PATHS.sheets, { PatNum: p }],
      ] as const) {
        try {
          const raw =
            res === "patientnotes"
              ? await ctx.client.list(path)
              : await run.collectAll(path, params, 100);
          await store.write(gen, office, res, prepareRows(res, raw).rows);
          run.known.add(res);
        } catch (e) {
          if ((e as OdError).kind === "cancelled") throw e;
          if ((e as OdError).kind !== "not_found") sampleFails++;
        }
      }
    }
    run.findings.push({
      code: "document_sample",
      severity: sampleFails ? "gap" : "info",
      count: sample.length,
      detail: `Documents, patient notes and sheets sampled for ${sample.length} patients (${sampleFails} lookups failed).`,
    });

    const lookupDrops = await run.repairAndCheck();
    run.enforceDropPolicy(
      new Set([...hist.dropped, ...adj.dropped, ...lookupDrops]).size,
      new Set([...patients, ...statuses.keys()]).size,
    );
    return run.finish();
  });
}

export async function runIncrementalSync(ctx: EngineCtx): Promise<SyncResult> {
  const { store, office, settings, tz } = ctx;
  await store.failOrphans(office);
  const live = await store.live(office);
  if (!live)
    return {
      status: "failed",
      mode: "incremental",
      generationId: null,
      findings: [],
      error: "No live snapshot; a full rebuild is required.",
      needsFull: true,
      verified: false,
    };
  const since = new Date(
    live.startedAt.getTime() - settings.overlapMin * 60000,
  );
  const { id: gen } = await store.begin(office, "incremental", live.id);
  const run = makeRun(ctx, gen);
  return guarded(ctx, "incremental", gen, run, async () => {
    await store.copyFrom(gen, live.id, office);
    const affected = new Set<number>();
    const payNums: number[] = [];
    const sinceStr = odDateTime(since, tz);
    for (const [res, filter] of Object.entries(CHANGE_FILTERS)) {
      const value = odFilterValue(filter, since, tz);
      ctx.log?.(
        `[sync] office=${office} generation=${gen} mode=incremental GET /${res} ${filter}=${value}`,
      );
      const r = await run.sweep(
        res,
        `/${res}`,
        { [filter]: value },
        settings.rosterCap,
        (rows) => {
          for (const row of rows) {
            const p = num(row.PatNum);
            if (p) affected.add(p);
            if (res === "payments") {
              const n = num(row.PayNum);
              if (n) payNums.push(n);
            }
          }
        },
        { from: sinceStr.slice(0, 10), to: null },
      );
      if (!r.ok) {
        if (r.error?.kind === "bad_request")
          run.findings.push({
            code: "unsupported_change_filter",
            severity: "fatal",
            resource: res,
            detail: `${res} rejected the ${filter} filter; a full rebuild is required.`,
          });
        throw new Error(`Change sweep failed (${res}): ${r.error?.message}`);
      }
      if (r.truncated) {
        run.findings.push({
          code: "change_sweep_truncated",
          severity: "fatal",
          resource: res,
          detail: `${res} changes exceeded the cap; a full rebuild is required.`,
        });
        throw new Error(
          `Change sweep for ${res} was truncated; a full rebuild is required.`,
        );
      }
    }
    const patients = [...affected].sort((a, b) => a - b);
    const hist = await run.patientHistories(patients, PATIENT_HISTORY);
    await run.paysplitsFor(payNums);

    // Carry the parent's unresolved gaps forward: retry what can be retried,
    // keep notices that only a full rebuild can clear.
    const parent = await store.meta(live.id);
    for (const k of Object.keys(parent.counts)) run.known.add(k);
    const origin = (f: SyncFinding) => f.inheritedFrom ?? live.id;
    const retriedDrops: number[] = [];
    let attempted = patients.length;
    const retriedResources = new Set<string>();
    for (const f of parent.findings) {
      if (REASSESSED.has(f.code)) continue;
      const targets = f.targets ?? [];
      if (
        (f.code === "patient_history_dropped" ||
          f.code === "adjustment_scan_dropped") &&
        targets.length
      ) {
        const resources = f.resources?.length
          ? f.resources
          : f.code === "adjustment_scan_dropped"
            ? ["adjustments"]
            : [...PATIENT_HISTORY];
        const pending = targets.filter((p) => !affected.has(p));
        attempted += pending.length;
        const r = await run.patientHistories(
          pending,
          resources,
          f.code,
          origin(f),
        );
        retriedDrops.push(...r.dropped);
        continue;
      }
      if (f.code === "paysplits_missing" && targets.length) {
        const done = new Set(payNums);
        await run.paysplitsFor(
          targets.filter((p) => !done.has(p)),
          origin(f),
        );
        continue;
      }
      if (f.code === "resource_failed" && f.resource) {
        retriedResources.add(f.resource);
        await store.deleteResource(gen, f.resource);
        const r = await run.sweep(
          f.resource,
          `/${f.resource}`,
          {},
          settings.resourceCap,
        );
        if (!r.ok) run.findings.push({ ...f, inheritedFrom: origin(f) });
        continue;
      }
      run.findings.push({ ...f, inheritedFrom: origin(f) });
    }
    for (const x of parent.failures)
      if (
        !retriedResources.has(x.resource) &&
        !run.failures.some((y) => y.resource === x.resource)
      )
        run.failures.push(x);

    const inheritedLookups = parent.findings
      .filter((f) => f.code === "patient_lookup_failed")
      .flatMap((f) => f.targets ?? f.sample ?? []);
    const lookupDrops = await run.repairAndCheck(inheritedLookups);
    run.findings.push({
      code: "incremental_scope",
      severity: "info",
      count: patients.length,
      detail: `Changes since ${sinceStr} (${settings.overlapMin} min overlap). Patient demographics refresh with full rebuilds only.`,
    });
    const dropped = new Set([...hist.dropped, ...retriedDrops, ...lookupDrops]);
    run.enforceDropPolicy(dropped.size, attempted + inheritedLookups.length);
    return run.finish();
  });
}

/** Findings recomputed from the whole snapshot on every pull, never copied. */
const REASSESSED = new Set([
  "completed_appt_without_procedures",
  "claims_missing_detail",
  "patient_lookup_failed",
  "incremental_scope",
  "fatal",
]);
