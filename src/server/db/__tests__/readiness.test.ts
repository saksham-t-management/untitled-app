// @vitest-environment node
import { neon } from "@neondatabase/serverless";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-http";
import { afterEach, describe, expect, it } from "vitest";
import { parseSyncSettings } from "@/lib/syncSettings";
import { databaseProblem, logMessage, safeMessage } from "@/server/db/problem";
import { readinessProblem } from "@/server/db/readiness";
import { dbPaceStore } from "@/server/od/pacing";
import { loadGeneration, readRecords } from "@/server/reports/load";
import { publishGeneration } from "@/server/stage4/__tests__/helpers";
import { fakeOd, syntheticPractice } from "@/server/sync/__tests__/fakeOd";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";
import { createQueue } from "@/server/sync/queue";
import { drain } from "@/server/sync/runner";
import { createSyncStore, type Db } from "@/server/sync/store";

const deadDb = () =>
  drizzle(neon("postgresql://u:secret-pw@127.0.0.1:1/x")) as unknown as Db;
const caught = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return databaseProblem(e);
  }
  throw new Error("expected a failure");
};

describe("database causes", () => {
  it("finds the driver's cause and never repeats SQL, parameters, URLs or values", () => {
    const e = new DrizzleQueryError(
      "INSERT INTO od_request_pace VALUES ($1)",
      ["key-hash-value"],
      Object.assign(
        new Error(
          `relation "od_request_pace" does not exist at postgresql://u:pw@host/db for 'Jane Doe'`,
        ),
        { name: "NeonDbError", code: "42P01" },
      ),
    );
    const p = databaseProblem(e);
    expect(p).toMatchObject({ reason: "missing_table", sqlstate: "42P01" });
    expect(logMessage(e)).toContain('relation "od_request_pace"');
    for (const text of [logMessage(e), safeMessage(e)])
      expect(text).not.toMatch(/INSERT|key-hash-value|u:pw|Jane/);
    expect(safeMessage(e)).toMatch(
      /^Database problem: .* Reference DB-[0-9A-F]{6}\.$/,
    );
    expect(databaseProblem(new Error("HTTP 500 GET /patients"))).toBeNull();
    expect(
      databaseProblem(
        Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      ),
    ).toBeNull();
  });

  it("an unreachable database is a connection problem without its address", async () => {
    const p = await readinessProblem(deadDb());
    expect(p).toMatchObject({ reason: "connection", shared: true });
    expect(p?.logLine).not.toMatch(/secret-pw|postgres/);
  });
});

