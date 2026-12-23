// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  deliveryList,
  nextDue,
  normalizeRecipients,
  validatePlaybook,
} from "@/lib/stage4/playbooks";
import { parseStage4Settings } from "@/lib/stage4Settings";
import { refreshLedger, storeLedgerMonth } from "@/server/reports/ledger";
import { refreshNewPatients } from "@/server/stage4/caches";
import {
  applicationFigures,
  baselineFigures,
  baselineValue,
  compareFigures,
  copyCheckOffice,
  runDataCheck,
  startRun,
} from "@/server/stage4/checks";
import { buildMime, tlsPlan } from "@/server/stage4/mail";
import {
  layoutSchedule,
  readOfficeSchedule,
  renderMorningPdf,
} from "@/server/stage4/morning";
import { drainOps } from "@/server/stage4/ops";
import {
  advancePlaybooks,
  claimSend,
  createPlaybook,
  getPlaybook,
  queueRunNow,
  runPlaybook,
} from "@/server/stage4/playbooks";
import { clientFor } from "@/server/reports/worker";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";
import {
  authOf,
  et,
  makeDeps,
  mimeParts,
  office,
  publishGeneration,
  rs,
  smtpCapture,
  subjectOf,
  TZ,
} from "@/server/stage4/__tests__/helpers";
import {
  createOdTenant,
  multiTenant,
  type OdTenant,
} from "@/server/stage4/__tests__/odPg";

describe("recipients and cadence", () => {
  const creator = "owner@practice.test";
  const base = {
    name: "Daily",
    metric: "daily-snapshot",
    cadence: "daily",
    sendTime: "18:00",
    recipients: [],
  };
  it("creator is mandatory and resolved server-side; extras deduplicated, max 25", () => {
    const v = validatePlaybook(
      {
        ...base,
        recipients: ["A@x.test", "a@x.test", "OWNER@practice.test", "b@x.test"],
        creatorEmail: "evil@x.test",
      },
      { creator, officeSlugs: [] },
    );
    expect(v.recipients).toEqual(["a@x.test", "b@x.test"]);
    expect(deliveryList(creator, v.recipients)).toEqual([
      creator,
      "a@x.test",
      "b@x.test",
    ]);
    expect(() =>
      normalizeRecipients(
        creator,
        Array.from({ length: 26 }, (_, i) => `u${i}@x.test`),
      ),
    ).toThrow(/25/);
    expect(
      normalizeRecipients(
        creator,
        Array.from({ length: 25 }, (_, i) => `u${i}@x.test`),
      ),
    ).toHaveLength(25);
    expect(() => normalizeRecipients(creator, ["not-an-email"])).toThrow();
    expect(() =>
      normalizeRecipients(creator, ["a@x.test\r\nBcc: z@y.test"]),
    ).toThrow();
  });
  it("metric-specific cadence rules", () => {
    expect(() =>
      validatePlaybook(
        {
          ...base,
          metric: "morning-schedule",
          cadence: "weekly",
          weekday: 1,
          offices: ["a"],
        },
        { creator, officeSlugs: ["a"] },
      ),
    ).toThrow(/daily only/);
    expect(() =>
      validatePlaybook(
        { ...base, metric: "morning-schedule", offices: [] },
        { creator, officeSlugs: ["a"] },
      ),
    ).toThrow(/office/);
    expect(() =>
      validatePlaybook(
        { ...base, figuresAsOf: "19:00" },
        { creator, officeSlugs: [] },
      ),
    ).toThrow(/later/);
    expect(() =>
      validatePlaybook(
        { ...base, cadence: "monthly", monthDay: 31 },
        { creator, officeSlugs: [] },
      ),
    ).toThrow();
  });
  it("next due in practice time for daily, weekly and monthly", () => {
    const after = et("2026-12-23 18:00");
    expect(
      nextDue(
        { cadence: "daily", sendTime: "18:00", weekday: null, monthDay: null },
        after,
        TZ,
      ).toISOString(),
    ).toBe(et("2026-12-24 18:00").toISOString());
    expect(
      nextDue(
        { cadence: "weekly", sendTime: "07:00", weekday: 1, monthDay: null },
        after,
        TZ,
      ).toISOString(),
    ).toBe(et("2026-12-28 07:00").toISOString());
    expect(
      nextDue(
        { cadence: "monthly", sendTime: "08:00", weekday: null, monthDay: 2 },
        after,
        TZ,
      ).toISOString(),
    ).toBe(et("2027-01-02 08:00").toISOString());
    // Across the March DST change.
    expect(
      nextDue(
        { cadence: "daily", sendTime: "07:00", weekday: null, monthDay: null },
        new Date("2027-03-14T05:00:00Z"),
        TZ,
      ).toISOString(),
    ).toBe("2027-03-14T11:00:00.000Z");
  });
});

