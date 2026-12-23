// @vitest-environment node
/** Stage 5A: original-project behaviours restored. */
import { describe, expect, it } from "vitest";
import { buildOfficeReport, type ReportInput } from "@/lib/reports/build";
import { parseStage4Settings } from "@/lib/stage4Settings";
import {
  duePriorMonths,
  PRIOR_YEAR_MONTHS,
  priorMonthsNeeded,
} from "@/server/stage4/caches";
import {
  buildSchedule,
  headerColor,
  layoutSchedule,
  NEUTRAL_HEADER,
  renderMorningPdf,
} from "@/server/stage4/morning";
import { hex, odColor } from "@/server/stage4/pdf";
import { S4_SQL } from "@/server/stage4/sql";

describe("prior-year coverage", () => {
  it("keeps the 14 months shiftMonths(current, 1 - i - 12), i = 0..13", () => {
    const m = priorMonthsNeeded("2026-12-23");
    expect(PRIOR_YEAR_MONTHS).toBe(14);
    expect(m).toHaveLength(14);
    expect(m[0]).toBe("2026-01"); // 1 - 0 - 12 = -11
    expect(m[1]).toBe("2025-12"); // same month last year
    expect(m[13]).toBe("2024-12"); // 1 - 13 - 12 = -24
    expect(new Set(m).size).toBe(14);
    expect(priorMonthsNeeded("2026-03-01")).toContain("2025-03");
  });

  it("keeps the seven-day freshness and six-hour check interval for every month", () => {
    const s = parseStage4Settings({}).settings;
    const now = new Date("2026-12-23T12:00:00Z");
    const months = priorMonthsNeeded("2026-12-23");
    const ok = (fetchedAt: string) =>
      months.map((month) => ({
        month,
        status: "ok" as const,
        fetchedAt,
        attemptedAt: fetchedAt,
        error: null,
        data: {},
      }));
    expect(
      duePriorMonths(ok("2026-12-20T12:00:00Z") as never, "2026-12-23", now, s),
    ).toEqual([]);
    expect(
      duePriorMonths(ok("2026-12-16T11:00:00Z") as never, "2026-12-23", now, s),
    ).toHaveLength(14);
    expect(duePriorMonths([], "2026-12-23", now, s)).toEqual(months);
    const failed = months.map((month) => ({
      month,
      status: "failed" as const,
      fetchedAt: null,
      attemptedAt: "2026-12-23T08:00:00Z",
      error: "x",
      data: null,
    }));
    expect(duePriorMonths(failed as never, "2026-12-23", now, s)).toEqual([]); // retried after six hours
    expect(
      duePriorMonths(
        failed as never,
        "2026-12-23",
        new Date("2026-12-23T14:01:00Z"),
        s,
      ),
    ).toHaveLength(14);
  });
});

const RED = -65536; // 0xFFFF0000
const BLUE = -16776961; // 0xFF0000FF
const GREEN = -16711936;
const ORANGE = -23296;

