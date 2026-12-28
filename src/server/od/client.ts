import { databaseProblem } from "@/server/db/problem";
import {
  backoffMs,
  LANE,
  MAX_PACE_WAIT_MS,
  type Pacer,
  paceGate,
  paceKey,
  parseRetryAfter,
} from "@/server/od/pacing";
import {
  assertReadOnlyRequest,
  SHORT_QUERY_PATH,
  type TrustedReportId,
} from "@/server/od/readonly";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type OdErrorKind =
  | "readonly"
  | "refused"
  | "not_found"
  | "bad_request"
  | "malformed"
  | "timeout"
  | "network"
  | "server"
  | "rate_limited"
  | "cancelled"
  | "empty_body";

/**
 * Whether more rows may follow. Offices return up to 100 or up to 1,000 rows
 * per request depending on their API permissions and version, whatever was
 * asked for, so either size can be a full page; any other size is the last.
 */
export const mayHaveMore = (rows: number) => rows === 100 || rows === 1000;
export const MAX_PAGE = 1000;

/** The office's own connection to Open Dental is down: nothing can be read. */
export const isOfficeOffline = (e: unknown) =>
  e instanceof OdError && /e-?connector/i.test(e.detail);

export class OdError extends Error {
  kind: OdErrorKind;
  status?: number;
  pagesFetched: number;
  rowsFetched: number;
  /** Error text returned by Open Dental (clipped), without method or path. */
  detail = "";
  retryAfterMs: number | null = null;
  /** A 400 that is Open Dental's generic internal error, not a refused request. */
  transient = false;
  constructor(
    kind: OdErrorKind,
    message: string,
    status?: number,
    pagesFetched = 0,
    rowsFetched = 0,
  ) {
    super(message);
    this.name = "OdError";
    this.kind = kind;
    this.status = status;
    this.pagesFetched = pagesFetched;
    this.rowsFetched = rowsFetched;
  }
  get retryable() {
    return (
      this.transient ||
      ["timeout", "network", "server", "rate_limited", "empty_body"].includes(
        this.kind,
      )
    );
  }
}

/** Per-office semaphore registry — independent queues, max N concurrent each. */
class Semaphore {
  private active = 0;
  private waiters: Array<() => void> = [];
  readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve, reject) => {
        const w = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          this.waiters = this.waiters.filter((x) => x !== w);
          reject(new OdError("cancelled", "cancelled"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(w);
      });
    }
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.waiters.shift()?.();
    };
  }
  get inFlight() {
    return this.active;
  }
}

const semaphores = new Map<string, Semaphore>();
export function officeSemaphore(office: string, max: number): Semaphore {
  let s = semaphores.get(office);
  if (!s || s.max !== max) {
    s = new Semaphore(max);
    semaphores.set(office, s);
  }
  return s;
}

export type OdClientOptions = {
  office: string;
  developerKey: string;
  customerKey: string;
  baseUrl: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  retries?: number;
  retryBaseMs?: number;
  concurrency?: number;
  /** Rows asked for per page (100–1000); offices that allow fewer send fewer. */
  pageLimit?: number;
  signal?: AbortSignal;
  /** Shared spacing and cooldowns for this customer key. */
  pacer?: Pacer;
  /** Who goes first when several requests wait for the key (see LANE). */
  lane?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
};

