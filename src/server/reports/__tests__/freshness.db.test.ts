// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PREPARING, snapshotCsv } from "@/lib/stage4/snapshot";
import { validatePlaybook } from "@/lib/stage4/playbooks";
import type { FetchLike } from "@/server/od/client";
import { storeLedgerMonth } from "@/server/reports/ledger";
import { independentReport, officeReport } from "@/server/reports/serve";
import { drainTasks, scheduleReportTasks } from "@/server/reports/worker";
import {
  et,
  makeDeps,
  office,
  rs,
  TZ,
} from "@/server/stage4/__tests__/helpers";
import type { MailMessage } from "@/server/stage4/mail";
import { drainOps } from "@/server/stage4/ops";
import {
  createPlaybook,
  getPlaybook,
  queueRunNow,
} from "@/server/stage4/playbooks";
import {
  computeSheet,
  getSheet,
  insertFrozen,
  SNAPSHOT_KIND,
} from "@/server/stage4/snapshot";
import { renderSnapshotPdf } from "@/server/stage4/snapshotPdf";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";

const TODAY = "2026-12-23";
const SLUG = "midtown-smile-center";
const OFFICE = office(SLUG, "MSC", "Midtown Smile Center", "M");
/** Every Open Dental query succeeds and finds nothing. */
const quiet: FetchLike = async () => Response.json([]);

