// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseSyncSettings } from "@/lib/syncSettings";
import { dueInfo } from "@/server/sync/runner";
import { createSyncStore } from "@/server/sync/store";
import { createTestDb, hasDb } from "./testDb";

const { settings } = parseSyncSettings({});
const due = (
  now: string,
  s: { success?: string; full?: string; error?: string },
) => {
  const r = dueInfo(
    {
      office: "a",
      last_success_at: s.success ?? null,
      last_full_at: s.full ?? null,
      last_attempt_at: null,
      last_error_at: s.error ?? null,
      last_error: null,
      verified_at: null,
    },
    settings,
    new Date(now),
    "America/New_York",
  );
  return { ...r, nextDue: r.nextDue.toISOString() };
};

// 2026-12-28 is a Monday; 02:00 in New York is 07:00 UTC in winter.
describe("daily schedule", () => {
  const full = "2026-12-28T18:00:00Z";

  it("pulls everything until the first success, waiting an hour after a failure", () => {
    expect(due("2026-12-28T12:00:00Z", {})).toMatchObject({
      due: true,
      mode: "full",
    });
    const error = "2026-12-28T12:00:00Z";
    expect(due("2026-12-28T12:59:00Z", { error }).due).toBe(false);
    expect(due("2026-12-28T13:00:00Z", { error }).due).toBe(true);
  });

  it("then gets new data once a day at 02:00 practice time", () => {
    const s = { success: full, full };
    expect(due("2026-12-29T06:59:00Z", s)).toMatchObject({
      due: false,
      nextDue: "2026-12-29T07:00:00.000Z",
    });
    expect(due("2026-12-29T07:00:00Z", s)).toMatchObject({
      due: true,
      mode: "incremental",
    });
    expect(
      due("2026-12-29T20:00:00Z", { full, success: "2026-12-29T07:20:00Z" })
        .nextDue,
    ).toBe("2026-12-30T07:00:00.000Z");
    // Follows summer time.
    const summer = "2026-07-06T18:00:00Z";
    expect(
      due("2026-07-06T19:00:00Z", { success: summer, full: summer }).nextDue,
    ).toBe("2026-07-07T06:00:00.000Z");
  });

  it("pulls everything again on Saturday, never on a working day", () => {
    const friday = { full, success: "2027-01-01T07:20:00Z" };
    expect(due("2027-01-01T22:00:00Z", friday).mode).toBe("incremental");
    expect(due("2027-01-02T07:00:00Z", friday)).toMatchObject({
      due: true,
      mode: "full",
    });
    expect(due("2027-01-03T20:00:00Z", friday).mode).toBe("full");
    expect(due("2027-01-04T12:00:00Z", friday)).toMatchObject({
      due: true,
      mode: "incremental",
    });
    const recent = "2027-01-01T18:00:00Z";
    expect(
      due("2027-01-02T07:00:00Z", { full: recent, success: recent }),
    ).toMatchObject({ due: true, mode: "incremental" });
  });

  it("rejects an invalid time", () => {
    const r = parseSyncSettings({ SYNC_DAILY_TIME: "2am" });
    expect(r.settings.dailyTime).toBe("02:00");
    expect(r.errors).toHaveLength(1);
  });
});

describe.skipIf(!hasDb)(
  "snapshot copy (isolated schema)",
  { timeout: 120_000 },
  () => {
    let t: Awaited<ReturnType<typeof createTestDb>>;
    beforeAll(async () => {
      t = await createTestDb();
    }, 120_000);
    afterAll(async () => {
      await t?.drop();
    });

    it("copies every record once, whatever the batch size", async () => {
      const store = createSyncStore(t.db);
      const parent = await store.begin("a", "full", null);
      await t.raw(
        `INSERT INTO od_records (generation_id, office, resource, record_key, data)
         SELECT $1, 'a', r, k::text, jsonb_build_object('n', k)
         FROM unnest(ARRAY['claims', 'fees', 'patients']) r, generate_series(1, 25) k`,
        [parent.id],
      );
      const rows = (gen: number) =>
        t.raw(
          `SELECT resource, record_key, data FROM od_records WHERE generation_id = $1 ORDER BY resource, record_key`,
          [gen],
        );
      for (const batch of [7, 25, 1000]) {
        const { id } = await store.begin("a", "incremental", parent.id);
        await store.copyFrom(id, parent.id, "a", batch);
        expect(await rows(id)).toEqual(await rows(parent.id));
      }
    });
  },
);