describe("SMTP", () => {
  it("requires STARTTLS except for a loopback capture service", () => {
    expect(tlsPlan("smtp.example.com", 587, true)).toBe("starttls");
    expect(tlsPlan("smtp.example.com", 465, false)).toBe("implicit");
    expect(() => tlsPlan("smtp.example.com", 587, false)).toThrow(/STARTTLS/);
    expect(tlsPlan("127.0.0.1", 2525, false)).toBe("plain");
  });
  it("builds MIME with header-injection protection", () => {
    const m = buildMime("a@x.test", {
      to: ["b@x.test"],
      subject: "Hi\r\nBcc: evil@x.test",
      text: "body",
      attachments: [
        { filename: "r.csv", contentType: "text/csv", content: "a,b" },
      ],
    });
    expect(m.data).not.toMatch(/\r\nBcc:/);
    expect(mimeParts(m.data).find((p) => p.filename === "r.csv")?.body).toBe(
      "a,b",
    );
  });
  it("delivers through the isolated capture service", async () => {
    const cap = await smtpCapture();
    await cap.mailer.send({
      to: ["one@example.test", "two@example.test"],
      subject: "Test ✓",
      text: "hello",
      attachments: [
        {
          filename: "x.pdf",
          contentType: "application/pdf",
          content: new Uint8Array([37, 80, 68, 70]),
        },
      ],
    });
    await cap.close();
    expect(cap.messages).toHaveLength(1);
    expect(cap.messages[0].to).toEqual([
      "one@example.test",
      "two@example.test",
    ]);
    expect(cap.messages[0].auth).toBe(true);
    expect(cap.messages[0].data).toMatch(/Subject: =\?UTF-8\?B\?/);
    expect(
      mimeParts(cap.messages[0].data)
        .find((p) => p.filename === "x.pdf")
        ?.raw.toString("latin1"),
    ).toBe("%PDF");
  });
});

describe("baseline value parsing", () => {
  it("handles numbers, formatted amounts and base64 printable columns", () => {
    expect(baselineValue(12.5)).toBe(12.5);
    expect(baselineValue("1,234.50")).toBe(1234.5);
    expect(baselineValue("$1,234.50")).toBe(1234.5);
    expect(baselineValue("(12.00)")).toBe(-12);
    expect(baselineValue("-$5.25")).toBe(-5.25);
    expect(baselineValue(Buffer.from("$2,000.10").toString("base64"))).toBe(
      2000.1,
    );
    expect(baselineValue("abc")).toBeNull();
    expect(baselineValue("(12.00")).toBeNull();
  });
});

