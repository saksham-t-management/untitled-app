import { createServerOnlyFn } from "@tanstack/react-start";
import type { PreparedRow } from "@/lib/resources";

const deps = async () => {
  const { getDb } = await import("@/lib/db");
  const schema = await import("@/server/db/schema");
  const orm = await import("drizzle-orm");
  return { db: await getDb(), ...schema, ...orm };
};

/** Start a new (unpublished) snapshot generation for an office. */
export const beginGeneration = createServerOnlyFn(
  async (office: string, kind: "full" | "incremental") => {
    const { db, odGenerations } = await deps();
    const [g] = await db
      .insert(odGenerations)
      .values({ office, kind })
      .returning({ id: odGenerations.id });
    return g.id;
  },
);

/** Upsert prepared rows into a generation; dedupe on (generation, resource, key). */
export const writeRows = createServerOnlyFn(
  async (
    generationId: number,
    office: string,
    resource: string,
    rows: PreparedRow[],
  ) => {
    const { db, odRecords, sql } = await deps();
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500).map((r) => ({
        ...r,
        generationId,
        office,
        resource,
      }));
      await db
        .insert(odRecords)
        .values(chunk)
        .onConflictDoUpdate({
          target: [
            odRecords.generationId,
            odRecords.resource,
            odRecords.recordKey,
          ],
          set: {
            data: sql`excluded.data`,
            patNum: sql`excluded.pat_num`,
            recordDate: sql`excluded.record_date`,
            refKey: sql`excluded.ref_key`,
            fetchedAt: sql`now()`,
          },
        });
    }
  },
);

export const recordPull = createServerOnlyFn(
  async (p: {
    generationId: number;
    office: string;
    resource: string;
    status: "ok" | "failed" | "partial";
    rows: number;
    pages: number;
    rangeFrom?: string | null;
    rangeTo?: string | null;
    startedAt: Date;
    error?: string | null;
  }) => {
    const { db, odPulls } = await deps();
    await db.insert(odPulls).values({ ...p, finishedAt: new Date() });
  },
);

/**
 * Atomically publish: generation metadata, prior live → superseded, live
 * pointer swap — all in one transaction (Neon HTTP batch).
 */
export const publishGeneration = createServerOnlyFn(
  async (
    generationId: number,
    meta: {
      complete: boolean;
      counts: Record<string, number>;
      coverage: Record<string, { from: string | null; to: string | null }>;
      failures: Array<{ resource: string; error: string }>;
    },
  ) => {
    const { db, odGenerations, odLive, eq, and, ne, sql } = await deps();
    const [g] = await db
      .select()
      .from(odGenerations)
      .where(eq(odGenerations.id, generationId));
    if (!g || g.status !== "building")
      throw new Error(`Generation ${generationId} is not building`);
    const now = new Date();
    await db.batch([
      db
        .update(odGenerations)
        .set({ status: "superseded" })
        .where(
          and(
            eq(odGenerations.office, g.office),
            eq(odGenerations.status, "published"),
            ne(odGenerations.id, generationId),
          ),
        ),
      db
        .update(odGenerations)
        .set({
          ...meta,
          status: "published",
          finishedAt: now,
          publishedAt: now,
        })
        .where(eq(odGenerations.id, generationId)),
      db
        .insert(odLive)
        .values({ office: g.office, generationId, publishedAt: now })
        .onConflictDoUpdate({
          target: odLive.office,
          set: { generationId, publishedAt: sql`excluded.published_at` },
        }),
    ]);
  },
);

/** Mark failed; live pointer is untouched so the previous snapshot stays live. */
export const failGeneration = createServerOnlyFn(
  async (generationId: number, error: string) => {
    const { db, odGenerations, eq } = await deps();
    await db
      .update(odGenerations)
      .set({
        status: "failed",
        error: error.slice(0, 2000),
        finishedAt: new Date(),
      })
      .where(eq(odGenerations.id, generationId));
  },
);

export type LiveSummary = {
  office: string;
  generationId: number;
  kind: string;
  publishedAt: string;
  complete: boolean;
  counts: Record<string, number>;
  failures: Array<{ resource: string; error: string }>;
};

export const liveSummaries = createServerOnlyFn(
  async (): Promise<LiveSummary[]> => {
    const { db, odGenerations, odLive, eq } = await deps();
    const rows = await db
      .select({ live: odLive, gen: odGenerations })
      .from(odLive)
      .innerJoin(odGenerations, eq(odGenerations.id, odLive.generationId));
    return rows.map(({ live, gen }) => ({
      office: live.office,
      generationId: gen.id,
      kind: gen.kind,
      publishedAt: live.publishedAt.toISOString(),
      complete: gen.complete,
      counts: gen.counts,
      failures: gen.failures,
    }));
  },
);
