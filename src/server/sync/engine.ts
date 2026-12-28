import { prepareRows } from "@/lib/resources";
import type { SyncSettings } from "@/lib/syncSettings";
import type { SyncFinding } from "@/server/db/schema";
import {
  isOfficeOffline,
  mayHaveMore,
  OdError,
  type OdClient,
  type Params,
} from "@/server/od/client";
import { badRequestCause } from "@/server/od/badRequest";
import {
  CHANGE_FILTERS,
  CRITICAL_GLOBALS,
  DATE_ONLY_FILTERS,
  FILTER_RECOVERY,
  GLOBAL_RESOURCES,
  OD_PATHS,
  PATIENT_HISTORY,
  RESOURCE_CAPS,
  type RecoverableResource,
} from "@/server/od/endpoints";
import {
  type DatabaseProblem,
  databaseProblem,
  mustStop,
  safeMessage,
} from "@/server/db/problem";
import type { Progress, SyncStore } from "@/server/sync/store";

export type EngineCtx = {
  office: string;
  client: OdClient;
  store: SyncStore;
  settings: SyncSettings;
  tz: string;
  now?: () => Date;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  /** Job lease that must still be held to publish. */
  lease?: { jobId: number; workerId: string };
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
  /** The database failed, not Open Dental or this office. */
  database?: DatabaseProblem;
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
  let stopped = false;
  const workers = Array.from(
    { length: Math.min(n, items.length) },
    async () => {
      while (i < items.length && !stopped) {
        if (signal?.aborted) throw new OdError("cancelled", "cancelled");
        const x = items[i++];
        try {
          await fn(x);
        } catch (e) {
          stopped = true;
          throw e;
        }
      }
    },
  );
  await Promise.all(workers);
}