describe.skipIf(!hasDb)("morning schedule, playbooks and data checks", () => {
  let tdb: Awaited<ReturnType<typeof createTestDb>>;
  let tM: OdTenant;
  let tX: OdTenant;
  let cap: Awaited<ReturnType<typeof smtpCapture>>;
  let failMail = 0;
  const offices = [
    office("midtown-smile-center", "MSC", "Midtown Smile Center", "1"),
    office("buckhead-atlanta", "BA", "Buckhead Atlanta Dentistry", "2"),
  ];
  const clock = { t: et("2026-12-23 07:00") };
  let deps: ReturnType<typeof makeDeps>;
  const xDown = true;

  beforeAll(async () => {
    tdb = await createTestDb();
    tM = await createOdTenant("m");
    tX = await createOdTenant("x");
    tX.setFail(() =>
      xDown ? new Response("gateway down", { status: 503 }) : undefined,
    );
    cap = await smtpCapture({ failMail: () => failMail-- > 0 });
    await tM.seed({
      operatory: [
        { OperatoryNum: 1, OpName: "Operatory 1", Abbrev: "OP1", ItemOrder: 0 },
        { OperatoryNum: 2, OpName: "Operatory 2", Abbrev: "OP2", ItemOrder: 1 },
        { OperatoryNum: 3, OpName: "Hygiene", Abbrev: "HYG", ItemOrder: 2 },
        { OperatoryNum: 4, OpName: "Consult", Abbrev: "CON", ItemOrder: 3 },
      ],
      provider: [
        {
          ProvNum: 1,
          Abbr: "DOC",
          FName: "Sam",
          LName: "Smith",
          IsSecondary: 0,
          ProvColor: -16744320,
        },
        {
          ProvNum: 2,
          Abbr: "HYG",
          FName: "Hana",
          LName: "Lee",
          IsSecondary: 1,
          ProvColor: -32768,
        },
      ],
      patient: [
        { PatNum: 1, FName: "Alice", LName: "Zyxwerton" },
        { PatNum: 2, FName: "Bob", LName: "Quorvanski" },
        { PatNum: 3, FName: "Cara", LName: "Mbelleq" },
      ],
      appointment: [
        {
          AptNum: 1,
          PatNum: 1,
          AptStatus: 1,
          AptDateTime: "2026-12-23 08:00:00",
          Pattern: "XXXXXX",
          Op: 1,
          ProvNum: 1,
        },
        {
          AptNum: 2,
          PatNum: 2,
          AptStatus: 2,
          AptDateTime: "2026-12-23 08:15:00",
          Pattern: "XXXX",
          Op: 1,
          ProvNum: 1,
        },
        {
          AptNum: 3,
          PatNum: 3,
          AptStatus: 4,
          AptDateTime: "2026-12-23 09:00:00",
          Pattern: "XXX",
          Op: 99,
          ProvNum: 1,
        },
        {
          AptNum: 4,
          PatNum: 3,
          AptStatus: 5,
          AptDateTime: "2026-12-23 10:00:00",
          Op: 2,
          ProvNum: 1,
        },
        {
          AptNum: 5,
          PatNum: 3,
          AptStatus: 6,
          AptDateTime: "2026-12-23 11:00:00",
          Op: 2,
          ProvNum: 1,
        },
        {
          AptNum: 6,
          PatNum: 2,
          AptStatus: 1,
          AptDateTime: "2026-12-23 10:00:00",
          Pattern: "XXXXXXXXXXXX",
          Op: 3,
          ProvNum: 1,
          ProvHyg: 2,
          IsHygiene: 1,
          ColorOverride: -6250336,
        },
        {
          AptNum: 7,
          PatNum: 2,
          AptStatus: 7,
          AptDateTime: "2026-12-23 13:00:00",
          Op: 2,
          ProvNum: 1,
        },
      ],
      procedurecode: [
        { CodeNum: 1, ProcCode: "D2391", AbbrDesc: "Comp1" },
        { CodeNum: 2, ProcCode: "D1110", AbbrDesc: "Pro" },
      ],
      procedurelog: [
        {
          ProcNum: 10,
          PatNum: 1,
          AptNum: 1,
          ProvNum: 1,
          ProcStatus: 1,
          ProcFee: 100,
          UnitQty: 2,
          CodeNum: 1,
        },
        {
          ProcNum: 11,
          PatNum: 2,
          AptNum: 6,
          ProvNum: 2,
          ProcStatus: 1,
          ProcFee: 80,
          CodeNum: 2,
        },
        {
          ProcNum: 12,
          PatNum: 2,
          AptNum: 2,
          ProvNum: 1,
          ProcStatus: 2,
          ProcFee: 50,
          CodeNum: 1,
        },
      ],
      claimproc: [
        { ClaimProcNum: 1, ProcNum: 10, Status: 6, WriteOffEst: 30 },
        {
          ClaimProcNum: 2,
          ProcNum: 12,
          Status: 1,
          WriteOff: 5,
          DateCP: "2026-12-23",
        },
      ],
      adjustment: [
        { AdjNum: 1, ProcNum: 10, AdjDate: "2026-12-23", AdjAmt: -10 },
      ],
      schedule: [
        {
          ScheduleNum: 1,
          SchedDate: "2026-12-23",
          StartTime: "12:00:00",
          StopTime: "13:00:00",
          SchedType: 2,
          BlockoutType: 50,
          Note: "Lunch",
        },
        {
          ScheduleNum: 2,
          SchedDate: "2026-12-23",
          StartTime: "14:00:00",
          StopTime: "15:00:00",
          SchedType: 2,
          BlockoutType: 51,
          Note: "Team huddle",
        },
        {
          ScheduleNum: 3,
          SchedDate: "2026-12-23",
          StartTime: "07:00:00",
          StopTime: "07:30:00",
          SchedType: 2,
          BlockoutType: 50,
          Note: "",
        },
        {
          ScheduleNum: 4,
          SchedDate: "2026-12-23",
          StartTime: "08:00:00",
          StopTime: "17:00:00",
          SchedType: 1,
          ProvNum: 1,
        },
      ],
      scheduleop: [
        { ScheduleOpNum: 1, ScheduleNum: 2, OperatoryNum: 4 },
        ...[1, 2, 3, 4].map((o) => ({
          ScheduleOpNum: 10 + o,
          ScheduleNum: 3,
          OperatoryNum: o,
        })),
      ],
      definition: [
        {
          DefNum: 50,
          Category: 25,
          ItemName: "Office closed",
          ItemColor: -2830136,
        },
        { DefNum: 51, Category: 25, ItemName: "Meeting", ItemColor: -7357301 },
      ],
      preference: [
        { PrefName: "ApptModuleAdjustmentsInProd", ValueString: "1" },
      ],
    });
    const fetch = multiTenant({ [authOf("1")]: tM, [authOf("2")]: tX });
    deps = makeDeps({
      db: tdb.db,
      fetch,
      offices,
      clock,
      mailer: cap.mailer,
      env: { DATA_ALERT_EMAILS: "alerts@example.test" },
    });
  }, 90000);
  afterAll(async () => {
    await cap?.close();
    await tdb?.drop();
    await tM?.drop();
    await tX?.drop();
  });

  it("morning layout: columns, lanes, blockouts, fallback operatory, production and privacy", async () => {
    const before = tM.log.length;
    const s = await readOfficeSchedule(
      clientFor(deps, offices[0]),
      "2026-12-23",
    );
    const q = tM.log
      .slice(before)
      .map((l) => l.sql)
      .join("\n");
    expect(q).toMatch(/LEFT\(p\.LName, 1\) AS li/);
    expect(q).not.toMatch(/p\.LName AS/);
    expect(s.appts.map((a) => a.id).sort()).toEqual([1, 2, 3, 6]); // broken, planned, note excluded
    const a1 = s.appts.find((a) => a.id === 1);
    expect(a1).toMatchObject({
      patient: "Alice Z.",
      minutes: 30,
      production: 160,
      procedures: ["Comp1"],
    });
    expect(s.appts.find((a) => a.id === 2)?.production).toBe(45);
    expect(s.providerTotals).toEqual([
      { prov: 1, label: "Dr. Smith", production: 205, gross: 250 },
      { prov: 2, label: "Hana Lee", production: 80, gross: 80 },
    ]);
    const L = layoutSchedule(s);
    expect(L.columns.map((c) => c.id)).toEqual([1, 3, 4, 99]); // OP2 only has excluded/office-wide items
    expect(L.columns[3]).toMatchObject({ missing: true, abbr: "Op 99" });
    const lanes = L.appts
      .filter((a) => a.col === 0)
      .map((a) => [a.id, a.lane, a.lanes]);
    expect(lanes).toEqual([
      [1, 0, 2],
      [2, 1, 2],
    ]);
    const lunch = L.blockouts.find((b) => b.id === 1);
    expect(lunch?.officeWide).toBe(true);
    expect(lunch?.cols).toEqual([0, 1, 2, 3]);
    expect(L.blockouts.find((b) => b.id === 3)?.officeWide).toBe(true);
    expect(L.blockouts.find((b) => b.id === 2)).toMatchObject({
      officeWide: false,
      cols: [2],
      type: "Meeting",
    });
    expect(L.startMin).toBe(7 * 60);
    // Adjustments excluded when the preference is off.
    await tM.run(`UPDATE preference SET ValueString = '0'`);
    const off = await readOfficeSchedule(
      clientFor(deps, offices[0]),
      "2026-12-23",
    );
    expect(off.appts.find((a) => a.id === 1)?.production).toBe(170);
    await tM.run(`UPDATE preference SET ValueString = '1'`);
    const pdf = renderMorningPdf("2026-12-23", [
      {
        slug: "x",
        code: "ZZ",
        name: "Zed",
        ok: false,
        attempts: 2,
        error: "HTTP 503 SQL detail",
      },
      {
        slug: "m",
        code: "MSC",
        name: "Midtown Smile Center",
        ok: true,
        attempts: 1,
        schedule: s,
      },
    ]);
    const raw = Buffer.from(pdf.bytes).toString("latin1");
    expect(raw).toMatch(/\/MediaBox \[0 0 1224 792\]/);
    expect(raw.match(/\/Type \/Page /g)?.length).toBe(2);
    expect(pdf.text.indexOf("MSC · Midtown")).toBeLessThan(
      pdf.text.indexOf("ZZ · Zed"),
    );
    expect(pdf.text).not.toMatch(/Zyxwerton|Quorvanski|Mbelleq/);
    expect(pdf.text).toContain("Alice Z.");
    expect(pdf.text).toContain("Schedule unavailable");
    expect(pdf.text).not.toMatch(/503|SQL/);
  });

  it("morning playbook: retries an unavailable office once, alerts the team, keeps its page; skip-on-empty only for schedules", async () => {
    const pb = await createPlaybook(
      tdb.db,
      validatePlaybook(
        {
          name: "Morning",
          metric: "morning-schedule",
          cadence: "daily",
          sendTime: "07:00",
          offices: ["midtown-smile-center", "buckhead-atlanta"],
          recipients: ["frontdesk@example.test"],
        },
        {
          creator: "owner@example.test",
          officeSlugs: offices.map((o) => o.slug),
        },
      ),
      "owner@example.test",
      clock.t,
      TZ,
    );
    const before = tX.log.length;
    const r = await runPlaybook(deps, {
      id: pb.id,
      periodKey: "2026-12-23",
      manual: false,
    });
    expect(r.status).toBe("sent");
    expect(tX.log.length - before).toBe(2); // first try + one retry
    const report = cap.messages.find((m) =>
      m.to.includes("frontdesk@example.test"),
    );
    expect(report?.to).toEqual([
      "owner@example.test",
      "frontdesk@example.test",
    ]);
    const alert = cap.messages.find((m) =>
      m.to.includes("alerts@example.test"),
    );
    expect(mimeParts(alert?.data ?? "")[0].body).toMatch(
      /buckhead-atlanta: 2 attempt\(s\)/,
    );
    expect(report?.data).not.toMatch(/alerts@example\.test/);
    // A day with no appointments in successfully read offices is skipped when scheduled …
    const pb2 = await createPlaybook(
      tdb.db,
      validatePlaybook(
        {
          name: "Morning2",
          metric: "morning-schedule",
          cadence: "daily",
          sendTime: "07:00",
          offices: ["midtown-smile-center"],
        },
        {
          creator: "owner@example.test",
          officeSlugs: offices.map((o) => o.slug),
        },
      ),
      "owner@example.test",
      clock.t,
      TZ,
    );
    expect(
      await runPlaybook(deps, {
        id: pb2.id,
        periodKey: "2026-12-26",
        manual: false,
      }),
    ).toMatchObject({ status: "skipped" });
    // … but Run now still sends (today's date in practice time).
    clock.t = et("2026-12-26 07:05");
    expect(
      (
        await runPlaybook(deps, {
          id: pb2.id,
          periodKey: "manual:1",
          manual: true,
        })
      ).status,
    ).toBe("sent");
    clock.t = et("2026-12-23 07:00");
  });

  it("duplicate prevention and retries: one send per period, failures retried", async () => {
    const pb = await createPlaybook(
      tdb.db,
      validatePlaybook(
        { name: "AR", metric: "ar-aging", cadence: "daily", sendTime: "08:00" },
        { creator: "owner@example.test", officeSlugs: [] },
      ),
      "owner@example.test",
      clock.t,
      TZ,
    );
    failMail = 1;
    const r1 = await runPlaybook(deps, { id: pb.id, periodKey: "2026-12-23" });
    expect(r1).toMatchObject({ status: "failed", retryInSec: 600 });
    const r2 = await runPlaybook(deps, { id: pb.id, periodKey: "2026-12-23" });
    expect(r2.status).toBe("sent");
    const r3 = await runPlaybook(deps, { id: pb.id, periodKey: "2026-12-23" });
    expect(r3).toMatchObject({
      status: "skipped",
      reason: expect.stringMatching(/already sent/),
    });
    const rows = await tdb.raw(
      `SELECT status, attempts FROM playbook_sends WHERE playbook_id = $1`,
      [pb.id],
    );
    expect(rows).toEqual([{ status: "sent", attempts: 2 }]);
    expect(await claimSend(tdb.db, pb.id, "2026-12-23", false, 3)).toBeNull();
    const ar = cap.messages.filter((m) =>
      subjectOf(m.data).startsWith("AR Aging"),
    );
    expect(ar).toHaveLength(1);
    expect(
      mimeParts(ar[0].data).find((p) => p.filename?.endsWith(".csv"))?.body,
    ).toMatch(/^Office,Office name,Read date,As of/);
    const pbRow = await getPlaybook(tdb.db, pb.id);
    expect(pbRow).toMatchObject({
      sending_state: "skipped",
      creator_email: "owner@example.test",
    });
  });

  it("missed schedules catch up once after a restart; next due moves forward", async () => {
    const pb = await createPlaybook(
      tdb.db,
      validatePlaybook(
        {
          name: "PC",
          metric: "production-collections",
          cadence: "daily",
          sendTime: "06:00",
        },
        { creator: "owner@example.test", officeSlugs: [] },
      ),
      "owner@example.test",
      et("2026-12-20 07:00"),
      TZ,
    );
    expect(new Date(pb.next_due_at as string).toISOString()).toBe(
      et("2026-12-21 06:00").toISOString(),
    );
    clock.t = et("2026-12-23 09:00");
    const acts = await advancePlaybooks(deps);
    expect(acts.filter((a) => a.startsWith(`playbook:${pb.id}:`))).toEqual([
      `playbook:${pb.id}:2026-12-21`,
    ]);
    expect(
      new Date(
        (await getPlaybook(tdb.db, pb.id))?.next_due_at as string,
      ).toISOString(),
    ).toBe(et("2026-12-24 06:00").toISOString());
    expect(
      (await advancePlaybooks(deps)).filter((a) =>
        a.startsWith(`playbook:${pb.id}:`),
      ),
    ).toEqual([]);
    await tdb.raw(`UPDATE playbooks SET enabled = false WHERE id <> $1`, [
      pb.id,
    ]);
    const res = await drainOps(deps);
    expect(
      res.find((r) => r.key === `${pb.id}:2026-12-21`)?.outcome,
    ).toMatchObject({ status: "sent" });
  });

  it("Daily SnapShot delivery: [DATA INCOMPLETE] subject, affected offices named, Run now uses stored data only", async () => {
    await tdb.raw(`UPDATE playbooks SET enabled = false`);
    await storeLedgerMonth(tdb.db, "midtown-smile-center", "2026-12", {
      days: [
        {
          day: "2026-12-22",
          prov: 1,
          production: 700,
          adjustments: 0,
          writeoff: 0,
          ptIncome: 100,
          unearned: 0,
          insIncome: 0,
        },
      ],
      checks: [],
    });
    const pb = await createPlaybook(
      tdb.db,
      validatePlaybook(
        {
          name: "Snap",
          metric: "daily-snapshot",
          cadence: "daily",
          sendTime: "18:00",
          recipients: ["gm@example.test"],
        },
        { creator: "owner@example.test", officeSlugs: [] },
      ),
      "owner@example.test",
      clock.t,
      TZ,
    );
    const logM = tM.log.length;
    const logX = tX.log.length;
    const n = cap.messages.length;
    const r = await queueRunNow(
      deps,
      (await getPlaybook(tdb.db, pb.id)) as NonNullable<
        Awaited<ReturnType<typeof getPlaybook>>
      >,
    );
    const res = await drainOps(deps);
    expect(
      res.find((x) => x.key === `${pb.id}:${r.periodKey}`)?.outcome,
    ).toMatchObject({ status: "sent" });
    expect(tM.log.length).toBe(logM);
    expect(tX.log.length).toBe(logX);
    const msg = cap.messages
      .slice(n)
      .find((m) => m.to.includes("gm@example.test"));
    expect(subjectOf(msg?.data ?? "")).toMatch(
      /^\[DATA INCOMPLETE\] Daily SnapShot/,
    );
    const body =
      mimeParts(msg?.data ?? "").find((p) => p.type === "text/plain")?.body ??
      "";
    expect(body).toMatch(/BAD Buckhead Atlanta Dentistry/);
    const pdf = mimeParts(msg?.data ?? "").find((p) =>
      p.filename?.endsWith(".pdf"),
    );
    expect(pdf?.raw.toString("latin1").startsWith("%PDF")).toBe(true);
    expect(
      cap.messages.slice(n).some((m) => m.to.includes("alerts@example.test")),
    ).toBe(true);
    const art = (
      await tdb.raw(
        `SELECT kind, format, complete, frozen FROM report_artifacts WHERE kind = 'daily-snapshot-pdf' ORDER BY id DESC LIMIT 1`,
      )
    )[0];
    expect(art).toEqual({
      kind: "daily-snapshot-pdf",
      format: "pdf",
      complete: false,
      frozen: false,
    });
  });

  it("report reconciliation vs the original QR62314: preserved discrepancies, provider rows, code counts", async () => {
    const t = await createOdTenant("r");
    try {
      await t.seed({
        procedurecode: [
          { CodeNum: 1, ProcCode: "D0120" },
          { CodeNum: 2, ProcCode: "D9986" },
          { CodeNum: 3, ProcCode: "ZCA031" },
        ],
        provider: [
          { ProvNum: 1, Abbr: "DOC" },
          { ProvNum: 2, Abbr: "OLD", IsHidden: 1 },
        ],
        procedurelog: [
          {
            ProcNum: 1,
            PatNum: 1,
            ProvNum: 1,
            ProcStatus: 2,
            ProcDate: "2026-12-23",
            ProcFee: 100,
            UnitQty: 2,
            CodeNum: 1,
          },
          {
            ProcNum: 2,
            PatNum: 2,
            ProvNum: 1,
            ProcStatus: 2,
            ProcDate: "2026-12-10",
            ProcFee: 60,
            CodeNum: 3,
          },
          {
            ProcNum: 3,
            PatNum: 3,
            ProvNum: 2,
            ProcStatus: 2,
            ProcDate: "2026-03-01",
            ProcFee: 500,
            CodeNum: 2,
          },
        ],
        appointment: [
          {
            AptNum: 1,
            PatNum: 1,
            AptStatus: 2,
            AptDateTime: "2026-12-23 09:00:00",
          },
        ],
        adjustment: [
          { AdjNum: 1, ProvNum: 1, AdjDate: "2026-12-23", AdjAmt: -20 },
        ],
        claimproc: [
          {
            ClaimProcNum: 1,
            ProcNum: 1,
            ProvNum: 1,
            Status: 1,
            DateCP: "2026-12-23",
            WriteOff: 15,
          },
        ],
        payment: [
          {
            PayNum: 1,
            PatNum: 1,
            PayDate: "2026-12-22",
            PayAmt: 100,
            DateEntry: "2026-12-22",
          },
        ],
        paysplit: [
          {
            SplitNum: 1,
            PayNum: 1,
            ProvNum: 1,
            DatePay: "2026-12-22",
            SplitAmt: 60,
          },
          {
            SplitNum: 2,
            PayNum: 1,
            ProvNum: 1,
            DatePay: "2026-12-23",
            SplitAmt: 40,
          },
        ],
        claimpayment: [
          { ClaimPaymentNum: 1, CheckDate: "2026-12-23", CheckAmt: 300 },
          {
            ClaimPaymentNum: 2,
            CheckDate: "2026-12-23",
            CheckAmt: 75,
            IsPartial: 1,
          },
        ],
      });
      const o = office(
        "downtown-atlanta",
        "DA",
        "Downtown Atlanta Dental",
        "9",
      );
      const d2 = makeDeps({
        db: tdb.db,
        fetch: multiTenant({ [authOf("9")]: t }),
        offices: [o],
        clock: { t: et("2026-12-23 23:45") },
      });
      const c = clientFor(d2, o);
      await refreshLedger(tdb.db, c, o.slug, "2026-12-23", new Date(), rs, {
        force: true,
      });
      const months = Array.from(
        { length: 12 },
        (_, i) => `2026-${String(i + 1).padStart(2, "0")}`,
      );
      await refreshNewPatients(tdb.db, c, o.slug, months, "2026-12-23", rs);
      const base = await baselineFigures(c, 50);
      const app = await applicationFigures(
        tdb.db,
        o.slug,
        "2026-12-23",
        "2026-12-23",
        d2,
      );
      // QR62314: collections = paysplits by DatePay + every claim payment by CheckDate (no IsPartial filter).
      expect(base.figures.current).toEqual({
        gross: 200,
        adjustments: -20,
        writeoffs: 15,
        net: 165,
        collections: 415,
        newPatients: 1,
      });
      expect(app.figures.current).toMatchObject({
        gross: 200,
        adjustments: -20,
        writeoffs: 15,
        net: 165,
        collections: 415,
        newPatients: 1,
      });
      expect(base.ratios.current).toBe(252);
      expect(base.figures.ytd.newPatients).toBe(2); // D9986-only patient excluded
      expect(app.figures.ytd.newPatients).toBe(1); // first completed appointment
      expect(base.providers.map((p) => p.label)).toEqual(["DOC"]); // hidden provider excluded
      expect(base.providers[0].production).toEqual({
        current: 165,
        mtd: 225,
        ytd: 225,
      });
      expect(base.codeCounts.DOC.D0120).toEqual({ day: 1, mtd: 1 });
      expect(base.codeCounts.DOC.ZCA031).toEqual({ day: 0, mtd: 1 });
      const f = compareFigures(o.slug, app, base);
      const key = (x: { window: string; measure: string }) =>
        `${x.window}:${x.measure}`;
      expect(f.map(key).sort()).toEqual(
        ["mtd:newPatients", "ytd:newPatients"].sort(),
      );
      expect(
        f.find((x) => x.window === "mtd" && x.measure === "newPatients"),
      ).toMatchObject({ app: 1, baseline: 2, difference: -1 });
      // A full run records per-office results and alerts the team.
      const n = cap.messages.length;
      const d3 = {
        ...d2,
        mailer: cap.mailer,
        s4: parseStage4Settings({ DATA_ALERT_EMAILS: "alerts@example.test" })
          .settings,
      };
      const run = await runDataCheck(d3, "report", "manual", "manual:1");
      expect(run).toMatchObject({ status: "findings", findings: 2 });
      expect(
        cap.messages.slice(n).some((m) => m.to.includes("alerts@example.test")),
      ).toBe(true);
      const row = (
        await tdb.raw(
          `SELECT status, summary, offices FROM data_check_runs WHERE id = $1`,
          [(run as { id: number }).id],
        )
      )[0];
      expect((row.summary as { label: string }).label).toMatch(
        /original Open Dental QR62314 report, run unchanged/,
      );
      expect(
        (row.offices as Record<string, { codeCounts: unknown }>)[o.slug]
          .codeCounts,
      ).toBeTruthy();
      // Report timeouts: retried three times, then "could not run" — never a match.
      t.setFail((q) =>
        q.startsWith("/*QR62314")
          ? new Response("gateway timeout", { status: 504 })
          : undefined,
      );
      const before = t.log.length;
      const failed = await runDataCheck(d3, "report", "manual", "manual:2");
      t.setFail(null);
      expect(
        t.log.slice(before).filter((l) => l.sql.startsWith("/*QR62314")),
      ).toHaveLength(4);
      expect(failed).toMatchObject({ status: "findings", findings: 0 });
      const frow = (
        await tdb.raw(`SELECT offices FROM data_check_runs WHERE id = $1`, [
          (failed as { id: number }).id,
        ])
      )[0];
      expect(
        (frow.offices as Record<string, { status: string; error: string }>)[
          o.slug
        ],
      ).toMatchObject({
        status: "could not run",
        error: expect.stringMatching(/^QR62314 could not run/),
      });
    } finally {
      await t.drop();
    }
  });

  it("payroll delivery sends each newly frozen period exactly once", async () => {
    await tdb.raw(`UPDATE playbooks SET enabled = false`);
    const { freezePeriod } = await import("@/server/stage4/payroll");
    const { monthPeriod } = await import("@/lib/stage4/payroll");
    const old = monthPeriod("2026-09");
    await freezePeriod({
      db: tdb.db,
      offices,
      period: old,
      today: "2026-12-23",
      rs,
      tz: TZ,
      manual: true,
      late: true,
      by: null,
      jobRef: null,
      stale: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    const pb = await createPlaybook(
      tdb.db,
      validatePlaybook(
        {
          name: "Payroll",
          metric: "payroll",
          cadence: "daily",
          sendTime: "09:00",
          options: { payrollPeriods: "month" },
        },
        { creator: "owner@example.test", officeSlugs: [] },
      ),
      "owner@example.test",
      clock.t,
      TZ,
    );
    expect(
      await runPlaybook(deps, { id: pb.id, periodKey: "2026-12-23" }),
    ).toMatchObject({ status: "skipped" });
    await new Promise((r) => setTimeout(r, 20));
    await freezePeriod({
      db: tdb.db,
      offices,
      period: monthPeriod("2026-11"),
      today: "2026-12-23",
      rs,
      tz: TZ,
      manual: false,
      late: false,
      by: null,
      jobRef: "job:1",
      stale: ["buckhead-atlanta"],
    });
    const n = cap.messages.length;
    expect(
      await runPlaybook(deps, { id: pb.id, periodKey: "2026-12-24" }),
    ).toMatchObject({ status: "sent" });
    expect(
      await runPlaybook(deps, { id: pb.id, periodKey: "2026-12-25" }),
    ).toMatchObject({ status: "skipped" });
    const sent = cap.messages.slice(n);
    expect(sent).toHaveLength(1);
    expect(subjectOf(sent[0].data)).toMatch(
      /Payroll inputs \(frozen\) — 2026-11 \[DATA INCOMPLETE\]/,
    );
    expect(
      mimeParts(sent[0].data)
        .filter((p) => p.filename?.endsWith(".csv"))
        .map((p) => p.filename),
    ).toEqual([
      "payroll-2026-11-01-2026-11-30-summary.csv",
      "payroll-2026-11-01-2026-11-30-daily.csv",
    ]);
  });

  it("overlapping runs of the same kind are prevented", async () => {
    const a = await startRun(tdb.db, "copy", "manual", "x");
    const b = await startRun(tdb.db, "copy", "manual", "y");
    expect(a).not.toBeNull();
    expect(b).toBeNull();
    await tdb.raw(`UPDATE data_check_runs SET status = 'ok' WHERE id = $1`, [
      a,
    ]);
  });

  it("copy check classifies missing, outdated, removed and ignores newer records", async () => {
    const t = await createOdTenant("c");
    try {
      const o = office(
        "alpharetta",
        "ALP",
        "Alpharetta Dental Associates",
        "8",
      );
      const g = await publishGeneration(
        tdb.db,
        o.slug,
        {
          payments: [
            {
              PayNum: 1,
              PayDate: "2026-12-20",
              PayAmt: 100,
              DateEntry: "2026-12-20",
              SecDateTEdit: "2026-12-20 10:00:00",
            },
            {
              PayNum: 2,
              PayDate: "2026-12-20",
              PayAmt: 50,
              DateEntry: "2026-12-20",
              SecDateTEdit: "2026-12-20 10:00:00",
            },
            {
              PayNum: 3,
              PayDate: "2026-12-21",
              PayAmt: 70,
              DateEntry: "2026-12-21",
              SecDateTEdit: "2026-12-21 10:00:00",
            },
          ],
          paysplits: [],
          appointments: [
            {
              AptNum: 1,
              AptDateTime: "2026-12-21 09:00:00",
              DateTStamp: "2026-12-01 00:00:00",
            },
          ],
          adjustments: [],
        },
        [
          {
            resource: "payments",
            rangeFrom: "2026-11-01",
            rangeTo: "2026-12-23",
          },
          { resource: "paysplits" },
          { resource: "appointments", rangeFrom: "2026-12-01", rangeTo: null },
          { resource: "adjustments", status: "partial" },
        ],
      );
      const pullStart = new Date(g.startedAt);
      const local = (d: Date) =>
        new Intl.DateTimeFormat("sv-SE", {
          timeZone: TZ,
          dateStyle: "short",
          timeStyle: "medium",
        }).format(d);
      await t.seed({
        payment: [
          {
            PayNum: 1,
            PayDate: "2026-12-20",
            PayAmt: 100,
            DateEntry: "2026-12-20",
            SecDateTEdit: "2026-12-20 10:00:00",
          },
          {
            PayNum: 2,
            PayDate: "2026-12-20",
            PayAmt: 55,
            DateEntry: "2026-12-20",
            SecDateTEdit: "2026-12-20 11:00:00",
          }, // outdated
          {
            PayNum: 4,
            PayDate: "2026-12-21",
            PayAmt: 20,
            DateEntry: "2026-12-21",
            SecDateTEdit: "2026-12-21 09:00:00",
          }, // missing
          {
            PayNum: 5,
            PayDate: "2026-12-21",
            PayAmt: 30,
            DateEntry: "2026-12-21",
            SecDateTEdit: local(new Date(pullStart.getTime() + 60000)),
          }, // newer
          {
            PayNum: 6,
            PayDate: "2026-10-01",
            PayAmt: 30,
            DateEntry: "2026-10-01",
          }, // outside the advertised window
        ],
        appointment: [
          {
            AptNum: 1,
            AptStatus: 1,
            AptDateTime: "2026-12-21 09:00:00",
            DateTStamp: "2026-12-01 00:00:00",
          },
        ],
      });
      const d2 = makeDeps({
        db: tdb.db,
        fetch: multiTenant({ [authOf("8")]: t }),
        offices: [o],
        clock: { t: new Date(pullStart.getTime() + 3600000) },
      });
      const r = await copyCheckOffice(tdb.db, clientFor(d2, o), o.slug, d2);
      const kinds = r.findings
        .map((f) => `${f.resource}:${f.kind}:${f.id}`)
        .sort();
      expect(kinds).toEqual([
        "payments:missing:4",
        "payments:outdated:2",
        "payments:removed:3",
      ]);
      expect(r.newer).toBe(1);
      expect(r.resources.adjustments).toMatchObject({ checked: false });
      expect(r.resources.appointments).toMatchObject({
        checked: true,
        findings: 0,
      });
      expect(r.resources.paysplits).toMatchObject({
        checked: true,
        findings: 0,
      });
    } finally {
      await t.drop();
    }
  });
});