function sample(
  extraBlocks: Record<string, unknown>[] = [],
  ops = [1, 2, 3, 4, 5, 6],
) {
  return buildSchedule({
    ops: ops.map((id) => ({
      id,
      name: `Chair ${id}`,
      abbr: `C${id}`,
      hidden: 0,
      ishyg: id === 3 ? 1 : 0,
      dentist: id === 1 || id === 3 ? 1 : 0,
      hygienist: id === 3 ? 2 : 0,
    })),
    provs: [
      { id: 1, abbr: "DOC", lname: "Smith", hyg: 0, color: RED },
      { id: 2, abbr: "HYG", fname: "Hana", lname: "Lee", hyg: 1, color: BLUE },
    ],
    appts: [
      // Op 1: dentist visit with a hygienist set but not a hygiene appointment.
      {
        id: 10,
        op: 1,
        aptat: "2026-12-23 08:00:00",
        slots: 6,
        status: 1,
        prov: 1,
        hyg: 2,
        ishyg: 0,
        fname: "Alice",
        li: "Z",
      },
      // Op 3: hygiene appointment; procedures carry the dentist as provider.
      {
        id: 11,
        op: 3,
        aptat: "2026-12-23 09:00:00",
        slots: 12,
        status: 2,
        prov: 1,
        hyg: 2,
        ishyg: 1,
        fname: "Bob",
        li: "Q",
      },
      // Op 4: hygiene flag but no hygienist → provider.
      {
        id: 12,
        op: 4,
        aptat: "2026-12-23 10:00:00",
        slots: 3,
        status: 4,
        prov: 1,
        hyg: 0,
        ishyg: 1,
        color: GREEN,
        fname: "Cara",
        li: "M",
      },
      // Op 5: no assigned providers, no appointment colour.
      {
        id: 13,
        op: 5,
        aptat: "2026-12-23 11:00:00",
        slots: 3,
        status: 1,
        prov: 1,
        hyg: 0,
        ishyg: 0,
        fname: "Dee",
        li: "K",
      },
    ],
    blocks: extraBlocks,
    procs: [
      { id: 1, apt: 10, prov: 1, st: 1, fee: 300, abbr: "Crown" },
      { id: 2, apt: 11, prov: 1, st: 2, fee: 120, abbr: "Pro" },
      { id: 3, apt: 11, prov: 1, st: 2, fee: 80, abbr: "Exam" },
      { id: 4, apt: 12, prov: 1, st: 1, fee: 50, abbr: "Lim" },
      { id: 5, apt: 13, prov: 1, st: 3, fee: 999, abbr: "Old" },
    ],
    wo: new Map([
      [1, 100],
      [2, 20],
    ]),
    adj: new Map([[3, -10]]),
    adjustmentsInProduction: true,
  });
}

