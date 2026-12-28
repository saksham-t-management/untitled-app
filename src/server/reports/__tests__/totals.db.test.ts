// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FetchLike, OdClient } from "@/server/od/client";
import { validateShortQuery } from "@/server/od/readonly";
import { overviewOffice, sumOverview } from "@/server/reports/serve";
import {
  readTotals,
  refreshTotals,
  TOTALS_SQL,
  withTotals,
} from "@/server/reports/totals";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";
import { createQueue } from "@/server/sync/queue";

const all = { from: null, to: null };
const dec = { from: "2026-12-01", to: "2026-12-31" };

const client = (tables: Record<string, unknown[]> | null) => {
  const fetch: FetchLike = async (_url, init) => {
    if (!tables) return new Response("down", { status: 500 });
    const { SqlCommand } = JSON.parse(String(init.body));
    return Response.json(tables[/FROM (\w+)/.exec(SqlCommand)?.[1] ?? ""]);
  };
  return new OdClient({
    office: "x",
    developerKey: "d",
    customerKey: "c",
    baseUrl: "https://od.test/api/v1",
    fetch,
    retries: 0,
  });
};

it("queries pass the read-only guard", () => {
  for (const q of Object.values(TOTALS_SQL))
    expect(validateShortQuery(q)).toEqual({ ok: true });
});

describe.skipIf(!hasDb)("overview totals", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    t = await createTestDb();
  }, 120_000);
  afterAll(() => t?.drop());

  it("reports an office without a snapshot, by range, and survives a failed refresh", async () => {
    const good = client({
      patient: [{ n: 7 }],
      procedurelog: [
        { d: "0001-01-01T00:00:00", c: 5, p: 0 },
        { d: "2020-01-02T00:00:00", c: 100, p: 50 },
        { d: "2026-12-03T00:00:00", c: 10.5, p: 20 },
      ],
      appointment: [{ d: "2026-12-03", n: 4 }],
      claim: [{ d: "2020-01-02", n: 2, v: 30.25 }],
    });
    expect((await refreshTotals(t.db, good, "a")).ok).toBe(true);
    expect((await refreshTotals(t.db, client(null), "a")).ok).toBe(false);
    expect((await readTotals(t.db, all)).get("a")).toMatchObject({
      patients: 7,
      booked: 4,
      completed: 115.5,
      planned: 70,
      claims: 2,
      outstanding: 30.25,
    });
    expect((await readTotals(t.db, dec)).get("a")).toMatchObject({
      booked: 4,
      completed: 10.5,
      planned: 20,
      claims: 0,
    });
    expect(
      (await readTotals(t.db, { from: null, to: "2026-12-31" })).get("a")
        ?.completed,
    ).toBe(110.5);
    const none = await overviewOffice(
      t.db,
      "a",
      { kind: "preset", preset: "all", range: all },
      "2026-12-23",
    );
    expect(none.reporting).toBe(false);
    const o = withTotals(
      none,
      (await readTotals(t.db, all)).get("a"),
      new Date(),
    );
    expect(o).toMatchObject({ reporting: true, source: "totals" });
    expect(sumOverview([o]).completedProduction).toBe(115.5);
  }, 60_000);

  it("a short update goes before full pulls of the same priority", async () => {
    await t
      .raw(
        `WITH g AS (INSERT INTO od_generations (office, kind) VALUES ('live', 'full') RETURNING id)
       INSERT INTO od_live (office, generation_id) SELECT 'live', id FROM g`,
      )
      .catch(() => undefined);
    const live = (await t.raw(`SELECT office FROM od_live`)).length;
    expect(live).toBe(1);
    const q = createQueue(t.db);
    await q.enqueue("first", "full", 10, 3, "refresh");
    await q.enqueue("live", "auto", 10, 3, "refresh");
    expect((await q.active()).find((j) => j.position === 1)?.office).toBe(
      "live",
    );
    expect((await q.claim("w", 60, 2))?.office).toBe("live");
  }, 60_000);
});
