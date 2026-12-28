// @vitest-environment node
/** Regressions for the five Stage 4 review findings. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validatePlaybook } from "@/lib/stage4/playbooks";
import {
  ledgerMonths,
  refreshLedger,
  retainedMonths,
  storeLedgerMonth,
} from "@/server/reports/ledger";
import { clientFor, drainTasks } from "@/server/reports/worker";
import {
  readCache,
  readNewPatientDays,
  refreshNewPatients,
  refreshScheduled,
} from "@/server/stage4/caches";
import { advanceCutoffs, registerCutoff } from "@/server/stage4/cutoff";
import { buildSchedule } from "@/server/stage4/morning";
import { drainOps } from "@/server/stage4/ops";
import { advanceFreezes } from "@/server/stage4/payroll";
import { createPlaybook, runPlaybook } from "@/server/stage4/playbooks";
import { getSheet, writeSetting } from "@/server/stage4/snapshot";
import { S4_SQL } from "@/server/stage4/sql";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";
import {
  authOf,
  et,
  makeDeps,
  mimeParts,
  office,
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

describe("morning production counts only procedure statuses 1 and 2", () => {
  it("excludes other statuses from appointment and office production", () => {
    const s = buildSchedule({
      ops: [{ id: 1, name: "Op 1", abbr: "OP1" }],
      provs: [{ id: 1, abbr: "DOC", lname: "Smith", hyg: 0 }],
      appts: [
        {
          id: 10,
          op: 1,
          aptat: "2026-12-23 09:00:00",
          slots: 6,
          status: 1,
          prov: 1,
        },
      ],
      blocks: [],
      procs: [
        { id: 1, apt: 10, prov: 1, st: 1, fee: 100, abbr: "Exam" },
        { id: 2, apt: 10, prov: 1, st: 3, fee: 900, abbr: "Old" },
        { id: 3, apt: 10, prov: 1, st: 6, fee: 50, abbr: "Deleted" },
      ],
      wo: new Map(),
      adj: new Map(),
      adjustmentsInProduction: false,
    });
    expect(s.appts[0].production).toBe(100);
    expect(s.appts[0].procedures).toEqual(["Exam"]);
    expect(s.officeTotal).toBe(100);
    expect(s.providerTotals).toEqual([
      { prov: 1, label: "Dr. Smith", production: 100, gross: 100 },
    ]);
    expect(S4_SQL.apptProcs([10])).toMatch(/pl\.ProcStatus IN \(1, 2\)/);
  });
});

describe.skipIf(!hasDb)("Stage 4 review regressions", () => {
  let tdb: Awaited<ReturnType<typeof createTestDb>>;
  let tA: OdTenant;
  let tB: OdTenant;
  let tE: OdTenant;
  let tX: OdTenant;
  let cap: Awaited<ReturnType<typeof smtpCapture>>;
  const A = office("midtown-smile-center", "MSC", "Midtown Smile Center", "1");
  const B = office("buckhead-atlanta", "BA", "Buckhead Atlanta Dentistry", "2");
  const E = office("east-cobb", "EC", "East Cobb Dental", "3");
  const X = office("decatur", "DEC", "Decatur Dental", "4");
  const all = [A, B, E, X];
  const clock = { t: et("2026-12-23 14:00") };
  let fetch: ReturnType<typeof multiTenant>;
  const depsFor = (offices = all, env: Record<string, string> = {}) =>
    makeDeps({ db: tdb.db, fetch, offices, clock, mailer: cap.mailer, env });

  beforeAll(async () => {
    tdb = await createTestDb();
    [tA, tB, tE, tX] = await Promise.all([
      createOdTenant("fa"),
      createOdTenant("fb"),
      createOdTenant("fe"),
      createOdTenant("fx"),
    ]);
    tX.setFail(() => new Response("gateway down", { status: 503 }));
    cap = await smtpCapture();
    // Office A: completed work on Dec 1, Dec 23 and a later-dated Dec 28 entry; scheduled work Dec 29.
    await tA.seed({
      procedurelog: [
        {
          ProcNum: 1,
          PatNum: 1,
          ProvNum: 1,
          ProcStatus: 2,
          ProcDate: "2026-12-01",
          ProcFee: 1000,
        },
        {
          ProcNum: 2,
          PatNum: 1,
          ProvNum: 1,
          ProcStatus: 2,
          ProcDate: "2026-12-23",
          ProcFee: 500,
        },
        {
          ProcNum: 3,
          PatNum: 1,
          ProvNum: 1,
          ProcStatus: 2,
          ProcDate: "2026-12-28",
          ProcFee: 200,
        },
        {
          ProcNum: 4,
          PatNum: 2,
          AptNum: 9,
          ProvNum: 1,
          ProcStatus: 1,
          ProcDate: "2026-12-29",
          ProcFee: 300,
        },
      ],
      appointment: [
        {
          AptNum: 9,
          PatNum: 2,
          AptStatus: 1,
          AptDateTime: "2026-12-29 10:00:00",
        },
      ],
    });
    // Office B: figures on the reporting date and the following day.
    await tB.seed({
      procedurelog: [
        {
          ProcNum: 1,
          PatNum: 1,
          ProvNum: 1,
          ProcStatus: 2,
          ProcDate: "2026-12-23",
          ProcFee: 400,
        },
        {
          ProcNum: 2,
          PatNum: 2,
          ProvNum: 1,
          ProcStatus: 2,
          ProcDate: "2026-12-24",
          ProcFee: 700,
        },
      ],
      appointment: [
        {
          AptNum: 1,
          PatNum: 1,
          AptStatus: 2,
          AptDateTime: "2026-12-23 09:00:00",
        },
        {
          AptNum: 2,
          PatNum: 2,
          AptStatus: 2,
          AptDateTime: "2026-12-24 09:00:00",
        },
      ],
    });
    fetch = multiTenant({
      [authOf("1")]: tA,
      [authOf("2")]: tB,
      [authOf("3")]: tE,
      [authOf("4")]: tX,
    });
    await writeSetting(
      tdb.db,
      "snapshot.settings",
      { workingDays: {}, closedDates: [], priorYear: {} },
      "test",
    );
  }, 120000);
  afterAll(async () => {
    await cap?.close();
    await tdb?.drop();
    await Promise.all([tA, tB, tE, tX].map((t) => t?.drop()));
  });

  it("projected production uses completed production across the whole month", async () => {
    clock.t = et("2026-12-23 14:00");
    const deps = depsFor([A]);
    const client = clientFor(deps, A);
    await refreshLedger(tdb.db, client, A.slug, "2026-12-23", clock.t, rs, {
      months: ["2026-12"],
    });
    await refreshScheduled(tdb.db, client, A.slug, "2026-12", rs);
    await refreshNewPatients(
      tdb.db,
      client,
      A.slug,
      ["2026-12"],
      "2026-12-23",
      rs,
    );
    const sheet = await getSheet({
      db: tdb.db,
      date: "2026-12-23",
      today: "2026-12-23",
      tz: TZ,
      offices: [A],
      rs,
      live: true,
    });
    const a = sheet.offices.find((o) => o.code === "MSC");
    // MTD stops at the reporting date; projected adds the later-dated completed $200 and scheduled $300.
    expect(a?.mtdProduction).toBe(1500);
    expect(a?.projected).toBe(2000);
  });

  it("a cutoff captured the next day keeps the newer ledger and new-patient data", async () => {
    clock.t = et("2026-12-24 10:00");
    const deps = depsFor([B]);
    const client = clientFor(deps, B);
    // Regular refreshes already ran on Dec 24.
    await refreshLedger(tdb.db, client, B.slug, "2026-12-24", clock.t, rs, {
      months: ["2026-12"],
    });
    await refreshNewPatients(
      tdb.db,
      client,
      B.slug,
      ["2026-12"],
      "2026-12-24",
      rs,
    );
    expect(await readNewPatientDays(tdb.db, B.slug, "2026-12")).toEqual({
      "2026-12-23": 1,
      "2026-12-24": 1,
    });
    // Dec 23's cutoff was missed and runs on Dec 24.
    await registerCutoff(
      tdb.db,
      "2026-12-23",
      et("2026-12-23 18:00"),
      deps.s4.prepHours,
    );
    clock.t = et("2026-12-24 10:05");
    expect(await advanceCutoffs(deps)).toContain("capture:2026-12-23");
    const res = await drainOps(deps);
    expect(res.find((r) => r.kind === "capture")?.outcome).toMatchObject({
      done: true,
      inserted: true,
    });
    const days = await tdb.raw(
      `SELECT day, production FROM od_ledger_daily WHERE office = $1 ORDER BY day`,
      [B.slug],
    );
    expect(days.map((d) => [String(d.day), Number(d.production)])).toEqual([
      ["2026-12-23", 400],
      ["2026-12-24", 700],
    ]);
    expect(await readNewPatientDays(tdb.db, B.slug, "2026-12")).toEqual({
      "2026-12-23": 1,
      "2026-12-24": 1,
    });
    const np = await readCache(tdb.db, "np", B.slug, "2026-12");
    expect((np?.data as { through?: string }).through).toBe("2026-12-24");
    // The saved sheet still reports only through Dec 23.
    const saved = await getSheet({
      db: tdb.db,
      date: "2026-12-23",
      today: "2026-12-24",
      tz: TZ,
      offices: [B],
      rs,
      live: false,
    });
    expect(saved.mode).toBe("saved");
    const b = saved.offices.find((o) => o.code === "BAD" || o.slug === B.slug);
    expect(b?.mtdProduction).toBe(400);
    expect(b?.mtdNewPatients).toBe(1);
  });

  it("morning send continues when one office is empty and another is unreachable", async () => {
    clock.t = et("2026-12-23 07:00");
    const deps = depsFor([E, X], { DATA_ALERT_EMAILS: "alerts@example.test" });
    const mk = (name: string, offices: string[]) =>
      createPlaybook(
        tdb.db,
        validatePlaybook(
          {
            name,
            metric: "morning-schedule",
            cadence: "daily",
            sendTime: "07:00",
            offices,
            recipients: ["frontdesk@example.test"],
          },
          { creator: "owner@example.test", officeSlugs: [E.slug, X.slug] },
        ),
        "owner@example.test",
        clock.t,
        TZ,
      );
    const mixed = await mk("Mixed", [E.slug, X.slug]);
    const before = cap.messages.length;
    const r = await runPlaybook(deps, {
      id: mixed.id,
      periodKey: "2026-12-23",
      manual: false,
    });
    expect(r.status).toBe("sent");
    const sent = cap.messages.slice(before);
    const report = sent.find((m) => m.to.includes("frontdesk@example.test"));
    const pdf = mimeParts(report?.data ?? "").find(
      (p) => p.type === "application/pdf",
    );
    expect(pdf?.raw.toString("latin1")).toMatch(/Schedule unavailable/);
    // [INCOMPLETE] leads the subject; the body explains in plain language, details go only to alerts.
    expect(subjectOf(report?.data ?? "")).toMatch(
      /^\[INCOMPLETE\] Morning schedule — /,
    );
    const body = mimeParts(report?.data ?? "")[0].body;
    expect(body).toMatch(/could not read the appointment book for DD /);
    expect(body).not.toMatch(/503|gateway|HTTP|ShortQuery/);
    const alert = sent.find((m) => m.to.includes("alerts@example.test"));
    expect(mimeParts(alert?.data ?? "")[0].body).toMatch(
      /decatur: 2 attempt\(s\)/,
    );
    // Every selected office read successfully and empty: still skipped.
    const empty = await mk("Empty", [E.slug]);
    expect(
      await runPlaybook(deps, {
        id: empty.id,
        periodKey: "2026-12-23",
        manual: false,
      }),
    ).toMatchObject({ status: "skipped" });
  });

  it("payroll refreshes its requested months even when their interval has not expired", async () => {
    clock.t = et("2026-12-01 04:35");
    const deps = depsFor([A]);
    // Every retained month was fetched moments ago, so none is due on its own.
    for (const m of retainedMonths("2026-12-01", rs.ledgerRetainYears))
      await storeLedgerMonth(
        tdb.db,
        A.slug,
        m,
        { days: [], checks: [] },
        et("2026-12-01 04:30"),
      );
    const fetchedAt = async (m: string) =>
      (await ledgerMonths(tdb.db, A.slug)).find((x) => x.month === m)
        ?.fetched_at;
    const before = await fetchedAt("2026-11");
    await tdb.raw(`DELETE FROM jobs`);
    expect(await advanceFreezes(deps)).toContain("prepare:month:2026-11");
    const job = (
      await tdb.raw(
        `SELECT payload FROM jobs WHERE kind = 'ledger' AND office = $1`,
        [A.slug],
      )
    )[0];
    expect((job.payload as { months?: string[] }).months).toEqual(["2026-11"]);
    await drainTasks(deps);
    const after = await fetchedAt("2026-11");
    expect(Date.parse(String(after))).toBeGreaterThan(
      Date.parse(String(before)),
    );
    // The refreshed month now holds Open Dental's figures.
    const r = await refreshLedger(
      tdb.db,
      clientFor(deps, A),
      A.slug,
      "2026-12-01",
      clock.t,
      rs,
      { months: ["2026-11"] },
    );
    expect(r.refreshed).toEqual(["2026-11"]);
  });
});