describe("morning schedule", () => {
  it("reads operatory hygiene flag and assigned dentist/hygienist", () => {
    expect(S4_SQL.operatories()).toMatch(
      /IsHygiene AS ishyg, ProvDentist AS dentist, ProvHygienist AS hygienist/,
    );
  });

  it("gross and net per appointment, operatory and office", () => {
    const s = sample();
    const a = (id: number) => s.appts.find((x) => x.id === id);
    expect(a(10)).toMatchObject({ gross: 300, production: 200 });
    expect(a(11)).toMatchObject({ gross: 200, production: 170 });
    expect(a(12)).toMatchObject({ gross: 50, production: 50 });
    expect(a(13)).toMatchObject({ gross: 0, production: 0 }); // status 3 excluded
    expect(s.opTotals[1]).toEqual({ net: 200, gross: 300 });
    expect(s.opTotals[3]).toEqual({ net: 170, gross: 200 });
    expect(s.officeTotal).toBe(420);
    expect(s.officeGross).toBe(550);
  });

  it("provider totals take the whole appointment: hygienist on hygiene visits, otherwise the provider", () => {
    const s = sample();
    expect(s.providerTotals).toEqual([
      { prov: 1, label: "Dr. Smith", production: 250, gross: 350 },
      { prov: 2, label: "Hana Lee", production: 170, gross: 200 },
    ]);
  });

  it("header colour: assigned dentist/hygienist, then appointment colour, then neutral", () => {
    const s = sample();
    const op = (id: number) =>
      s.ops.find((o) => o.id === id) ?? { id, name: "", abbr: "" };
    expect(headerColor(op(1), s)).toEqual(odColor(RED)); // dentist
    expect(headerColor(op(3), s)).toEqual(odColor(BLUE)); // hygiene chair → hygienist
    expect(headerColor(op(4), s)).toEqual(odColor(GREEN)); // appointment colour
    expect(headerColor(op(5), s)).toEqual(NEUTRAL_HEADER);
    expect(NEUTRAL_HEADER).toEqual(hex("#5f6b7a"));
  });

  it("broad blockouts (≥ max(3, ceil(visible/2)) chairs) span used columns without adding columns", () => {
    const block = (id: number, ops: number[], type = "Meeting") =>
      ops.map((op) => ({
        id,
        t1: "12:00:00",
        t2: "13:00:00",
        typename: type,
        color: ORANGE,
        op,
        note: "",
      }));
    // 6 visible chairs → threshold max(3, 3) = 3.
    const s = sample([
      ...block(1, [2, 5, 6]), // broad: 3 chairs, two of them unused
      ...block(2, [6]), // narrow: adds its chair
      ...block(3, [2, 6]), // narrow
    ]);
    const L = layoutSchedule(s);
    expect(L.columns.map((c) => c.id)).toEqual([1, 2, 3, 4, 5, 6]);
    const broad = L.blockouts.find((b) => b.id === 1);
    expect(broad?.officeWide).toBe(true);
    const s2 = sample(block(1, [2, 5, 6]));
    const L2 = layoutSchedule(s2);
    expect(L2.columns.map((c) => c.id)).toEqual([1, 3, 4, 5]); // no empty chair 2/6
    expect(L2.blockouts[0].cols).toEqual([0, 1, 2, 3]);
    // 8 visible chairs → threshold 4: three chairs is not broad.
    const s3 = sample(block(1, [2, 5, 6]), [1, 2, 3, 4, 5, 6, 7, 8]);
    expect(s3.blockouts[0].officeWide).toBe(false);
    expect(layoutSchedule(s3).columns.map((c) => c.id)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
  });

  it("PDF shows operatory name and net in headers, gross where different, and the read time", () => {
    const s = sample();
    const pdf = renderMorningPdf("2026-12-23", [
      {
        slug: "m",
        code: "MSC",
        name: "Midtown",
        ok: true,
        attempts: 1,
        schedule: s,
        readAt: "06:58",
      },
    ]);
    expect(pdf.text).toContain("Scheduled production $420 net · $550 gross");
    expect(pdf.text).toContain("Read from Open Dental at 06:58");
    expect(pdf.text).toContain("Chair 1");
    expect(pdf.text).toContain("$200 (gross $300)"); // chair 1 header and appointment
    expect(pdf.text).toContain("$50"); // chair 4: net equals gross, no gross shown
    expect(pdf.text).not.toContain("$50 (gross");
    expect(pdf.text).toContain("Hana Lee $170 (gross $200)");
    expect(pdf.text).not.toMatch(/Zyx|Quor/);
  });
});

describe("Patients dashboard measures", () => {
  const input = (rows: ReportInput["rows"]): ReportInput => ({
    office: "x",
    range: { from: "2026-12-01", to: "2026-12-31" },
    asOf: "2026-12-23",
    rows,
    available: { patients: true, providers: true },
    finance: {
      payments: [],
      payNumsWithSplits: new Set(),
      failedSplitLookups: new Set(),
      joinClaimprocs: [],
    },
    documentSampling: null,
  });

  it("assigned providers = distinct patient primary providers incl. unassigned; nonempty contact fields", () => {
    const rep = buildOfficeReport(
      input({
        providers: [
          { ProvNum: 1, Abbr: "DOC" },
          { ProvNum: 2, Abbr: "HYG" },
          { ProvNum: 3, Abbr: "NEW" },
          { ProvNum: 4, Abbr: "OLD", IsHidden: 1 },
        ],
        patients: [
          {
            PatNum: 1,
            PriProv: 1,
            Email: "a@x.test",
            WirelessPhone: "555",
            HmPhone: "",
          },
          {
            PatNum: 2,
            PriProv: 1,
            Email: "not-an-address",
            WirelessPhone: "",
            HmPhone: "444",
          },
          {
            PatNum: 3,
            PriProv: 0,
            Email: " ",
            WirelessPhone: "556",
            HmPhone: "445",
          },
          { PatNum: 4, PriProv: 4, Email: "", WirelessPhone: "", HmPhone: "" },
        ],
      }),
    );
    const p = rep.patients;
    expect(p.providerCount).toBe(3); // DOC, OLD, Unassigned — not the 3 active directory providers
    expect(p.activeProviders).toBe(3);
    expect(p.providerLoad.map((b) => b.label)).toContain("Unassigned");
    expect(p.withEmail).toBe(2); // nonempty, as in the original
    expect(p.withMobile).toBe(2);
    expect(p.withHomePhone).toBe(2);
    expect(p.contactFields).toEqual([
      { label: "Email", value: 2 },
      { label: "Wireless phone", value: 2 },
      { label: "Home phone", value: 2 },
    ]);
    // The additional contactability chart is kept.
    expect(
      p.contactability.find((b) => b.label === "Mobile and email")?.value,
    ).toBe(1);
    expect(rep.formatVersion).toBe(3);
  });
});