export type Params = Record<string, string | number | undefined>;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new OdError("cancelled", "cancelled"));
    const onAbort = () => {
      clearTimeout(t);
      reject(new OdError("cancelled", "cancelled"));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export class OdClient {
  readonly office: string;
  private auth: string;
  private paceId: string;
  private o: Required<
    Omit<OdClientOptions, "signal" | "developerKey" | "customerKey" | "pacer">
  > & {
    signal?: AbortSignal;
    pacer?: Pacer;
  };
  requests = 0;

  constructor(opts: OdClientOptions) {
    if (!opts.office) throw new Error("OdClient requires an explicit office");
    if (!opts.developerKey || !opts.customerKey)
      throw new Error(`Office ${opts.office} has no Open Dental credentials`);
    this.office = opts.office;
    this.auth = `ODFHIR ${opts.developerKey}/${opts.customerKey}`;
    this.paceId = paceKey(opts.customerKey);
    this.o = {
      office: opts.office,
      baseUrl: opts.baseUrl.replace(/\/+$/, ""),
      fetch: opts.fetch ?? ((u, i) => fetch(u, i)),
      timeoutMs: opts.timeoutMs ?? 30000,
      retries: opts.retries ?? 3,
      retryBaseMs: opts.retryBaseMs ?? 500,
      concurrency: Math.min(4, Math.max(1, opts.concurrency ?? 4)),
      pageLimit: Math.min(MAX_PAGE, Math.max(100, opts.pageLimit ?? 100)),
      signal: opts.signal,
      pacer: opts.pacer,
      lane: opts.lane ?? LANE.sync,
      now: opts.now ?? Date.now,
      sleep: opts.sleep ?? sleep,
      random: opts.random ?? Math.random,
    };
  }

  /** Never expose the auth header (e.g. via JSON.stringify / logs). */
  toJSON() {
    return { office: this.office, baseUrl: this.o.baseUrl };
  }

  private url(path: string, params?: Params) {
    const u = new URL(this.o.baseUrl + path);
    for (const [k, v] of Object.entries(params ?? {}))
      if (v !== undefined && v !== "") u.searchParams.set(k, String(v));
    return u.toString();
  }

  private async wait(ms: number) {
    try {
      await this.o.sleep(ms, this.o.signal);
    } catch (e) {
      if (this.o.signal?.aborted) throw new OdError("cancelled", "cancelled");
      throw e;
    }
  }

  /** Wait for this customer key's next slot, honoring cooldowns set meanwhile. */
  private async pace(pacer: Pacer) {
    const { store, intervalMs } = pacer;
    for (;;) {
      const ms = await store.reserve(this.paceId, intervalMs, MAX_PACE_WAIT_MS);
      if (ms === null)
        throw new OdError(
          "rate_limited",
          "Open Dental asked this customer key to wait longer than one request may; retry later",
        );
      if (ms > 0) await this.wait(ms);
      if (this.o.signal?.aborted) throw new OdError("cancelled", "cancelled");
      if ((await store.cooldownLeft(this.paceId)) <= 0) return;
    }
  }

  /**
   * Admission: the key's gate, then the office's in-flight limit, then the
   * paced slot. Waiting for a slot happens before the request timeout starts.
   */
  private async admit(): Promise<() => void> {
    const { pacer, signal } = this.o;
    const sem = officeSemaphore(this.office, this.o.concurrency);
    if (!pacer || pacer.intervalMs <= 0) {
      const release = await sem.acquire(signal);
      try {
        if (pacer) await this.pace(pacer);
        return release;
      } catch (e) {
        release();
        throw e;
      }
    }
    const leave = await paceGate(this.paceId).enter(
      this.o.lane,
      signal,
      () => new OdError("cancelled", "cancelled"),
    );
    let release: (() => void) | undefined;
    try {
      release = await sem.acquire(signal);
      await this.pace(pacer);
      return release;
    } catch (e) {
      release?.();
      throw e;
    } finally {
      leave();
    }
  }

  private retryDelay(err: OdError, attempt: number) {
    if (err.kind !== "rate_limited")
      return backoffMs(this.o.retryBaseMs, attempt, this.o.random);
    return (
      err.retryAfterMs ??
      backoffMs(
        Math.max(this.o.retryBaseMs, this.o.pacer?.intervalMs ?? 0),
        attempt,
        this.o.random,
      )
    );
  }

  async request(
    method: "GET" | "PUT",
    path: string,
    params?: Params,
    body?: unknown,
    trusted?: TrustedReportId,
  ): Promise<unknown> {
    try {
      assertReadOnlyRequest(method, path, body, trusted);
    } catch (e) {
      throw new OdError("readonly", (e as Error).message);
    }
    let attempt = 0;
    for (;;) {
      if (this.o.signal?.aborted) throw new OdError("cancelled", "cancelled");
      let release: (() => void) | undefined;
      let err: OdError;
      try {
        release = await this.admit();
        return await this.once(method, path, params, body);
      } catch (e) {
        // Pacing storage failed: nothing was sent, and it is not an Open Dental error.
        const db = databaseProblem(e);
        if (db) throw db;
        err =
          e instanceof OdError
            ? e
            : new OdError("network", (e as Error).message);
      } finally {
        release?.();
      }
      attempt++;
      const delay = this.retryDelay(err, attempt);
      if (err.kind === "rate_limited")
        await this.o.pacer?.store.cooldown(this.paceId, delay);
      if (
        !err.retryable ||
        attempt > this.o.retries ||
        delay > MAX_PACE_WAIT_MS
      )
        throw err;
      await this.wait(delay);
    }
  }

  private async once(
    method: string,
    path: string,
    params?: Params,
    body?: unknown,
  ) {
    if (this.o.signal?.aborted) throw new OdError("cancelled", "cancelled");
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    this.o.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), this.o.timeoutMs);
    this.requests++;
    // Timeout and cancellation stay armed through the body read: a stalled or
    // interrupted body is a failure, never an empty result.
    const classify = (e: unknown, stage: string) => {
      if (this.o.signal?.aborted) return new OdError("cancelled", "cancelled");
      if (ctrl.signal.aborted)
        return new OdError("timeout", `timeout ${stage} ${method} ${path}`);
      return new OdError(
        "network",
        `network error ${stage} ${method} ${path}: ${(e as Error)?.message ?? String(e)}`,
      );
    };
    const abortRace = new Promise<never>((_, reject) => {
      if (ctrl.signal.aborted) reject(new Error("aborted"));
      ctrl.signal.addEventListener(
        "abort",
        () => reject(new Error("aborted")),
        { once: true },
      );
    });
    abortRace.catch(() => {});
    let res: Response;
    let text: string;
    try {
      try {
        res = await Promise.race([
          this.o.fetch(this.url(path, params), {
            method,
            headers: {
              Authorization: this.auth,
              Accept: "application/json",
              ...(body ? { "Content-Type": "application/json" } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: ctrl.signal,
          }),
          abortRace,
        ]);
      } catch (e) {
        throw classify(e, "requesting");
      }
      try {
        const reading = res.text();
        reading.catch(() => {});
        text = await Promise.race([reading, abortRace]);
      } catch (e) {
        res.body?.cancel().catch(() => {});
        throw classify(e, "reading body of");
      }
    } finally {
      clearTimeout(timer);
      this.o.signal?.removeEventListener("abort", onAbort);
    }
    if (this.o.signal?.aborted) throw new OdError("cancelled", "cancelled");
    if (!res.ok) {
      const snippet = text.slice(0, 200).replace(/\s+/g, " ");
      const s = res.status;
      const kind: OdErrorKind =
        s === 401 || s === 403
          ? "refused"
          : s === 404
            ? "not_found"
            : s === 429
              ? "rate_limited"
              : s >= 500
                ? "server"
                : "bad_request";
      const err = new OdError(
        kind,
        `HTTP ${s} ${method} ${path}: ${snippet}`,
        s,
      );
      err.detail = snippet;
      err.transient =
        kind === "bad_request" &&
        /unexpected error occurred while processing your request/i.test(
          snippet,
        );
      if (kind === "rate_limited")
        err.retryAfterMs = parseRetryAfter(
          res.headers.get("retry-after"),
          this.o.now(),
        );
      throw err;
    }
    if (res.status === 204) return [];
    if (!text.trim())
      throw new OdError(
        "empty_body",
        `Empty response body from ${method} ${path}`,
        res.status,
      );
    try {
      return JSON.parse(text);
    } catch {
      throw new OdError(
        "malformed",
        `Malformed JSON from ${method} ${path}`,
        res.status,
      );
    }
  }

  /** GET returning a list; a single object is wrapped. Anything else is malformed. */
  async list(
    path: string,
    params?: Params,
  ): Promise<Record<string, unknown>[]> {
    const r = await this.request("GET", path, params);
    if (Array.isArray(r)) {
      if (r.some((x) => !x || typeof x !== "object" || Array.isArray(x)))
        throw new OdError("malformed", `Non-object rows from ${path}`);
      return r as Record<string, unknown>[];
    }
    if (r && typeof r === "object") return [r as Record<string, unknown>];
    throw new OdError("malformed", `Unexpected reply shape from ${path}`);
  }

  /**
   * Limit/Offset pagination until a short page. Yields each page. Throws on a
   * failed page (with pagesFetched) — never reports a partial pull as complete.
   */
  async *pages(
    path: string,
    params: Params = {},
    opts: { limit?: number; cap?: number } = {},
  ): AsyncGenerator<
    Record<string, unknown>[],
    { truncated: boolean; pages: number; rows: number }
  > {
    let limit =
      (opts.limit ?? 100) >= 100
        ? this.o.pageLimit
        : Math.max(1, opts.limit ?? 1);
    const cap = opts.cap ?? Number.POSITIVE_INFINITY;
    let offset = 0;
    let pages = 0;
    for (;;) {
      let rows: Record<string, unknown>[];
      try {
        rows = await this.list(path, {
          ...params,
          Limit: limit,
          Offset: offset,
        });
      } catch (e) {
        const err = e as OdError;
        // A large page may be too slow or not accepted: read the same rows in small ones.
        if (
          limit > 100 &&
          ["timeout", "server", "bad_request"].includes(err.kind) &&
          !isOfficeOffline(err)
        ) {
          limit = 100;
          continue;
        }
        err.pagesFetched = pages;
        err.rowsFetched = offset;
        throw err;
      }
      if (rows.length > limit)
        throw new OdError(
          "malformed",
          `Page larger than Limit from ${path}`,
          undefined,
          pages,
          offset,
        );
      pages++;
      offset += rows.length;
      if (rows.length) yield rows;
      if (limit > 100 ? !mayHaveMore(rows.length) : rows.length < limit)
        return { truncated: false, pages, rows: offset };
      if (offset >= cap) return { truncated: true, pages, rows: offset };
    }
  }

  async shortQuery(
    sql: string,
    offset = 0,
  ): Promise<Record<string, unknown>[]> {
    const r = await this.request(
      "PUT",
      SHORT_QUERY_PATH,
      { Offset: offset },
      { SqlCommand: sql },
    );
    if (!Array.isArray(r))
      throw new OdError("malformed", "ShortQuery did not return rows");
    return r as Record<string, unknown>[];
  }

  /**
   * Run a trusted, checksum-verified report asset (multi-statement original
   * SQL). The guard re-verifies the exact bytes; caller SQL is never accepted.
   */
  async trustedReport(
    id: TrustedReportId,
    sql: string,
    offset = 0,
  ): Promise<Record<string, unknown>[]> {
    const r = await this.request(
      "PUT",
      SHORT_QUERY_PATH,
      { Offset: offset },
      { SqlCommand: sql },
      id,
    );
    if (!Array.isArray(r))
      throw new OdError("malformed", `${id} did not return rows`);
    return r as Record<string, unknown>[];
  }
}
