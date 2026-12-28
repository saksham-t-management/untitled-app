/** Open Dental resource catalog: key / date / reference fields for indexing. */
export type ResourceSpec = {
  resource: string;
  key: string | null;
  date?: string;
  ref?: string;
  patient?: string;
};

export const RESOURCES: ReadonlyArray<ResourceSpec> = [
  { resource: "patients", key: "PatNum", patient: "PatNum" },
  {
    resource: "appointments",
    key: "AptNum",
    date: "AptDateTime",
    patient: "PatNum",
  },
  {
    resource: "procedurelogs",
    key: "ProcNum",
    date: "ProcDate",
    patient: "PatNum",
  },
  { resource: "providers", key: "ProvNum" },
  { resource: "operatories", key: "OperatoryNum" },
  {
    resource: "claims",
    key: "ClaimNum",
    date: "DateService",
    patient: "PatNum",
  },
  {
    resource: "claimprocs",
    key: "ClaimProcNum",
    date: "DateCP",
    ref: "ProcNum",
    patient: "PatNum",
  },
  { resource: "insplans", key: "PlanNum" },
  { resource: "inssubs", key: "InsSubNum" },
  { resource: "carriers", key: "CarrierNum" },
  { resource: "benefits", key: "BenefitNum" },
  { resource: "recalls", key: "RecallNum", patient: "PatNum" },
  { resource: "treatplans", key: "TreatPlanNum", patient: "PatNum" },
  { resource: "procedurecodes", key: "CodeNum" },
  { resource: "fees", key: "FeeNum" },
  { resource: "feescheds", key: "FeeSchedNum" },
  { resource: "payments", key: "PayNum", date: "PayDate", patient: "PatNum" },
  {
    resource: "adjustments",
    key: "AdjNum",
    date: "AdjDate",
    patient: "PatNum",
  },
  {
    resource: "commlogs",
    key: "CommlogNum",
    date: "CommDateTime",
    patient: "PatNum",
  },
  {
    resource: "statements",
    key: "StatementNum",
    date: "DateSent",
    patient: "PatNum",
  },
  { resource: "medications", key: "MedicationNum" },
  {
    resource: "labcases",
    key: "LabCaseNum",
    date: "DateTimeCreated",
    patient: "PatNum",
  },
  { resource: "userods", key: "UserNum" },
  { resource: "usergroups", key: "UserGroupNum" },
  {
    resource: "securitylogs",
    key: "SecurityLogNum",
    date: "LogDateTime",
    patient: "PatNum",
  },
  { resource: "subscriptions", key: null },
  {
    resource: "documents",
    key: "DocNum",
    date: "DateCreated",
    patient: "PatNum",
  },
  { resource: "patientnotes", key: "PatNum", patient: "PatNum" },
  { resource: "sheets", key: "SheetNum", patient: "PatNum" },
  {
    resource: "paysplits",
    key: "SplitNum",
    date: "DatePay",
    ref: "PayNum",
    patient: "PatNum",
  },
];

export const RESOURCE_MAP = new Map(RESOURCES.map((r) => [r.resource, r]));

export type PreparedRow = {
  recordKey: string;
  keyIsHash: boolean;
  patNum: number | null;
  recordDate: string | null;
  refKey: string | null;
  data: Record<string, unknown>;
};

/** Stable JSON for hashing keyless records (sorted keys). */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(",")}}`;
}

/** FNV-1a 64-bit over stable JSON — deterministic content key. */
export function contentHash(v: unknown): string {
  let h = 0xcbf29ce484222325n;
  const s = stableStringify(v);
  for (let i = 0; i < s.length; i++) {
    h ^= BigInt(s.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `h:${h.toString(16).padStart(16, "0")}`;
}

function toInt(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

/** Indexed reporting date: YYYY-MM-DD (raw JSON keeps the full timestamp). */
export function toDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  // Security logs come as "7/6/2023 11:48:55 AM"; everything else is ISO.
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(v.trim());
  const text = us
    ? `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`
    : v.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!m || m[1] === "0001") return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

/**
 * Prepare raw API rows for storage: complete JSON preserved, keys/dates/refs
 * extracted, deduplicated by key (last occurrence wins).
 */
export function prepareRows(
  resource: string,
  rows: ReadonlyArray<Record<string, unknown>>,
): { rows: PreparedRow[]; duplicates: number; missingKey: number } {
  const spec = RESOURCE_MAP.get(resource);
  if (!spec) throw new Error(`Unknown resource "${resource}"`);
  const out = new Map<string, PreparedRow>();
  let missingKey = 0;
  for (const data of rows) {
    let recordKey: string;
    let keyIsHash = false;
    const k = spec.key ? data[spec.key] : undefined;
    if (spec.key && k !== undefined && k !== null && k !== "") {
      recordKey = String(k);
    } else {
      if (spec.key) missingKey++;
      recordKey = contentHash(data);
      keyIsHash = true;
    }
    out.set(recordKey, {
      recordKey,
      keyIsHash,
      patNum: spec.patient ? toInt(data[spec.patient]) : null,
      recordDate: spec.date ? toDate(data[spec.date]) : null,
      refKey:
        spec.ref && data[spec.ref] != null ? String(data[spec.ref]) : null,
      data,
    });
  }
  return {
    rows: [...out.values()],
    duplicates: rows.length - out.size,
    missingKey,
  };
}
