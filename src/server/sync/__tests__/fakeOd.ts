/** Synthetic Open Dental API (no real records) for controlled tests. */
import type { FetchLike } from "@/server/od/client";

export type Row = Record<string, unknown>;
export type Dataset = Record<string, Row[]>;

export type FakeReq = {
  method: string;
  path: string;
  params: URLSearchParams;
  auth: string;
  n: number;
};

export type FakeOptions = {
  /** auth header → dataset; requests with unknown auth get 401. */
  tenants: Record<string, Dataset>;
  /** Return a Response to inject a failure, or undefined to serve normally. */
  fail?: (req: FakeReq) => Response | undefined;
  /** Filters this fake rejects with 400 (to simulate unsupported change filters). */
  unsupportedFilters?: string[];
  delayMs?: number;
};

const FILTERS: Record<string, (row: Row, v: string) => boolean> = {
  PatNum: (r, v) => String(r.PatNum) === v,
  ClaimNum: (r, v) => String(r.ClaimNum) === v,
  PayNum: (r, v) => String(r.PayNum) === v,
  DateTStamp: (r, v) => String(r.DateTStamp ?? "") >= v,
  SecDateTEdit: (r, v) => String(r.SecDateTEdit ?? "") >= v,
  DateEntry: (r, v) => String(r.DateEntry ?? "") >= v,
  dateStart: (r, v) => String(r.AptDateTime ?? "").slice(0, 10) >= v,
  dateEnd: (r, v) => String(r.AptDateTime ?? "").slice(0, 10) <= v,
};

/** Documented value formats; the real API answers 400 to anything else. */
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const FORMATS: Record<string, [RegExp, string]> = {
  DateTStamp: [DATE_TIME, "yyyy-MM-dd HH:mm:ss"],
  SecDateTEdit: [DATE_TIME, "yyyy-MM-dd HH:mm:ss"],
  DateEntry: [DATE, "yyyy-MM-dd"],
  dateStart: [DATE, "yyyy-MM-dd"],
  dateEnd: [DATE, "yyyy-MM-dd"],
};

export function fakeOd(opts: FakeOptions) {
  const log: FakeReq[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let n = 0;
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const auth = String(
      (init.headers as Record<string, string>)?.Authorization ?? "",
    );
    const req: FakeReq = {
      method: String(init.method ?? "GET"),
      path: u.pathname.replace(/^\/api\/v1/, ""),
      params: u.searchParams,
      auth,
      n: n++,
    };
    log.push(req);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
      const injected = opts.fail?.(req);
      if (injected) return injected;
      const data = opts.tenants[auth];
      if (!data) return new Response("bad key", { status: 401 });
      for (const f of opts.unsupportedFilters ?? [])
        if (u.searchParams.has(f))
          return new Response(`${f} not supported`, { status: 400 });
      for (const [k, v] of u.searchParams) {
        const format = FORMATS[k];
        if (format && !format[0].test(v))
          return Response.json(`${k} format must be ${format[1]}.`, {
            status: 400,
          });
      }
      const parts = req.path.split("/").filter(Boolean);
      const resource = parts[0];
      if (parts.length === 2) {
        const key =
          resource === "patients" || resource === "patientnotes"
            ? "PatNum"
            : "";
        const row = (data[resource] ?? []).find(
          (r) => String(r[key]) === parts[1],
        );
        return row
          ? Response.json(row)
          : new Response("not found", { status: 404 });
      }
      if (!(resource in data)) return new Response("unknown", { status: 404 });
      let rows = data[resource];
      for (const [k, v] of u.searchParams) {
        const f = FILTERS[k];
        if (f) rows = rows.filter((r) => f(r, v));
      }
      const limit = Number(u.searchParams.get("Limit") ?? 100);
      const offset = Number(u.searchParams.get("Offset") ?? 0);
      return Response.json(rows.slice(offset, offset + limit));
    } finally {
      inFlight--;
    }
  };
  return {
    fetch,
    log,
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

/** A small synthetic practice. Names are obviously synthetic. */
export function syntheticPractice(prefix = 0): Dataset {
  const P = (i: number) => prefix + i;
  const patients = Array.from({ length: 12 }, (_, i) => ({
    PatNum: P(i + 1),
    LName: `Synthetic${i + 1}`,
    FName: "Test",
    PatStatus: i === 11 ? "Inactive" : "Patient",
  }));
  const appointments = [1, 2, 3, 4, 5].map((i) => ({
    AptNum: P(100 + i),
    PatNum: P(i),
    AptDateTime: `2026-12-${String(10 + i).padStart(2, "0")} 09:00:00`,
    AptStatus: "Complete",
    DateTStamp: "2026-12-15 10:00:00",
  }));
  const procedurelogs = [1, 2, 3, 4].map((i) => ({
    ProcNum: P(200 + i),
    PatNum: P(i),
    ProcDate: `2026-12-${String(10 + i).padStart(2, "0")}T00:00:00`,
    ProcFee: 100 * i,
    DateTStamp: "2026-12-15 10:00:00",
  }));
  const claims = [
    {
      ClaimNum: P(300),
      PatNum: P(2),
      DateService: "2026-12-12",
      SecDateTEdit: "2026-12-15 10:00:00",
    },
  ];
  const claimprocs = [
    {
      ClaimProcNum: P(400),
      ClaimNum: P(300),
      PatNum: P(2),
      ProcNum: P(202),
      DateCP: "2026-12-13",
    },
  ];
  const payments = [
    {
      PayNum: P(500),
      PatNum: P(6),
      PayDate: "2026-12-14",
      PayAmt: 50,
      DateEntry: "2026-12-14",
    },
  ];
  const paysplits = [
    {
      SplitNum: P(600),
      PayNum: P(500),
      PatNum: P(6),
      DatePay: "2026-12-14",
      SplitAmt: 50,
    },
  ];
  const adjustments = [
    { AdjNum: P(700), PatNum: P(12), AdjDate: "2026-12-01", AdjAmt: -10 },
  ];
  const providers = [
    { ProvNum: 1, Abbr: "DOC1" },
    { ProvNum: 2, Abbr: "HYG1" },
  ];
  const empty: Dataset = {};
  for (const r of [
    "operatories",
    "insplans",
    "inssubs",
    "carriers",
    "benefits",
    "procedurecodes",
    "fees",
    "feescheds",
    "recalls",
    "treatplans",
    "commlogs",
    "statements",
    "medications",
    "labcases",
    "userods",
    "usergroups",
    "securitylogs",
    "subscriptions",
    "documents",
    "sheets",
    "patientnotes",
  ])
    empty[r] = [];
  return {
    ...empty,
    patients,
    appointments,
    procedurelogs,
    claims,
    claimprocs,
    payments,
    paysplits,
    adjustments,
    providers,
    subscriptions: [
      {
        EndPointUrl: "https://example.invalid/hook",
        WatchTable: "Appointment",
      },
    ],
  };
}
