// @vitest-environment node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OdClient, OdError, type FetchLike } from "@/server/od/client";
import {
  assertReadOnlyRequest,
  SHORT_QUERY_PATH,
  validateShortQuery,
} from "@/server/od/readonly";
import {
  parseQr62314,
  QR62314_BYTES,
  QR62314_SHA256,
  qr62314Sql,
  qrValue,
  runQr62314,
} from "@/server/reports/qr62314";
import { toBaseline } from "@/server/stage4/checks";

const FILE = "src/server/reports/sql/qr62314.sql";
const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("QR62314 asset", () => {
  it("is the exact original file: 20,017 bytes with the required SHA-256", () => {
    const bytes = readFileSync(FILE);
    expect(bytes.length).toBe(QR62314_BYTES);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      "cd2fca3159834afb6b4499505f4b04425a2c2e8545b1b0620b314f85e521c3bf",
    );
    expect(QR62314_SHA256).toBe(
      "cd2fca3159834afb6b4499505f4b04425a2c2e8545b1b0620b314f85e521c3bf",
    );
    // The bundled text is byte-identical to the file, comments included.
    expect(qr62314Sql()).toBe(bytes.toString("utf8"));
    expect(qr62314Sql()).toMatch(/^\/\*QR62314 Practice Production/);
  });

  it("executable SQL: paysplit by DatePay, every claim payment by CheckDate, D9986/D9987 first-procedure logic", () => {
    const s = qr62314Sql();
    expect(s).toContain("ps.SplitAmt AS 'PtInc'");
    expect(s).toContain("WHERE ps.DatePay BETWEEN");
    expect(s).toContain("cpay.CheckAmt AS 'InsInc'");
    expect(s).toContain("WHERE cpay.CheckDate BETWEEN");
    expect(s).not.toMatch(/IsPartial|PayAmt/);
    expect(s).toContain("WHERE pc.ProcCode IN ('D9986','D9987')");
    expect(s).toContain("AND !FIND_IN_SET(plf.CodeNum,@Broken)");
  });

  it("refuses a modified asset", () => {
    expect(() => qr62314Sql(`${qr62314Sql()} `)).toThrow(/checksum mismatch/);
  });

  it("the generic guard still rejects it; the trusted path accepts only the exact asset", () => {
    const s = qr62314Sql();
    expect(validateShortQuery(s).ok).toBe(false);
    expect(() =>
      assertReadOnlyRequest("PUT", SHORT_QUERY_PATH, { SqlCommand: s }),
    ).toThrow(/Read-only violation/);
    expect(() =>
      assertReadOnlyRequest(
        "PUT",
        SHORT_QUERY_PATH,
        { SqlCommand: s },
        "QR62314",
      ),
    ).not.toThrow();
    for (const other of [
      "DELETE FROM patient",
      "SELECT 1",
      s.replace("CURDATE()", "'2020-01-01'"),
    ])
      expect(() =>
        assertReadOnlyRequest(
          "PUT",
          SHORT_QUERY_PATH,
          { SqlCommand: other },
          "QR62314",
        ),
      ).toThrow(/does not match its verified report asset/);
    expect(() =>
      assertReadOnlyRequest("GET", "/patients", undefined, "QR62314"),
    ).toThrow();
  });
});