describe.skipIf(!hasDb)(
  "independent reports and freshness (isolated schema)",
  { timeout: 240_000 },
  () => {
    let t: Awaited<ReturnType<typeof createTestDb>>;
    beforeAll(async () => {
      t = await createTestDb();
    }, 120_000);
    afterAll(async () => {
      await t?.drop();
    });

    /** Activity on Dec 1 and 22, none on Dec 23, every source read at `at`. */
    const seed = async (at: Date, through = TODAY) => {
      await storeLedgerMonth(t.db, SLUG, "2026-12", {
        days: ["2026-12-01", "2026-12-22"].map((day) => ({
          day,
          prov: 1,
          production: 1000,
          adjustments: 0,
          writeoff: 0,
          ptIncome: 400,
          unearned: 0,
          insIncome: 0,
        })),
        checks: [],
      });
      await t.raw(`UPDATE od_ledger_months SET fetched_at = $1`, [at]);
      await t.raw(`DELETE FROM od_month_cache`);
      await t.raw(`DELETE FROM od_np_days`);
      for (const [kind, month, data] of [
        ["np", "2026-12", { total: 2, through }],
        ["sched", "2026-12", { net: 500 }],
        ["prior", "2025-12", { days: {}, total: 0 }],
      ])
        await t.raw(
          `INSERT INTO od_month_cache (office, kind, month, status, fetched_at, attempted_at, data) VALUES ($1,$2,$3,'ok',$4,$4,$5)`,
          [SLUG, kind, month, at, JSON.stringify(data)],
        );
      await t.raw(
        `INSERT INTO od_np_days (office, month, day, count) VALUES ($1, '2026-12', '2026-12-22', 2)`,
        [SLUG],
      );
    };
    const sheetAt = async (now: Date) => {
      const sheet = await computeSheet({
        db: t.db,
        date: TODAY,
        today: TODAY,
        tz: TZ,
        offices: [OFFICE],
        rs,
        now,
      });
      const row = sheet.offices.find((o) => o.slug === SLUG);
      if (!row) throw new Error("no row");
      return { sheet, row };
    };

    it("financial tasks run without a raw snapshot; raw-dependent views still wait", async () => {
      const o = office("fresh-office", "F", "Fresh", "F");
      const clock = { t: et("2026-12-23 12:00") };
      const deps = {
        ...makeDeps({ db: t.db, fetch: quiet, offices: [o], clock }),
        report: { ...rs, ledgerRetainYears: 0 },
      };
      const queued = await scheduleReportTasks(deps, { arCheck: true });
      expect(queued.sort()).toEqual(
        ["ar", "ledger", "np", "prior", "sched", "totals"].map(
          (k) => `${k}:${o.slug}`,
        ),
      );
      const results = await drainTasks(deps);
      expect(results).toHaveLength(6);
      expect(results.every((r) => r.ok)).toBe(true);
      const opts = {
        office: o.slug,
        range: { from: TODAY, to: TODAY },
        today: TODAY,
        settings: rs,
        tz: TZ,
      };
      const r = await independentReport(t.db, opts);
      // A current query that found nothing is a real zero.
      expect(r.providerReport?.totals.totProd).toBe(0);
      expect(r.providerReport?.practiceCollections).toBe(0);
      expect(r.arAging.totals?.balTotal).toBe(0);
      expect(
        await officeReport(t.db, {
          office: o.slug,
          req: { kind: "custom", range: opts.range },
          today: TODAY,
          extended: true,
          settings: rs,
          tz: TZ,
        }),
      ).toBeNull();
      // Nothing is due again straight away.
      expect(await scheduleReportTasks(deps, { arCheck: true })).toEqual([]);
      await t.raw(`DELETE FROM jobs`);
    });

    it("data read just before practice midnight gives unavailable daily figures, not zeros", async () => {
      await seed(et("2026-12-22 23:59"), "2026-12-22"); // already Dec 23 in UTC
      const { sheet, row } = await sheetAt(et("2026-12-23 00:05"));
      expect(row).toMatchObject({
        state: "partial",
        dayProduction: null,
        dayCollections: null,
        mtdProduction: 2000,
        mtdCollections: 800,
        mtdNewPatients: 2,
        projected: 2500,
      });
      expect(row.sourceTimes.financial).toBe(
        et("2026-12-22 23:59").toISOString(),
      );
      const why = row.reasons.join(" ");
      expect(why).toMatch(
        /Figures for 2026-12-23 are unavailable\. Stale data/,
      );
      expect(why).toMatch(/last read 2026-12-22 23:59 practice time/);
      expect(why).toMatch(/Month-to-date is partial/);
      expect(why).toMatch(/New patients are counted through 2026-12-22/);
      expect(why).toMatch(/Projected production is the last known figure/);
      expect(sheet.complete).toBe(false);
      expect(sheet.totals.dayProduction).toBeNull();
      const line = snapshotCsv(sheet, sheet.offices)
        .split("\r\n")
        .find((l) => l.startsWith("MSC"));
      expect(line).toMatch(
        /partial,2000\.00,800\.00,40\.00,2,unavailable,unavailable/,
      );
      expect(line).toMatch(/Stale data/);
      expect(renderSnapshotPdf(sheet).text).toMatch(/DATA INCOMPLETE — MSC/);
    });

    it("a current query that found no activity today is a genuine, healthy zero", async () => {
      await seed(et("2026-12-23 00:00"));
      const { row } = await sheetAt(et("2026-12-23 00:05"));
      expect(row).toMatchObject({
        state: "ok",
        reasons: [],
        dayProduction: 0,
        dayCollections: 0,
        mtdProduction: 2000,
        projected: 2500,
      });
      const { row: evening } = await sheetAt(et("2026-12-23 17:00"));
      expect(evening).toMatchObject({ state: "partial", dayProduction: 0 });
      expect(evening.reasons.join(" ")).toMatch(/last read 2026-12-23 00:00/);
    });

    it("projected production never mixes scheduled and completed work from different days", async () => {
      await seed(et("2026-12-23 09:00"));
      await t.raw(
        `UPDATE od_month_cache SET fetched_at = $1 WHERE kind = 'sched'`,
        [et("2026-12-22 20:00")],
      );
      const { row } = await sheetAt(et("2026-12-23 09:05"));
      expect(row).toMatchObject({ projected: null, dayProduction: 0 });
      expect(row.reasons.join(" ")).toMatch(
        /Projected production is unavailable/,
      );
    });

    it("the provider report has no zeros for days after its source", async () => {
      await seed(et("2026-12-22 20:00"));
      const r = await independentReport(t.db, {
        office: SLUG,
        range: { from: TODAY, to: TODAY },
        today: TODAY,
        settings: rs,
        tz: TZ,
      });
      expect(r.providerReport?.totals.totProd).toBeNull();
      expect(r.providerReport?.practiceCollections).toBeNull();
      expect(r.providerReport?.warnings[0]).toMatch(/Stale data/);
    });

    it("the email says incomplete and unavailable; a saved cutoff sheet stays as it was", async () => {
      await seed(et("2026-12-22 23:59"), "2026-12-22");
      const sent: MailMessage[] = [];
      const clock = { t: et("2026-12-23 00:10") };
      const deps = makeDeps({
        db: t.db,
        fetch: quiet,
        offices: [OFFICE],
        clock,
        mailer: {
          configured: true,
          send: async (m: MailMessage) => {
            sent.push(m);
          },
        } as never,
      });
      const pb = await createPlaybook(
        t.db,
        validatePlaybook(
          {
            name: "Snap",
            metric: "daily-snapshot",
            cadence: "daily",
            sendTime: "18:00",
            recipients: [],
          },
          { creator: "owner@example.test", officeSlugs: [] },
        ),
        "owner@example.test",
        clock.t,
        TZ,
      );
      await queueRunNow(
        deps,
        (await getPlaybook(t.db, pb.id)) as NonNullable<
          Awaited<ReturnType<typeof getPlaybook>>
        >,
      );
      await drainOps(deps);
      const mail = sent.find((m) => /Daily SnapShot —/.test(m.subject));
      expect(mail?.subject).toMatch(/^\[DATA INCOMPLETE\]/);
      expect(mail?.text).toMatch(
        /Group net production 2026-12-23: unavailable/,
      );
      expect(mail?.text).toMatch(/Stale data/);

      const { sheet } = await sheetAt(clock.t);
      const content = JSON.stringify({ ...sheet, notices: ["as captured"] });
      const { id } = await insertFrozen(t.db, {
        kind: SNAPSHOT_KIND,
        format: "json",
        periodKey: TODAY,
        periodFrom: null,
        periodTo: TODAY,
        content,
        capturedAt: clock.t,
        complete: false,
      });
      await seed(et("2026-12-23 09:00"));
      const saved = await getSheet({
        db: t.db,
        date: TODAY,
        today: TODAY,
        tz: TZ,
        offices: [OFFICE],
        rs,
        now: et("2026-12-23 09:05"),
        live: false,
      });
      expect(saved.mode).toBe("saved");
      expect(
        saved.offices.find((o) => o.slug === SLUG)?.dayProduction,
      ).toBeNull();
      expect(
        await t.raw(`SELECT content FROM report_artifacts WHERE id = $1`, [id]),
      ).toEqual([{ content }]);
    });

    it("a page request reports figures as being prepared instead of waiting for a raw-data build", async () => {
      const o = office("raw-office", "R", "Raw", "R");
      await t.raw(
        `WITH g AS (INSERT INTO od_generations (office, kind, status, published_at) VALUES ($1, 'full', 'published', now()) RETURNING id)
         INSERT INTO od_live (office, generation_id) SELECT $1, id FROM g`,
        [o.slug],
      );
      const page = async () => {
        const sheet = await getSheet({
          db: t.db,
          date: TODAY,
          today: TODAY,
          tz: TZ,
          offices: [o],
          rs,
          now: et("2026-12-23 09:05"),
          live: true,
          page: true,
        });
        return sheet.offices.find((x) => x.slug === o.slug);
      };
      const isPreparing = (r: Awaited<ReturnType<typeof page>>) =>
        !!r?.reasons.some((x) => x.startsWith(PREPARING));
      const first = await page();
      expect(isPreparing(first)).toBe(true);
      expect(first).toMatchObject({
        state: "unavailable",
        mtdProduction: null,
      });
      await expect
        .poll(async () => isPreparing(await page()), {
          timeout: 60_000,
          interval: 500,
        })
        .toBe(false);
      expect((await page())?.financialSource).toBe("raw");
    });

    it("a slow task does not hold up refreshes queued after it", async () => {
      await t.raw(`DELETE FROM jobs`);
      const o = office("slow-office", "S", "Slow", "S");
      let release = () => {};
      const held = new Promise<void>((r) => {
        release = r;
      });
      let agingStarted = false;
      const fetch: FetchLike = async (url) => {
        if (String(url).includes("/reports/Aging")) {
          agingStarted = true;
          await held;
        }
        return Response.json([]);
      };
      const base = makeDeps({
        db: t.db,
        fetch,
        offices: [o],
        clock: { t: et("2026-12-23 12:00") },
      });
      const deps = {
        ...base,
        report: { ...rs, ledgerRetainYears: 0 },
        sync: { ...base.sync, officeConcurrency: 1 },
      };
      const places = { any: 0, quick: 0 };
      await deps.tasks.enqueue("ar", o.slug, { force: true });
      const slow = drainTasks(deps, 50, places);
      try {
        await expect.poll(() => agingStarted, { timeout: 30_000 }).toBe(true);
        await expect.poll(() => places.quick, { timeout: 30_000 }).toBe(0);
        await deps.tasks.enqueue("ledger", o.slug);
        await deps.tasks.enqueue("prior", o.slug);
        const next = await drainTasks(deps, 50, places);
        // The one ordinary place is taken; only the quick refresh runs.
        expect(next).toEqual([{ kind: "ledger", office: o.slug, ok: true }]);
      } finally {
        release();
      }
      const rest = await slow;
      expect(rest.map((r) => r.kind)).toEqual(["ar", "prior"]);
      expect(places).toEqual({ any: 0, quick: 0 });
      await t.raw(`DELETE FROM jobs`);
    });
  },
);
