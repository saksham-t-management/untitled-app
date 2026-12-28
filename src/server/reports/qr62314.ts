/**
 * The original Open Dental QR62314 "Practice Production and Collections"
 * report, run byte-for-byte from an immutable, checksum-verified asset through
 * the dedicated trusted-report path, and parsed from its own output.
 */
import QR62314_TEXT from "@/server/reports/sql/qr62314.sql?raw";
import {
  MAX_PAGE,
  mayHaveMore,
  OdError,
  type OdClient,
} from "@/server/od/client";
import { sha256Hex, TRUSTED_REPORTS } from "@/server/od/readonly";

export const QR62314_SHA256 = TRUSTED_REPORTS.QR62314;
export const QR62314_BYTES = 20017;

/** The verified report text. Refuses to return anything if the asset changed. */
export function qr62314Sql(text: string = QR62314_TEXT): string {
  if (sha256Hex(text) !== QR62314_SHA256)
    throw new Error(
      "QR62314 asset checksum mismatch: refusing to run a modified report",
    );
  return text;
}

export const QR_CODES = [
  "D0120",
  "D0140",
  "D0150",
  "ZCA031",
  "ZCA032",
  "ZCA033",
  "ZCA034",
] as const;
export type QrCode = (typeof QR_CODES)[number];
/** Header labels the report prints for each code (section 2). */
const CODE_LABEL: Record<QrCode, string> = {
  D0120: "D0120",
  D0140: "D0140",
  D0150: "D0150",
  ZCA031: "Perio - ZCA031",
  ZCA032: "Endo - ZCA032",
  ZCA033: "Ortho - ZCA033",
  ZCA034: "OS - ZCA034",
};

export type QrWindow = "current" | "mtd" | "ytd";
export type QrTotals = {
  gross: number | null;
  adjustments: number | null;
  writeoffs: number | null;
  net: number | null;
  collections: number | null;
  ratio: number | null;
  newPatients: number | null;
};
export type QrProvider = {
  label: string;
  production: Record<QrWindow, number | null>;
  counts: Record<QrCode, { day: number | null; mtd: number | null }>;
};
export type QrResult = {
  totals: Partial<Record<QrWindow, QrTotals>>;
  providers: QrProvider[];
  /** Header text found for every section-2 column key, in discovery order. */
  providerColumns: Array<{ key: string; label: string }>;
  rows: number;
};

// ---------- cell parsing ----------

/** Base64-encoded printable text (Open Dental encodes some mixed columns). */
export function decodePrintableBase64(s: string): string | null {
  if (s.length < 4 || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s))
    return null;
  const t = Buffer.from(s, "base64").toString("utf8");
  return /^[\x20-\x7e]+$/.test(t) ? t : null;
}
export const qrText = (v: unknown): string => {
  const s = v === null || v === undefined ? "" : String(v);
  return (decodePrintableBase64(s) ?? s).trim();
};
function parseFormatted(s: string): number | null {
  const m =
    /^(\()?\s*(-)?\s*\$?\s*(-)?([0-9]{1,3}(,[0-9]{3})+|[0-9]+)(\.[0-9]+)?\s*(%)?\s*(\))?$/.exec(
      s,
    );
  if (!m) return null;
  if (!!m[1] !== !!m[8]) return null;
  const neg = !!m[1] || !!m[2] || !!m[3];
  const n = Number(`${m[4].replace(/,/g, "")}${m[6] ?? ""}`);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
}
/**
 * Numbers, numeric strings, formatted amounts ("1,234.50", "$1,234.50",
 * "(12.00)"), percent strings ("87%") and base64-encoded printable values.
 */
export function qrValue(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  if (s === "") return null;
  const p = parseFormatted(s);
  if (p !== null) return p;
  const d = decodePrintableBase64(s);
  return d === null ? null : parseFormatted(d.trim());
}

// ---------- output parsing ----------

const SECTION1: Record<Exclude<keyof QrTotals, never>, string> = {
  gross: "Gross Production",
  adjustments: "Adjustment",
  writeoffs: "Writeoffs",
  net: "Net Production",
  collections: "Collections",
  ratio: "Ratio",
  newPatients: "NP",
};
const ROWTYPE: Record<string, QrWindow> = {
  Current: "current",
  MTD: "mtd",
  YTD: "ytd",
};