describe.skipIf(!hasDb)(
  "readiness and recovery (isolated schema)",
  { timeout: 240_000 },
  () => {
    let t: Awaited<ReturnType<typeof createTestDb>>;
    afterEach(async () => {
      await t?.drop();
    });

    it("an older installation pauses without losing work, then upgrades and publishes", async () => {
      t = await createTestDb({ through: 13 });
      await publishGeneration(t.db, "kept", {
        patients: [{ PatNum: 1 }, { PatNum: 2 }],
      });
      expect(await readinessProblem(t.db)).toMatchObject({
        sqlstate: "42P01",
        detail: 'relation "od_request_pace" does not exist',
      });
      expect(
        await caught(dbPaceStore(t.db).reserve("k", 5000, 900_000)),
      ).toMatchObject({ reason: "missing_table", sqlstate: "42P01" });

      const q = createQueue(t.db);
      const f = fakeOd({
        tenants: { "ODFHIR d/c": syntheticPractice() },
      });
      const logs: string[] = [];
      const deps = {
        store: createSyncStore(t.db),
        queue: q,
        offices: [
          {
            slug: "up",
            prefix: "UP",
            name: "Up",
            status: "configured" as const,
            credentials: { developerKey: "d", customerKey: "c" },
          },
        ],
        settings: {
          ...parseSyncSettings({
            SYNC_RETRY_DELAY_SECONDS: "0",
            SYNC_SAMPLE_PATIENTS: "0",
          }).settings,
          // Paced through the database, but fast enough for a test.
          odIntervalSec: 0.001,
        },
        tz: "America/New_York",
        fetch: f.fetch,
        sleep: async () => {},
        workerId: "w",
        log: (m: string) => logs.push(m),
      };
      await q.enqueue("up", "full", 0, 3, "t");
      expect(await drain(deps)).toEqual([{ office: "up", status: "deferred" }]);
      expect(f.log).toHaveLength(0); // nothing was sent unpaced
      expect(await t.raw(`SELECT status, attempts, error FROM jobs`)).toEqual([
        {
          status: "queued",
          attempts: 0,
          error: expect.stringMatching(/^Database problem: /),
        },
      ]);
      expect(
        await t.raw(`SELECT last_error FROM od_sync_state WHERE office = 'up'`),
      ).toEqual([{ last_error: null }]);
      expect(logs.join("\n")).toMatch(/sqlstate=42P01/);

      await t.upgrade();
      expect(await readinessProblem(t.db)).toBeNull();
      await t.raw(`UPDATE jobs SET run_after = now()`);
      expect(await drain(deps)).toEqual([
        { office: "up", status: "published" },
      ]);
      expect(f.log.some((l) => l.path === "/patients")).toBe(true);
      const kept = await loadGeneration(t.db, "kept");
      expect(kept && (await readRecords(t.db, kept, sql`true`))).toHaveLength(
        2,
      );
    });

    it("a fresh installation is ready; missing pieces and permissions are told apart", async () => {
      t = await createTestDb();
      expect(await readinessProblem(t.db)).toBeNull();
      const reserve = () => dbPaceStore(t.db).reserve("k", 5000, 900_000);
      // First insert, then the conflict update.
      expect(await reserve()).toBe(0);
      const second = Number(await reserve());
      expect(second).toBeGreaterThan(2000);
      expect(second).toBeLessThanOrEqual(5000);

      const reader = t.as("pg_read_all_data");
      expect(await readinessProblem(reader)).toMatchObject({
        reason: "permission",
        sqlstate: "42501",
      });
      expect(
        await caught(dbPaceStore(reader).reserve("k", 5000, 900_000)),
      ).toMatchObject({ reason: "permission", sqlstate: "42501" });

      await t.raw(
        `ALTER TABLE od_request_pace DROP CONSTRAINT od_request_pace_pkey`,
      );
      expect(await readinessProblem(t.db)).toMatchObject({ sqlstate: "42P10" });
      expect(await caught(reserve())).toMatchObject({
        reason: "missing_constraint",
        sqlstate: "42P10",
      });
      await t.raw(`ALTER TABLE od_request_pace ADD PRIMARY KEY (key_hash)`);
      await t.raw(`ALTER TABLE od_request_pace DROP COLUMN cooldown_until`);
      expect(await readinessProblem(t.db)).toMatchObject({ sqlstate: "42703" });
      expect(await caught(reserve())).toMatchObject({
        reason: "missing_column",
        sqlstate: "42703",
      });
    });

    it("stored records are read in pages, smaller ones when a reply is too large, in stored order", async () => {
      t = await createTestDb();
      const ids = Array.from({ length: 25 }, (_, i) => 100 - i);
      await publishGeneration(t.db, "big", {
        patients: ids.map((PatNum) => ({ PatNum })),
        providers: [{ ProvNum: 7 }, { ProvNum: 3 }],
      });
      const g = await loadGeneration(t.db, "big");
      if (!g) throw new Error("no generation");
      let calls = 0;
      const picky = {
        execute: async (q: never) => {
          calls++;
          if (calls === 2)
            throw Object.assign(new Error("Failed query: x"), {
              cause: Object.assign(
                new Error(
                  'Server error (HTTP status 507): {"message":"response is too large (max is 67108864 bytes)"}',
                ),
                { name: "NeonDbError" },
              ),
            });
          return t.db.execute(q);
        },
      } as unknown as Db;
      const rows = await readRecords(picky, g, sql`true`, 10);
      expect(
        rows.filter((r) => r.resource === "patients").map((r) => r.data.PatNum),
      ).toEqual(ids);
      expect(
        rows
          .filter((r) => r.resource === "providers")
          .map((r) => r.data.ProvNum),
      ).toEqual([7, 3]);
      expect(calls).toBeGreaterThan(5);
    });
  },
);