/** Open Dental's definite answer that a patient was deleted: not a failed read. */
const isDeletedPatient = (e: unknown) =>
  e instanceof OdError &&
  e.kind === "bad_request" &&
  /patient has been deleted/i.test(e.detail);

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function makeRun(ctx: EngineCtx, gen: number, progress?: Progress) {
  const { client, store, office, settings } = ctx;
  const findings: SyncFinding[] = [];
  const failures: Array<{ resource: string; error: string }> = [];
  let verified = false;
  /** Resources actually retrieved in (or carried into) this generation. */
  const known = new Set<string>();

  /**
   * Run one step of a full pull, or take over its saved outcome when an
   * earlier attempt finished it. `resource` is read again from the start if
   * that attempt stopped partway. A step that is not `ok` is not saved.
   */
  async function step<T>(
    name: string,
    body: () => Promise<T>,
    opts: { resource?: string; ok?: (r: T) => boolean } = {},
  ): Promise<T> {
    const saved = progress?.steps.get(name);
    if (saved) {
      findings.push(...saved.findings);
      failures.push(...saved.failures);
      for (const k of saved.known) known.add(k);
      return saved.result as T;
    }
    if (progress && opts.resource)
      await store.deleteResource(gen, opts.resource);
    const before = { f: findings.length, x: failures.length };
    const had = new Set(known);
    const result = await body();
    if (opts.ok?.(result) ?? true)
      await store.saveStep(gen, name, {
        result,
        findings: findings.slice(before.f),
        failures: failures.slice(before.x),
        known: [...known].filter((k) => !had.has(k)),
      });
    return result;
  }

  /** Sweep one paged resource into the generation; never hides a failed page. */
  async function sweep(
    resource: string,
    path: string,
    params: Params,
    cap: number,
    onRows?: (rows: Record<string, unknown>[]) => void,
    window?: { from: string | null; to: string | null },
    opts: {
      /** Rows to store; the others were only scanned. */
      keep?: (row: Record<string, unknown>) => boolean;
      /** Leave a 400 to the caller instead of recording a failed pull. */
      deferBadRequest?: boolean;
    } = {},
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
        const kept = opts.keep ? n.value.filter(opts.keep) : n.value;
        const prepared = prepareRows(resource, kept);
        await store.write(gen, office, resource, prepared.rows);
        rows += kept.length;
        onRows?.(kept);
      }
    } catch (e) {
      if (mustStop(e)) throw e;
      const err =
        e instanceof OdError ? e : new OdError("network", (e as Error).message);
      if (pages > 0 || err.kind !== "refused") verified = verified || pages > 0;
      if (opts.deferBadRequest && err.kind === "bad_request")
        return { ok: false, truncated: false, rows, error: err };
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

  async function recordFailed(
    resource: string,
    err: OdError,
    window?: { from: string | null; to: string | null },
  ) {
    await store.recordPull({
      generationId: gen,
      office,
      resource,
      status: "failed",
      rows: 0,
      pages: 0,
      rangeFrom: window?.from ?? null,
      rangeTo: window?.to ?? null,
      startedAt: new Date(),
      error: err.message.slice(0, 500),
    });
    failures.push({ resource, error: err.message.slice(0, 300) });
  }

  /**
   * Whether a 400 means this office's Open Dental does not take the filter.
   * An unexplained 400 is checked once without the filter: if that works, the
   * filter was the only difference.
   */
  async function filterRejected(
    path: string,
    filter: string,
    err: OdError,
  ): Promise<{ mode: "unfiltered" | "patient" | null } | null> {
    // An accepted first page proves the filter works.
    if (err.kind !== "bad_request" || err.pagesFetched > 0) return null;
    const cause = badRequestCause(err.detail, filter);
    if (cause === "filter") return { mode: null };
    if (cause === "patient_required") return { mode: "patient" };
    if (cause !== "other") return null;
    try {
      await client.list(path, { Limit: 1, Offset: 0 });
      return { mode: "unfiltered" };
    } catch (e) {
      const probe = e as OdError;
      if (mustStop(e)) throw e;
      return probe.kind === "bad_request" &&
        badRequestCause(probe.detail, filter) === "patient_required"
        ? { mode: "patient" }
        : null;
    }
  }

  /**
   * Sweep a globally filtered resource, or re-read it without the filter when
   * this office rejected it. The result covers the same records as the filter
   * would; anything less throws, so the previous snapshot stays live.
   * `patients` (the complete census) allows the per-patient form.
   */
  async function filteredSweep(
    resource: RecoverableResource,
    value: string,
    cap: number,
    onRows: (rows: Record<string, unknown>[]) => void,
    window: { from: string | null; to: string | null },
    opts: {
      patients?: { ids: number[]; complete: boolean };
      /** Sees every row read during recovery, before the cutoff is applied. */
      onScan?: (rows: Record<string, unknown>[]) => void;
      escalate?: boolean;
    },
  ): Promise<{
    ok: boolean;
    truncated: boolean;
    rows: number;
    recovered: boolean;
    error?: OdError;
  }> {
    const { filter, cutoffField } = FILTER_RECOVERY[resource];
    const path = `/${resource}`;
    let rejection = await store.filterRejection(
      office,
      resource,
      filter,
      settings.filterRetryHours,
    );
    if (!rejection) {
      const r = await sweep(
        resource,
        path,
        { [filter]: value },
        cap,
        onRows,
        window,
        { deferBadRequest: true },
      );
      if (r.ok || r.error?.kind !== "bad_request")
        return { ...r, recovered: false };
      const rejected = await filterRejected(path, filter, r.error);
      if (!rejected) {
        await recordFailed(resource, r.error, window);
        return { ...r, recovered: false };
      }
      await store.rejectFilter(office, resource, filter, rejected.mode, true);
      ctx.log?.(
        `[sync] office=${office} generation=${gen} GET ${path} rejected filter ${filter}; it will not be sent again for ${settings.filterRetryHours} h`,
      );
      if (opts.escalate) {
        await recordFailed(resource, r.error, window);
        needFull(resource, filter);
        return { ...r, recovered: false };
      }
      rejection = rejected;
    }
    if (rejection.mode === "patient" && opts.escalate) {
      needFull(resource, filter);
      return {
        ok: false,
        truncated: false,
        rows: 0,
        recovered: false,
        error: new OdError(
          "bad_request",
          `${resource} changes need ${filter}, which this office's Open Dental rejects`,
        ),
      };
    }
    const limitation = (why: string) =>
      new Rejected(
        `${resource} could not be read completely without the rejected ${filter} filter: ${why} The previous snapshot stays live.`,
      );
    // Same format on both sides, so text order is date order.
    const keep = (row: Record<string, unknown>) => {
      const v = String(row[cutoffField] ?? "").replace("T", " ");
      // Older versions omit the claim edit time: keep the claim rather than guess.
      if (!v && resource === "claims") return true;
      if (!/^\d{4}-\d{2}-\d{2}/.test(v))
        throw new OdError(
          "malformed",
          `${resource} row without ${cutoffField}`,
        );
      return v.slice(0, value.length) >= value;
    };
    const scan = (row: Record<string, unknown>) => {
      opts.onScan?.([row]);
      return keep(row);
    };
    const done = async (mode: "unfiltered" | "patient", rows: number) => {
      await store.rejectFilter(office, resource, filter, mode, false);
      findings.push({
        code: "filter_recovered",
        severity: "info",
        resource,
        count: rows,
        detail: `This office's Open Dental rejected the ${filter} filter, so ${resource} were read ${mode === "patient" ? "patient by patient" : "without it"} and limited to ${value} or later here.`,
      });
      return { ok: true, truncated: false, rows, recovered: true };
    };
    if (rejection.mode !== "patient") {
      const r = await sweep(
        resource,
        path,
        {},
        settings.recoveryCap,
        onRows,
        window,
        { keep: scan, deferBadRequest: true },
      );
      if (r.ok && r.truncated)
        throw limitation(
          `the cap of ${settings.recoveryCap} rows was reached (SYNC_RECOVERY_CAP).`,
        );
      if (r.ok) return done("unfiltered", r.rows);
      const cause = r.error ? badRequestCause(r.error.detail, filter) : "other";
      if (
        r.error?.kind !== "bad_request" ||
        !["patient_required", "other"].includes(cause)
      ) {
        if (r.error?.kind === "bad_request")
          await recordFailed(resource, r.error, window);
        return { ...r, recovered: false };
      }
      if (opts.escalate) {
        await store.rejectFilter(office, resource, filter, "patient", false);
        needFull(resource, filter);
        return { ...r, recovered: false };
      }
    }
    if (!opts.patients?.complete)
      throw limitation(
        "one request per patient is needed, but the patient list stopped at its cap (SYNC_PATIENT_CAP).",
      );
    const ids = opts.patients.ids;
    const startedAt = new Date();
    let rows = 0;
    const read = async (p: number) => {
      const kept = (await collectAll(path, { PatNum: p }, 100)).filter(scan);
      await store.write(
        gen,
        office,
        resource,
        prepareRows(resource, kept).rows,
      );
      verified = true;
      rows += kept.length;
      onRows(kept);
    };
    const failed: number[] = [];
    await pool(
      ids,
      settings.odConcurrency,
      async (p) => {
        try {
          await read(p);
        } catch (e) {
          if (mustStop(e)) throw e;
          const err = e as OdError;
          // These answers would be the same for every patient.
          if (["refused", "bad_request"].includes(err.kind)) throw e;
          failed.push(p);
        }
      },
      ctx.signal,
    );
    if (failed.length) {
      await (ctx.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(
        settings.retryDelaySec * 1000,
      );
      for (const p of failed)
        try {
          await read(p);
        } catch (e) {
          if (mustStop(e)) throw e;
          throw new Error(
            `${resource} could not be read completely patient by patient without the rejected ${filter} filter: ${(e as Error).message}`,
          );
        }
    }
    known.add(resource);
    await store.recordPull({
      generationId: gen,
      office,
      resource,
      status: "ok",
      rows,
      pages: ids.length,
      rangeFrom: window.from,
      rangeTo: window.to,
      startedAt,
    });
    return done("patient", rows);
  }

  function needFull(resource: string, filter: string) {
    findings.push({
      code: "unsupported_change_filter",
      severity: "fatal",
      resource,
      detail: `${resource} rejected the ${filter} filter; a full rebuild is required.`,
    });
  }

  /**
   * Payments entered in the longer roster window, read only to find patients.
   * Nothing is stored; a failed or capped sweep is its own gap, not a payments failure.
   */
  async function paymentRoster(
    from: string,
    to: string,
    cap: number,
    onRows: (rows: Record<string, unknown>[]) => void,
  ) {
    const startedAt = new Date();
    const it = client.pages(OD_PATHS.payments, { DateEntry: from }, { cap });
    let rows = 0;
    let pages = 0;
    let gap: string | null = null;
    let error: string | undefined;
    try {
      for (;;) {
        const n = await it.next();
        if (n.done) {
          if (n.value.truncated) gap = `stopped at the cap of ${cap} payments`;
          break;
        }
        pages++;
        rows += n.value.length;
        onRows(n.value);
      }
    } catch (e) {
      if (mustStop(e)) throw e;
      error = (e as Error).message;
      gap = `failed after ${rows} payments (${error.slice(0, 200)})`;
    }
    await store.recordPull({
      generationId: gen,
      office,
      resource: "payment_roster",
      status: error ? "failed" : gap ? "partial" : "ok",
      rows,
      pages,
      rangeFrom: from,
      rangeTo: to,
      startedAt,
      error: error?.slice(0, 500),
    });
    if (gap)
      findings.push({
        code: error ? "payment_roster_failed" : "payment_roster_truncated",
        severity: "gap",
        count: rows,
        detail: `The payment sweep that finds patients (entered since ${from}) ${gap}; procedure histories of patients known only from other payments may be missing until the next full rebuild. Displayed payments are not affected.`,
      });
    return !error;
  }

  async function collectAll(path: string, params: Params, limit: number) {
    const out: Record<string, unknown>[] = [];
    for await (const page of client.pages(path, params, { limit }))
      out.push(...page);
    return out;
  }

  /**
   * Patient numbers from a read-only query, or null when this office's key or
   * version does not answer it; callers then fall back to a wider read.
   */
  async function patientList(query: string): Promise<number[] | null> {
    const out: number[] = [];
    try {
      for (let page = 0; page < 1000; page++) {
        const rows = await client.shortQuery(query, out.length);
        for (const r of rows) out.push(Number(r.PatNum));
        if (!mayHaveMore(rows.length))
          return out.every((n) => Number.isInteger(n)) ? out : null;
      }
      return null;
    } catch (e) {
      if (mustStop(e)) throw e;
      return null;
    }
  }

  /**
   * Communications changed since `since`. Before Open Dental 25.1.13 they can
   * only be read per patient, so the patients who have any are listed first.
   */
  async function commlogs(since: string) {
    const resource = "commlogs";
    const window = { from: since.slice(0, 10), to: null };
    const done = (rows: number, how: string) =>
      findings.push({
        code: "commlog_window",
        severity: "info",
        resource,
        count: rows,
        detail: `Communications changed since ${since.slice(0, 10)}, read ${how}. Older ones are not in this snapshot.`,
      });
    const r = await sweep(
      resource,
      OD_PATHS.commlogs,
      { DateTStamp: since },
      Math.max(settings.resourceCap, RESOURCE_CAPS.commlogs),
      undefined,
      window,
      { deferBadRequest: true },
    );
    if (r.ok) {
      done(r.rows, "for the whole practice");
      return r;
    }
    if (r.error?.kind !== "bad_request") return r;
    const pats =
      badRequestCause(r.error.detail, "DateTStamp") === "patient_required"
        ? await patientList(
            `SELECT DISTINCT PatNum FROM commlog WHERE DateTStamp >= '${since}' AND PatNum > 0 ORDER BY PatNum`,
          )
        : null;
    if (!pats) {
      await recordFailed(resource, r.error, window);
      return r;
    }
    const startedAt = new Date();
    const saved = progress?.done.get(resource);
    let failed = pats.filter((p) => !saved?.has(p));
    for (const last of [false, true]) {
      const again: number[] = [];
      await pool(
        failed,
        settings.odConcurrency,
        async (p) => {
          try {
            const raw = await collectAll(OD_PATHS.commlogs, { PatNum: p }, 100);
            const rows = raw.filter(
              (x) =>
                String(x.DateTStamp ?? x.CommDateTime ?? "").replace(
                  "T",
                  " ",
                ) >= since,
            );
            await store.replacePatient(
              gen,
              office,
              p,
              { commlogs: prepareRows(resource, rows).rows },
              resource,
            );
          } catch (e) {
            if (mustStop(e) || isOfficeOffline(e)) throw e;
            // A deleted patient has nothing to read.
            if (!isDeletedPatient(e)) again.push(p);
          }
        },
        ctx.signal,
      );
      failed = again;
      if (!failed.length || last) break;
      await (ctx.sleep ?? ((ms) => new Promise((x) => setTimeout(x, ms))))(
        settings.retryDelaySec * 1000,
      );
    }
    known.add(resource);
    const rows = (await store.counts(gen)).commlogs ?? 0;
    await store.recordPull({
      generationId: gen,
      office,
      resource,
      status: failed.length ? "partial" : "ok",
      rows,
      pages: pats.length,
      rangeFrom: window.from,
      rangeTo: null,
      startedAt,
      error: failed.length
        ? `${failed.length} of ${pats.length} patients could not be read`
        : undefined,
    });
    if (failed.length)
      findings.push({
        code: "patient_history_dropped",
        severity: "gap",
        resource,
        resources: [resource],
        count: failed.length,
        detail: `${failed.length} patient commlogs histories could not be retrieved after retry; they will be retried on the next pull.`,
        sample: failed.slice(0, 20),
        targets: failed,
      });
    done(
      rows,
      `patient by patient for the ${pats.length} patients who have any`,
    );
    return { ok: true, truncated: false, rows };
  }

  /** One reference table, or the recent communications. */
  const globalResource = (res: string, now: Date) =>
    res === "commlogs"
      ? commlogs(odDateTime(daysAgo(now, settings.paymentWindowDays), ctx.tz))
      : sweep(
          res,
          `/${res}`,
          {},
          Math.max(settings.resourceCap, RESOURCE_CAPS[res] ?? 0),
        );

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
    /** Saves each completed patient under this name and skips those already saved. */
    track?: string,
  ) {
    const failed: number[] = [];
    const done = track ? progress?.done.get(track) : undefined;
    if (done?.size) for (const r of resources) known.add(r);
    const fetchOne = async (p: number, limit?: number) => {
      const by = await fetchHistory(p, resources, limit);
      await store.replacePatient(gen, office, p, by, track);
      verified = true;
      for (const r of resources) known.add(r);
    };
    await pool(
      done ? patNums.filter((p) => !done.has(p)) : patNums,
      settings.odConcurrency,
      async (p) => {
        try {
          await fetchOne(p);
        } catch (e) {
          if (mustStop(e) || isOfficeOffline(e)) throw e;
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
          } catch (first) {
            if (mustStop(first) || isOfficeOffline(first)) throw first;
            try {
              await fetchOne(p, settings.fallbackPageSize);
            } catch (e) {
              if (mustStop(e) || isOfficeOffline(e)) throw e;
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

  async function paysplitsFor(
    payNums: number[],
    inheritedFrom?: number,
    track?: string,
  ) {
    const failedPays: number[] = [];
    const done = track ? progress?.done.get(track) : undefined;
    if (done?.size) known.add("paysplits");
    await pool(
      done ? payNums.filter((n) => !done.has(n)) : payNums,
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
            track,
          );
        } catch (e) {
          if (mustStop(e) || isOfficeOffline(e)) throw e;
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
    // Asking who has adjustments replaces one empty reply per patient without any.
    const having = await step("adjustment_patients", () =>
      patientList(
        "SELECT DISTINCT PatNum FROM adjustment WHERE PatNum > 0 ORDER BY PatNum",
      ),
    );
    const has = having && new Set(having);
    const targets = all.filter((p) => !skip.has(p) && (!has || has.has(p)));
    const { dropped } = await patientHistories(
      targets,
      ["adjustments"],
      "adjustment_scan_dropped",
      undefined,
      "adjustments",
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

  async function repairAndCheck(
    extraRefs: number[] = [],
    /** Known to be deleted in Open Dental; not asked for again. */
    knownDeleted: number[] = [],
  ): Promise<number[]> {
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
        if (mustStop(e) || isOfficeOffline(e)) throw e;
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

    const referenced = await store.referencedPatientsMissing(
      gen,
      settings.repairMax + 1,
      knownDeleted,
    );
    if (referenced.length > settings.repairMax) {
      referenced.length = settings.repairMax;
      findings.push({
        code: "referenced_patients_unchecked",
        severity: "gap",
        resource: "patients",
        detail: `More than ${settings.repairMax} referenced patients are missing (SYNC_REPAIR_MAX); the rest are looked up by the next pulls.`,
      });
    }
    const deleted = new Set(knownDeleted);
    const refs = [
      ...new Set([...referenced, ...extraRefs.filter((p) => !deleted.has(p))]),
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
        if (mustStop(e) || isOfficeOffline(e)) throw e;
        if (isDeletedPatient(e)) deleted.add(p);
        else firstFail.push(p);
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
          if (mustStop(e) || isOfficeOffline(e)) throw e;
          if (isDeletedPatient(e)) deleted.add(p);
          else lookupFailed.push(p);
        }
      }
    }
    if (deleted.size) {
      const targets = [...deleted].sort((a, b) => a - b);
      findings.push({
        code: "patient_deleted",
        severity: "info",
        resource: "patients",
        count: targets.length,
        detail:
          "Open Dental confirmed that these referenced patients were deleted there; only records mentioning them remain.",
        sample: targets.slice(0, 20),
        targets,
      });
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
    if (ctx.signal?.aborted) throw new OdError("cancelled", "cancelled");
    const status = await store.publish(
      gen,
      { complete, counts, coverage, failures, findings },
      ctx.lease,
    );
    await store.clearProgress(gen).catch(() => undefined);
    return status;
  }

  return {
    step,
    sweep,
    filteredSweep,
    filterRejected,
    paymentRoster,
    needFull,
    patientHistories,
    adjustmentCensus,
    paysplitsFor,
    repairAndCheck,
    globalResource,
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
    const msg = safeMessage(e);
    const rejected = e instanceof Rejected;
    if (!rejected)
      run.findings.push({
        code: "fatal",
        severity: "fatal",
        detail: msg.slice(0, 500),
      });
    // A deliberate rejection would only repeat itself: the next pull starts fresh.
    if (rejected) await ctx.store.clearProgress(gen).catch(() => undefined);
    await ctx.store.fail(gen, msg, run.findings, ctx.lease).catch(() => false);
    return {
      status: rejected ? "rejected" : "failed",
      mode,
      generationId: gen,
      findings: run.findings,
      error: msg,
      database: databaseProblem(e) ?? undefined,
      verified: run.verified,
      needsFull: run.findings.some(
        (f) =>
          f.code === "unsupported_change_filter" ||
          f.code === "change_sweep_truncated",
      ),
    };
  }
}

/**
 * Full pull. An unfinished one is continued: finished steps and patients are
 * not read again, and nothing is published until every step is complete.
 */
export async function runFullSync(ctx: EngineCtx): Promise<SyncResult> {
  const { store, office, settings, tz } = ctx;
  const resumed = await store.resumeFull(office, settings.resumeHours);
  await store.failOrphans(office, resumed);
  const gen = resumed ?? (await store.begin(office, "full", null)).id;
  const progress = resumed ? await store.progress(gen) : undefined;
  if (progress)
    ctx.log?.(
      `[sync] office=${office} generation=${gen} mode=full continuing: ${progress.steps.size} steps and ${[...progress.done.values()].reduce((n, s) => n + s.size, 0)} lookups already done`,
    );
  const run = makeRun(ctx, gen, progress);
  return guarded(ctx, "full", gen, run, async () => {
    // Every attempt uses the first one's dates, so all steps cover the same window.
    const now = new Date(
      await run.step("start", async () =>
        (ctx.now ?? (() => new Date()))().toISOString(),
      ),
    );
    const pats = (rows: Record<string, unknown>[]) =>
      rows.map((r) => num(r.PatNum)).filter((p) => p !== null);
    const census = await run.step(
      "patients",
      async () => {
        const list: Array<[number, string]> = [];
        const r = await run.sweep(
          "patients",
          OD_PATHS.patients,
          {},
          settings.patientCap,
          (rows) => {
            for (const row of rows) {
              const p = num(row.PatNum);
              if (p) list.push([p, String(row.PatStatus ?? "")]);
            }
          },
        );
        if (!r.ok)
          throw new Error(`Patient census failed: ${r.error?.message}`);
        return { list, truncated: r.truncated };
      },
      { resource: "patients" },
    );
    const statuses = new Map(census.list);

    const lookStart = odDate(daysAgo(now, settings.rosterLookbackDays), tz);
    const today = odDate(now, tz);
    const ok = (r: { ok: boolean }) => r.ok;
    const apts = await run.step(
      "appointments",
      async () => {
        const found = new Set<number>();
        const r = await run.sweep(
          "appointments",
          OD_PATHS.appointments,
          {
            dateStart: lookStart,
            dateEnd: odDate(new Date(now.getTime() + 365 * 86400000), tz),
          },
          settings.rosterCap,
          (rows) => {
            for (const p of pats(rows)) found.add(p);
          },
          { from: lookStart, to: null },
        );
        return { ok: r.ok, error: r.error?.message, pats: [...found] };
      },
      { resource: "appointments", ok },
    );
    const payFrom = odFilterValue(
      CHANGE_FILTERS.payments,
      daysAgo(now, settings.paymentWindowDays),
      tz,
    );
    const censusIds = {
      ids: [...statuses.keys()].sort((a, b) => a - b),
      complete: !census.truncated,
    };
    const pays = await run.step(
      "payments",
      async () => {
        ctx.log?.(
          `[sync] office=${office} generation=${gen} mode=full GET ${OD_PATHS.payments} DateEntry=${payFrom}`,
        );
        const found = new Set<number>();
        const payNums: number[] = [];
        const r = await run.filteredSweep(
          "payments",
          payFrom,
          settings.paymentCap,
          (rows) => {
            for (const p of pats(rows)) found.add(p);
            for (const row of rows) {
              const n = num(row.PayNum);
              if (n) payNums.push(n);
            }
          },
          { from: payFrom, to: today },
          {
            patients: censusIds,
            onScan: (rows) => {
              for (const p of pats(
                rows.filter((x) => String(x.DateEntry ?? "") >= lookStart),
              ))
                found.add(p);
            },
          },
        );
        return {
          ok: r.ok,
          error: r.error?.message,
          recovered: r.recovered,
          pats: [...found],
          payNums,
        };
      },
      { resource: "payments", ok },
    );
    // A recovered read already saw every payment; a shorter window adds nobody.
    const older =
      pays.ok && !pays.recovered && lookStart < payFrom
        ? await run.step(
            "payment_roster",
            async () => {
              ctx.log?.(
                `[sync] office=${office} generation=${gen} mode=full GET ${OD_PATHS.payments} DateEntry=${lookStart} (roster only)`,
              );
              const found = new Set<number>();
              const done = await run.paymentRoster(
                lookStart,
                today,
                settings.rosterCap,
                (rows) => {
                  for (const p of pats(rows)) found.add(p);
                },
              );
              return { ok: done, pats: [...found] };
            },
            { ok },
          )
        : null;
    const claimFrom = odDateTime(daysAgo(now, settings.rosterLookbackDays), tz);
    const claims = await run.step(
      "claims",
      async () => {
        const found = new Set<number>();
        const r = await run.filteredSweep(
          "claims",
          claimFrom,
          settings.rosterCap,
          (rows) => {
            for (const p of pats(rows)) found.add(p);
          },
          { from: claimFrom.slice(0, 10), to: today },
          { patients: censusIds },
        );
        return { ok: r.ok, error: r.error?.message, pats: [...found] };
      },
      { resource: "claims", ok },
    );
    for (const [name, r] of [
      ["appointments", apts],
      ["payments", pays],
      ["claims", claims],
    ] as const)
      if (!r.ok)
        throw new Error(`Finance roster sweep failed (${name}): ${r.error}`);

    const patients = [
      ...new Set([
        ...apts.pats,
        ...pays.pats,
        ...(older?.pats ?? []),
        ...claims.pats,
      ]),
    ].sort((a, b) => a - b);
    const hist = await run.patientHistories(
      patients,
      ["procedurelogs", "claimprocs"],
      undefined,
      undefined,
      "history",
    );
    const adj = await run.adjustmentCensus(statuses, census.truncated);
    await run.paysplitsFor(pays.payNums, undefined, "paysplits");

    for (const res of GLOBAL_RESOURCES) {
      const r = await run.step(
        `resource:${res}`,
        async () => {
          const x = await run.globalResource(res, now);
          if (x.error && isOfficeOffline(x.error)) throw x.error;
          return { ok: x.ok, kind: x.error?.kind, error: x.error?.message };
        },
        { resource: res, ok },
      );
      if (!r.ok) {
        if (CRITICAL_GLOBALS.has(res))
          throw new Error(`Required resource ${res} failed: ${r.error}`);
        run.findings.push({
          code: "resource_failed",
          severity: "gap",
          resource: res,
          detail: `${res} could not be retrieved (${r.kind}); this is a failure, not an empty table.`,
        });
      }
    }

    await run.step("sample", async () => {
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
            if (mustStop(e)) throw e;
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
      return sampleFails;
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
      const onRows = (rows: Record<string, unknown>[]) => {
        for (const row of rows) {
          const p = num(row.PatNum);
          if (p) affected.add(p);
          if (res === "payments") {
            const n = num(row.PayNum);
            if (n) payNums.push(n);
          }
        }
      };
      const window = { from: sinceStr.slice(0, 10), to: null };
      let r: { ok: boolean; truncated: boolean; error?: OdError };
      if (res === "claims" || res === "payments")
        r = await run.filteredSweep(
          res,
          value,
          settings.rosterCap,
          onRows,
          window,
          { escalate: true },
        );
      else {
        // A full rebuild does not use these filters.
        if (
          await store.filterRejection(
            office,
            res,
            filter,
            settings.filterRetryHours,
          )
        ) {
          run.needFull(res, filter);
          throw new Error(
            `Change sweep skipped (${res}): this office rejected ${filter}`,
          );
        }
        r = await run.sweep(
          res,
          `/${res}`,
          { [filter]: value },
          settings.rosterCap,
          onRows,
          window,
        );
        if (r.error && (await run.filterRejected(`/${res}`, filter, r.error))) {
          await store.rejectFilter(office, res, filter, null, true);
          run.needFull(res, filter);
        }
      }
      if (!r.ok)
        throw new Error(`Change sweep failed (${res}): ${r.error?.message}`);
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
        const r = await run.globalResource(
          f.resource,
          (ctx.now ?? (() => new Date()))(),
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
    const lookupDrops = await run.repairAndCheck(
      inheritedLookups,
      parent.findings
        .filter((f) => f.code === "patient_deleted")
        .flatMap((f) => f.targets ?? []),
    );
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
  "patient_deleted",
  "referenced_patients_unchecked",
  "incremental_scope",
  "filter_recovered",
  "fatal",
]);