/**
 * Parse the report's rows. Section 1 columns are found by name. Section 2
 * columns are discovered from the header row ("Provider", "Daily D0120", …),
 * so repeated unnamed columns renamed by Open Dental map by their header text,
 * whatever their keys are and in whatever order the keys arrive.
 */
export function parseQr62314(rows: Record<string, unknown>[]): QrResult {
  const out: QrResult = {
    totals: {},
    providers: [],
    providerColumns: [],
    rows: rows.length,
  };
  if (!rows.length) return out;
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const rowTypeKey = keys.find((k) => qrText(k) === "RowType");
  if (!rowTypeKey) throw new OdError("malformed", "QR62314: no RowType column");
  const keyOf = (label: string) => keys.find((k) => qrText(k) === label);
  const header = rows.find((r) =>
    keys.some((k) => qrText(r[k]) === "Provider"),
  );
  const labelOfKey = new Map<string, string>();
  if (header)
    for (const k of keys) {
      const l = qrText(header[k]);
      if (l && k !== rowTypeKey) labelOfKey.set(l, k);
    }
  out.providerColumns = [...labelOfKey].map(([label, key]) => ({
    key,
    label,
  }));
  for (const r of rows) {
    const rt = qrText(r[rowTypeKey]);
    const w = ROWTYPE[rt];
    if (w) {
      const t = {} as QrTotals;
      for (const [m, col] of Object.entries(SECTION1) as Array<
        [keyof QrTotals, string]
      >) {
        const k = keyOf(col);
        t[m] = k === undefined ? null : qrValue(r[k]);
      }
      out.totals[w] = t;
      continue;
    }
    if (r === header || !header) continue;
    const pk = labelOfKey.get("Provider");
    if (pk === undefined) continue;
    const cell = (label: string) => {
      const k = labelOfKey.get(label);
      return k === undefined ? null : qrValue(r[k]);
    };
    const counts = {} as QrProvider["counts"];
    for (const c of QR_CODES)
      counts[c] = {
        day: cell(`Daily ${CODE_LABEL[c]}`),
        mtd: cell(`MTD ${CODE_LABEL[c]}`),
      };
    out.providers.push({
      label: qrText(r[pk]),
      production: {
        current: cell("Daily Production"),
        mtd: cell("MTD Production"),
        ytd: cell("YTD Production"),
      },
      counts,
    });
  }
  return out;
}

// ---------- execution ----------

const isTimeout = (e: unknown) =>
  e instanceof OdError && (e.kind === "timeout" || e.status === 504);

/**
 * Run QR62314 to completion. Timeouts are retried up to three times, 30
 * seconds apart; any other failure, or a fourth timeout, is thrown so the
 * caller records "could not run" (never "matched").
 */
export async function runQr62314(
  client: OdClient,
  opts: {
    maxPages?: number;
    sleep?: (ms: number) => Promise<void>;
    retryDelayMs?: number;
    retries?: number;
    text?: string;
  } = {},
): Promise<QrResult & { attempts: number }> {
  const sqlText = qr62314Sql(opts.text);
  const retries = opts.retries ?? 3;
  const delay = opts.retryDelayMs ?? 30000;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxPages = opts.maxPages ?? 50;
  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      const all: Record<string, unknown>[] = [];
      for (let page = 0; ; page++) {
        if (page >= maxPages)
          throw new OdError(
            "malformed",
            `QR62314 exceeded ${maxPages} pages; result treated as incomplete`,
          );
        const got = await client.trustedReport("QR62314", sqlText, all.length);
        if (got.length > MAX_PAGE)
          throw new OdError(
            "malformed",
            `QR62314 page larger than ${MAX_PAGE} rows`,
          );
        all.push(...got);
        if (!mayHaveMore(got.length)) break;
      }
      return { ...parseQr62314(all), attempts };
    } catch (e) {
      if (!isTimeout(e) || attempts > retries) throw e;
      await sleep(delay);
    }
  }
}