describe("QR62314 output parsing", () => {
  it("parses formatted, percent and base64 cells", () => {
    expect(qrValue("1,234.50")).toBe(1234.5);
    expect(qrValue("-1,234.50")).toBe(-1234.5);
    expect(qrValue("87%")).toBe(87);
    expect(qrValue("-3%")).toBe(-3);
    expect(qrValue(b64("2,000.10"))).toBe(2000.1);
    expect(qrValue(7)).toBe(7);
    expect(qrValue("")).toBeNull();
    expect(qrValue("abc")).toBeNull();
  });

  it("finds totals by name and provider columns from the header row, whatever the renamed keys", () => {
    // Integer-like renamed keys are reordered by JSON objects; mapping must not depend on order.
    const unnamed = ["", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
    const keys = [
      "Gross Production",
      "Adjustment",
      "Writeoffs",
      "Net Production",
      "Collections",
      "Ratio",
      "NP",
      ...unnamed,
    ];
    const labels = [
      "Provider",
      "Daily D0120",
      "Daily D0140",
      "Daily D0150",
      "Daily Perio - ZCA031",
      "Daily Endo - ZCA032",
      "Daily Ortho - ZCA033",
      "Daily OS - ZCA034",
      "Daily Production",
      "MTD D0120",
      "MTD D0140",
      "MTD D0150",
      "MTD Perio - ZCA031",
      "MTD Endo - ZCA032",
      "MTD Ortho - ZCA033",
      "MTD OS - ZCA034",
      "MTD Production",
      "YTD Production",
    ];
    const blanks = Object.fromEntries(unnamed.map((k) => [k, ""]));
    const total = (rt: string, v: string[], np: number) => ({
      RowType: b64(rt),
      ...Object.fromEntries(keys.slice(0, 6).map((k, i) => [k, v[i]])),
      NP: np,
      ...blanks,
    });
    const rows = [
      total(
        "Current",
        ["200.00", "-20.00", "15.00", "165.00", "415.00", "252%"],
        1,
      ),
      total(
        "MTD",
        ["1,260.00", "-20.00", "15.00", "1,225.00", "475.00", "39%"],
        2,
      ),
      total("YTD", ["12,760.50", "0.00", "0.00", "12,760.50", "0.00", "0%"], 3),
      {
        RowType: "",
        ...Object.fromEntries(keys.map((k, i) => [k, b64(labels[i])])),
      },
      {
        RowType: "",
        ...Object.fromEntries(
          keys.map((k, i) => [
            k,
            [
              "DOC",
              1,
              0,
              0,
              2,
              0,
              0,
              0,
              "165.00",
              3,
              0,
              1,
              2,
              0,
              0,
              4,
              "1,225.00",
              "12,760.50",
            ][i],
          ]),
        ),
      },
    ];
    // Round-trip through JSON as the client would receive it.
    const r = parseQr62314(JSON.parse(JSON.stringify(rows)));
    expect(r.totals.current).toEqual({
      gross: 200,
      adjustments: -20,
      writeoffs: 15,
      net: 165,
      collections: 415,
      ratio: 252,
      newPatients: 1,
    });
    expect(r.totals.mtd?.gross).toBe(1260);
    expect(r.totals.ytd?.net).toBe(12760.5);
    expect(r.providerColumns).toHaveLength(18);
    expect(r.providers).toHaveLength(1);
    expect(r.providers[0].label).toBe("DOC");
    expect(r.providers[0].production).toEqual({
      current: 165,
      mtd: 1225,
      ytd: 12760.5,
    });
    expect(r.providers[0].counts.D0120).toEqual({ day: 1, mtd: 3 });
    expect(r.providers[0].counts.ZCA031).toEqual({ day: 2, mtd: 2 });
    expect(r.providers[0].counts.ZCA034).toEqual({ day: 0, mtd: 4 });
    expect(r.providers[0].counts.D0150).toEqual({ day: 0, mtd: 1 });
  });

  it("a missing window is unavailable, never zero; an empty result is a genuine zero year", () => {
    const partial = toBaseline(
      {
        totals: {
          current: {
            gross: 1,
            adjustments: 0,
            writeoffs: 0,
            net: 1,
            collections: 0,
            ratio: 0,
            newPatients: 0,
          },
        },
        providers: [],
        providerColumns: [],
        rows: 1,
      },
      [],
    );
    expect(partial.figures.mtd.gross).toBeNull();
    const none = toBaseline(
      { totals: {}, providers: [], providerColumns: [], rows: 0 },
      [],
    );
    expect(none.figures.ytd).toMatchObject({ gross: 0, newPatients: 0 });
  });
});

describe("QR62314 execution", () => {
  const clientWith = (fetch: FetchLike) =>
    new OdClient({
      office: "t",
      developerKey: "d",
      customerKey: "c",
      baseUrl: "https://od.test/api/v1",
      fetch,
      retries: 0,
      timeoutMs: 5000,
    });

  it("sends the exact asset through the trusted path", async () => {
    const sent: string[] = [];
    const c = clientWith(async (_u, init) => {
      sent.push(JSON.parse(String(init.body)).SqlCommand);
      return Response.json([]);
    });
    const r = await runQr62314(c);
    expect(sent).toEqual([qr62314Sql()]);
    expect(r.rows).toBe(0);
  });

  it("retries timeouts up to three times, 30 seconds apart, then fails", async () => {
    let calls = 0;
    const waits: number[] = [];
    const c = clientWith(async () => {
      calls++;
      return new Response("gateway timeout", { status: 504 });
    });
    await expect(
      runQr62314(c, { sleep: async (ms) => void waits.push(ms) }),
    ).rejects.toBeInstanceOf(OdError);
    expect(calls).toBe(4);
    expect(waits).toEqual([30000, 30000, 30000]);
  });

  it("recovers after a timeout and does not retry other failures", async () => {
    let calls = 0;
    const ok = clientWith(async () =>
      ++calls === 1
        ? new Response("timeout", { status: 504 })
        : Response.json([]),
    );
    expect((await runQr62314(ok, { sleep: async () => {} })).attempts).toBe(2);
    let n = 0;
    const refused = clientWith(async () => {
      n++;
      return new Response("bad key", { status: 401 });
    });
    await expect(
      runQr62314(refused, { sleep: async () => {} }),
    ).rejects.toThrow(/401/);
    expect(n).toBe(1);
  });
});
