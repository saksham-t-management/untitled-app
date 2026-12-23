// @vitest-environment node
/**
 * Renders the representative sample PDFs in docs/samples (synthetic data only)
 * and checks their content: Daily SnapShot for all 13 reference offices with
 * an unavailable office; morning schedule with many operatories, overlaps,
 * gross ≠ net, broad and narrow blockouts and an unavailable office.
 */
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REPORTING_OFFICES } from "@/lib/offices";
import {
  assembleSheet,
  DEFAULT_SNAPSHOT_SETTINGS,
  ratio,
  type SnapshotOffice,
  validateSnapshotSettings,
} from "@/lib/stage4/snapshot";
import {
  buildSchedule,
  layoutSchedule,
  renderMorningPdf,
} from "@/server/stage4/morning";
import { renderSnapshotPdf } from "@/server/stage4/snapshotPdf";

const pages = (b: Uint8Array) =>
  Buffer.from(b)
    .toString("latin1")
    .match(/\/Type \/Page /g)?.length ?? 0;

describe("representative sample PDFs", () => {
  it("Daily SnapShot: one page, all 13 reference offices, incomplete banner", () => {
    const offices: SnapshotOffice[] = REPORTING_OFFICES.map((o, i) => {
      const prod = 20000 + i * 3500;
      const coll = prod * (0.7 + (i % 4) * 0.08);
      const base: SnapshotOffice = {
        slug: o.slug,
        code: o.code,
        name: o.name,
        state: i === 5 ? "unavailable" : "ok",
        reasons:
          i === 5
            ? ["Cutoff refresh failed; no financial figures stored."]
            : [],
        remedies: [],
        notices: [],
        mtdProduction: i === 5 ? null : prod,
        mtdCollections: i === 5 ? null : Math.round(coll),
        mtdPct: null,
        mtdNewPatients: i === 5 ? null : 3 + (i % 5),
        dayProduction: i === 5 ? null : 1200 + i * 90,
        dayCollections: i === 5 ? null : 900 + i * 70,
        dayPct: null,
        projected: i === 5 ? null : prod + 6000 + i * 400,
        financialSource: "ledger",
        sourceTimes: {
          financial: null,
          newPatients: null,
          scheduled: null,
          priorYear: null,
        },
        priorYear: null,
      };
      return {
        ...base,
        mtdPct: ratio(base.mtdCollections, base.mtdProduction),
        dayPct: ratio(base.dayCollections, base.dayProduction),
      };
    });
    const sheet = assembleSheet({
      date: "2026-12-23",
      tz: "America/New_York",
      isToday: true,
      mode: "saved",
      offices,
      settings: validateSnapshotSettings({ ...DEFAULT_SNAPSHOT_SETTINGS }),
      generatedAt: "2026-12-23T23:00:00Z",
    });
    const pdf = renderSnapshotPdf(sheet);
    writeFileSync("docs/samples/daily-snapshot-sample.pdf", pdf.bytes);
    expect(pages(pdf.bytes)).toBe(1);
    for (const o of REPORTING_OFFICES)
      expect(pdf.text, o.code).toContain(o.code);
    expect(pdf.text).toMatch(/DATA INCOMPLETE/);
  });

  it("morning schedule: 12 operatories, overlaps, gross ≠ net, broad/narrow blockouts, unavailable office", () => {
    const ops = Array.from({ length: 12 }, (_, i) => ({
      id: i + 1,
      name: i === 2 ? "Hygiene A" : `Operatory ${i + 1}`,
      abbr: `OP${i + 1}`,
      hidden: 0,
      ishyg: i === 2 ? 1 : 0,
      dentist: i < 6 ? 1 : 0,
      hygienist: i === 2 ? 2 : 0,
    }));
    const appts: Record<string, unknown>[] = [];
    const procs: Record<string, unknown>[] = [];
    let n = 0;
    for (let op = 1; op <= 10; op++)
      for (let k = 0; k < 4; k++) {
        n++;
        const h = 8 + k * 2 + (op % 2);
        appts.push({
          id: n,
          op,
          aptat: `2026-12-23 ${String(h).padStart(2, "0")}:${op % 3 === 0 ? "30" : "00"}:00`,
          slots: 12 + (op % 3) * 3,
          status: k === 3 ? 4 : 1,
          prov: 1,
          hyg: op === 3 ? 2 : 0,
          ishyg: op === 3 ? 1 : 0,
          color: op === 9 ? -23296 : 0,
          fname: ["Ana", "Ben", "Cy", "Dee"][k],
          li: "Q",
        });
        procs.push({
          id: n * 10,
          apt: n,
          prov: 1,
          st: 1,
          fee: 150 + op * 20,
          abbr: "Comp",
        });
      }
    // Overlapping pair in operatory 1.
    appts.push({
      id: 900,
      op: 1,
      aptat: "2026-12-23 08:30:00",
      slots: 9,
      status: 1,
      prov: 1,
      hyg: 0,
      ishyg: 0,
      fname: "Eve",
      li: "Z",
    });
    procs.push({
      id: 9000,
      apt: 900,
      prov: 1,
      st: 2,
      fee: 1200,
      abbr: "Crown",
    });
    const block = (
      id: number,
      opsList: number[],
      t1: string,
      t2: string,
      type: string,
    ) =>
      (opsList.length ? opsList : [0]).map((op) => ({
        id,
        t1,
        t2,
        typename: type,
        color: -2830136,
        op,
        note: "",
      }));
    const s = buildSchedule({
      ops,
      provs: [
        { id: 1, abbr: "DOC", lname: "Smith", hyg: 0, color: -16744320 },
        {
          id: 2,
          abbr: "HYG",
          fname: "Hana",
          lname: "Lee",
          hyg: 1,
          color: -32768,
        },
      ],
      appts,
      blocks: [
        ...block(1, [1, 2, 3, 4, 5, 6, 7], "12:00:00", "13:00:00", "Lunch"), // broad (≥ 6 of 12)
        ...block(2, [11], "15:00:00", "16:00:00", "Meeting"), // narrow, adds column 11
      ],
      procs,
      wo: new Map([
        [9000, 300],
        [10, 40],
      ]),
      adj: new Map(),
      adjustmentsInProduction: false,
    });
    const L = layoutSchedule(s);
    expect(L.columns.map((c) => c.id)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]); // 12 has nothing: no empty column
    expect(L.blockouts.find((b) => b.id === 1)?.cols).toHaveLength(11);
    expect(L.appts.filter((a) => a.col === 0).some((a) => a.lanes > 1)).toBe(
      true,
    );
    expect(s.officeGross).not.toBe(s.officeTotal);
    const pdf = renderMorningPdf("2026-12-23", [
      {
        slug: "m",
        code: "MSC",
        name: "Midtown Smile Center",
        ok: true,
        attempts: 1,
        schedule: s,
        readAt: "06:55",
      },
      {
        slug: "x",
        code: "BAD",
        name: "Buckhead Atlanta Dentistry",
        ok: false,
        attempts: 2,
        error: "HTTP 503",
      },
    ]);
    writeFileSync("docs/samples/morning-schedule-sample.pdf", pdf.bytes);
    expect(pages(pdf.bytes)).toBe(2);
    expect(pdf.text).toContain("Schedule unavailable");
    expect(pdf.text).toMatch(/net · \$[\d,]+ gross/);
    expect(pdf.text).toContain("Read from Open Dental at 06:55");
    expect(pdf.text).not.toMatch(/503/);
  });
});
