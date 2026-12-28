// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseSyncSettings } from "@/lib/syncSettings";
import { OdClient } from "@/server/od/client";
import {
  type EngineCtx,
  runFullSync,
  runIncrementalSync,
} from "@/server/sync/engine";
import { createSyncStore, type SyncStore } from "@/server/sync/store";
import {
  type Dataset,
  type FakeOptions,
  fakeOd,
  type FakeReq,
  syntheticPractice,
} from "./fakeOd";
import { createTestDb, hasDb } from "./testDb";

const BASE = "https://od.test/api/v1";
const settings = {
  ...parseSyncSettings({
    SYNC_RETRY_DELAY_SECONDS: "0",
    SYNC_SAMPLE_PATIENTS: "0",
  }).settings,
  odIntervalSec: 0,
};
const NOW = new Date("2026-12-16T17:00:00Z");
const bad = (text: string) => new Response(text, { status: 400 });
const onClaims =
  (f: (q: FakeReq) => Response | undefined): FakeOptions["fail"] =>
  (q) =>
    q.path === "/claims" ? f(q) : undefined;

describe.skipIf(!hasDb)(
  "rejected filters and the wider payment roster (isolated schema)",
  { timeout: 240_000 },
  () => {
    let t: Awaited<ReturnType<typeof createTestDb>>;
    let store: SyncStore;
    beforeAll(async () => {
      t = await createTestDb();
      store = createSyncStore(t.db);
    }, 120_000);
    afterAll(async () => {
      await t?.drop();
    });

    const ctxFor = (
      office: string,
      data: Dataset,
      extra: Partial<FakeOptions> = {},
      s: Partial<typeof settings> = {},
    ) => {
      const f = fakeOd({
        tenants: { [`ODFHIR dev-${office}/cust-${office}`]: data },
        ...extra,
      });
      const ctx: EngineCtx = {
        office,
        client: new OdClient({
          office,
          developerKey: `dev-${office}`,
          customerKey: `cust-${office}`,
          baseUrl: BASE,
          fetch: f.fetch,
          retryBaseMs: 1,
          retries: 0,
        }),
        store,
        settings: { ...settings, ...s },
        tz: "America/New_York",
        now: () => NOW,
        sleep: async () => {},
      };
      return { ctx, f };
    };
    const claimsSent = (f: ReturnType<typeof fakeOd>) =>
      f.log
        .filter((l) => l.path === "/claims")
        .map((l) =>
          l.params.has("SecDateTEdit")
            ? "filter"
            : l.params.has("PatNum")
              ? "patient"
              : "unfiltered",
        );
    const live = async (office: string) => (await store.live(office))?.id;
    const keys = async (gen: number | null, resource: string) =>
      (
        await t.raw(
          `SELECT record_key FROM od_records WHERE generation_id = $1 AND resource = $2 ORDER BY 1`,
          [gen, resource],
        )
      ).map((r) => r.record_key);
    /** One claim edited in the window, one long before it. */
    const withOldClaim = () => {
      const d = syntheticPractice();
      d.claims.push({
        ClaimNum: 301,
        PatNum: 3,
        DateService: "2025-01-02",
        SecDateTEdit: "2025-01-02 10:00:00",
      });
      return d;
    };

    it("a rejected claims filter is not sent again; unfiltered paging gives the same coverage", async () => {
      const data = withOldClaim();
      const first = await runFullSync(ctxFor("rej", data).ctx);
      expect(first.status).toBe("published");
      const expected = await keys(first.generationId, "claims");
      expect(expected).toEqual(["300"]);

      const inc = ctxFor("rej", data, { unsupportedFilters: ["SecDateTEdit"] });
      expect(await runIncrementalSync(inc.ctx)).toMatchObject({
        status: "failed",
        needsFull: true,
      });
      const full = ctxFor("rej", data, {
        unsupportedFilters: ["SecDateTEdit"],
      });
      const res = await runFullSync(full.ctx);
      expect(res.status).toBe("published");
      expect(claimsSent(full.f)).toEqual(["unfiltered"]);
      expect(await keys(res.generationId, "claims")).toEqual(expected);
      expect(res.findings).toContainEqual(
        expect.objectContaining({ code: "filter_recovered", severity: "info" }),
      );
      const pulls = await t.raw(
        `SELECT status FROM od_pulls WHERE generation_id = $1 AND resource = 'claims'`,
        [res.generationId],
      );
      expect(pulls).toEqual([{ status: "ok" }]);

      // Later updates keep working without the filter or another rebuild.
      const next = ctxFor("rej", data, {
        unsupportedFilters: ["SecDateTEdit"],
      });
      expect((await runIncrementalSync(next.ctx)).status).toBe("published");
      expect(claimsSent(next.f)).toEqual(["unfiltered"]);

      // After the retry period the filter is tried again.
      await t.raw(
        `UPDATE od_filter_rejections SET rejected_at = now() - interval '25 hours' WHERE office = 'rej'`,
      );
      const upgraded = ctxFor("rej", data);
      expect((await runFullSync(upgraded.ctx)).status).toBe("published");
      expect(claimsSent(upgraded.f)).toEqual(["filter"]);
    });

    it("versions that need PatNum are read patient by patient", async () => {
      const { ctx, f } = ctxFor("old", withOldClaim(), {
        fail: onClaims((q) =>
          q.params.has("PatNum") ? undefined : bad("PatNum is required."),
        ),
      });
      const res = await runFullSync(ctx);
      expect(res.status).toBe("published");
      const sent = claimsSent(f);
      expect(sent[0]).toBe("filter");
      expect(sent.slice(1)).toEqual(Array(12).fill("patient"));
      expect(await keys(res.generationId, "claims")).toEqual(["300"]);
    });

    it("an unexplained 400 counts as a rejected filter only when the same request works without it", async () => {
      const works = ctxFor("vague", syntheticPractice(), {
        fail: onClaims((q) =>
          q.params.has("SecDateTEdit") ? bad("Bad Request") : undefined,
        ),
      });
      expect((await runFullSync(works.ctx)).status).toBe("published");
      const broken = ctxFor("vague2", syntheticPractice(), {
        fail: onClaims(() => bad("Bad Request")),
      });
      const res = await runFullSync(broken.ctx);
      expect(res.status).toBe("failed");
      expect(
        await t.raw(
          `SELECT 1 FROM od_filter_rejections WHERE office = 'vague2'`,
        ),
      ).toEqual([]);
    });

    it.each([
      ["conn", "The eConnector is not running."],
      ["fmt", "SecDateTEdit format must be yyyy-MM-dd HH:mm:ss."],
      ["ver", "The office version is too low."],
    ])("a %s 400 stays an ordinary failure", async (name, text) => {
      const { ctx, f } = ctxFor(name, syntheticPractice(), {
        fail: onClaims(() => bad(text)),
      });
      const res = await runFullSync(ctx);
      expect(res).toMatchObject({ status: "failed" });
      expect(res.error).toContain(text);
      expect(claimsSent(f)).toEqual(["filter"]);
    });

    it("recovery that cannot be complete keeps the previous snapshot and says why", async () => {
      const data = syntheticPractice();
      const good = await runFullSync(ctxFor("keep", data).ctx);
      const many = syntheticPractice();
      many.claims = Array.from({ length: 150 }, (_, i) => ({
        ClaimNum: 1000 + i,
        PatNum: 2,
        DateService: "2026-12-12",
        SecDateTEdit: "2026-12-12 10:00:00",
      }));
      const capped = await runFullSync(
        ctxFor(
          "keep",
          many,
          { unsupportedFilters: ["SecDateTEdit"] },
          { recoveryCap: 100 },
        ).ctx,
      );
      expect(capped.status).toBe("rejected");
      expect(capped.error).toMatch(/cap of 100 rows .*SYNC_RECOVERY_CAP/);
      expect(await live("keep")).toBe(good.generationId);

      await t.raw(`DELETE FROM od_filter_rejections`);
      const onePatientFails = await runFullSync(
        ctxFor("keep", data, {
          fail: onClaims((q) =>
            !q.params.has("PatNum")
              ? bad("PatNum is required.")
              : q.params.get("PatNum") === "5"
                ? new Response("x", { status: 500 })
                : undefined,
          ),
        }).ctx,
      );
      expect(onePatientFails.status).toBe("failed");
      expect(onePatientFails.error).toMatch(/could not be read completely/);
      expect(await live("keep")).toBe(good.generationId);
    });

    it("a payment 100 days ago puts its patient in the history roster without joining displayed payments", async () => {
      const data = syntheticPractice();
      const old = "2026-09-07"; // 100 days before the pull
      data.payments.push({
        PayNum: 900,
        PatNum: 9,
        PayDate: old,
        PayAmt: 75,
        DateEntry: old,
      });
      data.paysplits.push({
        SplitNum: 901,
        PayNum: 900,
        PatNum: 9,
        DatePay: old,
        SplitAmt: 75,
      });
      data.procedurelogs.push({
        ProcNum: 902,
        PatNum: 9,
        ProcDate: "2026-09-01",
        ProcFee: 75,
        DateTStamp: "2026-09-01 10:00:00",
      });
      const { ctx, f } = ctxFor("roster", data);
      const res = await runFullSync(ctx);
      expect(res.status).toBe("published");
      for (const path of ["/procedurelogs", "/claimprocs"])
        expect(
          f.log.filter(
            (l) => l.path === path && l.params.get("PatNum") === "9",
          ),
        ).toHaveLength(1);
      expect(await keys(res.generationId, "procedurelogs")).toContain("902");
      expect(await keys(res.generationId, "payments")).toEqual(["500"]);
      expect(await keys(res.generationId, "paysplits")).toEqual(["600"]);
      expect(f.log.filter((l) => l.path === "/paysplits")).toHaveLength(1);

      // No second sweep when the display window already reaches as far.
      const same = ctxFor("roster2", data, {}, { paymentWindowDays: 180 });
      await runFullSync(same.ctx);
      expect(same.f.log.filter((l) => l.path === "/payments")).toHaveLength(1);
    });

    it("a failed or capped roster sweep is its own gap and is carried forward", async () => {
      const data = syntheticPractice();
      const { ctx } = ctxFor("gap", data, {
        fail: (q) =>
          q.path === "/payments" &&
          String(q.params.get("DateEntry")) < "2026-10-01"
            ? new Response("x", { status: 500 })
            : undefined,
      });
      const res = await runFullSync(ctx);
      expect(res.status).toBe("published");
      const gap = expect.objectContaining({
        code: "payment_roster_failed",
        severity: "gap",
      });
      expect(res.findings).toContainEqual(gap);
      const row = async (id: number | null) =>
        (
          await t.raw(
            `SELECT complete, failures FROM od_generations WHERE id = $1`,
            [id],
          )
        )[0];
      // Displayed payments themselves are fine.
      expect(await row(res.generationId)).toEqual({
        complete: false,
        failures: [],
      });
      const inc = await runIncrementalSync(ctxFor("gap", data).ctx);
      expect(inc.findings).toContainEqual(gap);
      expect((await row(inc.generationId)).complete).toBe(false);

      data.payments = Array.from({ length: 200 }, (_, i) => ({
        PayNum: 5000 + i,
        PatNum: 1,
        PayDate: "2026-09-07",
        PayAmt: 1,
        DateEntry: "2026-09-07",
      }));
      const capped = await runFullSync(
        ctxFor("gap", data, {}, { rosterCap: 100 }).ctx,
      );
      expect(capped.findings).toContainEqual(
        expect.objectContaining({ code: "payment_roster_truncated" }),
      );
    });
  },
);
