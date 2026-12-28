import { and, eq, inArray, sql } from "drizzle-orm";
import type { NeonHttpDatabase } from "drizzle-orm/neon-http";
import type { PreparedRow } from "@/lib/resources";
import * as schema from "@/server/db/schema";

export type Db = NeonHttpDatabase<typeof schema>;
const { odGenerations, odRecords, odPulls, odSyncState } = schema;

type Meta = {
  complete: boolean;
  counts: Record<string, number>;
  coverage: Record<string, { from: string | null; to: string | null }>;
  failures: Array<{ resource: string; error: string }>;
  findings: schema.SyncFinding[];
};

const CHUNK = 400;

const toValues = (
  gen: number,
  office: string,
  resource: string,
  rows: PreparedRow[],
) => rows.map((r) => ({ ...r, generationId: gen, office, resource }));

const upsertSet = {
  data: sql`excluded.data`,
  patNum: sql`excluded.pat_num`,
  recordDate: sql`excluded.record_date`,
  refKey: sql`excluded.ref_key`,
  keyIsHash: sql`excluded.key_is_hash`,
  fetchedAt: sql`now()`,
};

function rowsOf<T>(r: unknown): T[] {
  return ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];
}

export function createSyncStore(db: Db) {
  const insertQuery = (
    gen: number,
    office: string,
    resource: string,
    rows: PreparedRow[],
  ) =>
    db
      .insert(odRecords)
      .values(toValues(gen, office, resource, rows))
      .onConflictDoUpdate({
        target: [
          odRecords.generationId,
          odRecords.resource,
          odRecords.recordKey,
        ],
        set: upsertSet,
      });

  return {
    db,
    async begin(
      office: string,
      kind: "full" | "incremental",
      parentId: number | null,
    ) {
      const [g] = await db
        .insert(odGenerations)
        .values({ office, kind, parentGenerationId: parentId })
        .returning({
          id: odGenerations.id,
          startedAt: odGenerations.startedAt,
        });
      return g;
    },

    /** Database-side copy of the parent snapshot into a building generation. */
    async copyFrom(gen: number, parent: number, office: string) {
      await db.execute(sql`
        INSERT INTO od_records (generation_id, office, resource, record_key, key_is_hash, pat_num, record_date, ref_key, data, fetched_at)
        SELECT ${gen}, office, resource, record_key, key_is_hash, pat_num, record_date, ref_key, data, fetched_at
        FROM od_records WHERE generation_id = ${parent} AND office = ${office}`);
    },

    /** Findings and failures recorded on a generation (used to carry gaps forward). */
    async meta(gen: number) {
      const r = await db.execute(sql`
        SELECT findings, failures, counts FROM od_generations WHERE id = ${gen}`);
      const row = rowsOf<{
        counts: Record<string, number> | null;
        findings: schema.SyncFinding[] | null;
        failures: Array<{ resource: string; error: string }> | null;
      }>(r)[0];
      return {
        findings: row?.findings ?? [],
        failures: row?.failures ?? [],
        counts: row?.counts ?? {},
      };
    },

    async deleteResource(gen: number, resource: string) {
      await db
        .delete(odRecords)
        .where(
          and(
            eq(odRecords.generationId, gen),
            eq(odRecords.resource, resource),
          ),
        );
    },

    async write(
      gen: number,
      office: string,
      resource: string,
      rows: PreparedRow[],
    ) {
      for (let i = 0; i < rows.length; i += CHUNK)
        await insertQuery(gen, office, resource, rows.slice(i, i + CHUNK));
    },

    /** Replace one patient's history for several resources in one transaction. */
    async replacePatient(
      gen: number,
      office: string,
      patNum: number,
      byResource: Record<string, PreparedRow[]>,
    ) {
      const resources = Object.keys(byResource);
      const del = db
        .delete(odRecords)
        .where(
          and(
            eq(odRecords.generationId, gen),
            eq(odRecords.patNum, patNum),
            inArray(odRecords.resource, resources),
          ),
        );
      const inserts = resources.flatMap((res) => {
        const rows = byResource[res];
        const out = [];
        for (let i = 0; i < rows.length; i += CHUNK)
          out.push(insertQuery(gen, office, res, rows.slice(i, i + CHUNK)));
        return out;
      });
      await db.batch([del, ...inserts]);
    },

    /** Replace records sharing a reference key (e.g. paysplits of one PayNum). */
    async replaceByRef(
      gen: number,
      office: string,
      resource: string,
      refKey: string,
      rows: PreparedRow[],
    ) {
      const del = db
        .delete(odRecords)
        .where(
          and(
            eq(odRecords.generationId, gen),
            eq(odRecords.resource, resource),
            eq(odRecords.refKey, refKey),
          ),
        );
      const inserts = [];
      for (let i = 0; i < rows.length; i += CHUNK)
        inserts.push(
          insertQuery(gen, office, resource, rows.slice(i, i + CHUNK)),
        );
      await db.batch([del, ...inserts]);
    },

    async recordPull(p: typeof odPulls.$inferInsert) {
      await db
        .insert(odPulls)
        .values({ ...p, finishedAt: p.finishedAt ?? new Date() });
    },

    /** With a lease, publishes only while that worker still holds the job. */
    async publish(
      gen: number,
      m: Meta,
      lease?: { jobId: number; workerId: string },
    ): Promise<"published" | "stale"> {
      const args = sql`${gen}, ${m.complete},
        ${JSON.stringify(m.counts)}::jsonb, ${JSON.stringify(m.coverage)}::jsonb,
        ${JSON.stringify(m.failures)}::jsonb, ${JSON.stringify(m.findings)}::jsonb`;
      const r = await db.execute(
        lease
          ? sql`SELECT od_publish_fenced(${lease.jobId}, ${lease.workerId}, ${args}) AS r`
          : sql`SELECT od_publish(${args}) AS r`,
      );
      const result = rowsOf<{ r: "published" | "stale" }>(r)[0].r;
      if (result === "published") {
        // Patient lookup follows the published snapshot; a failure here never fails the publish.
        try {
          const o = rowsOf<{ office: string }>(
            await db.execute(
              sql`SELECT office FROM od_generations WHERE id = ${gen}`,
            ),
          )[0];
          const { rebuildPatientIndex } = await import(
            "@/server/assistant/patientIndex"
          );
          if (o) await rebuildPatientIndex(db, o.office, gen);
        } catch (e) {
          console.error(
            `[patient-index] rebuild after publish failed: ${(e as Error).name}`,
          );
        }
      }
      return result;
    },

    async fail(
      gen: number,
      error: string,
      findings: schema.SyncFinding[],
    ): Promise<boolean> {
      const r = await db.execute(
        sql`SELECT od_fail(${gen}, ${error}, ${JSON.stringify(findings)}::jsonb) AS r`,
      );
      return rowsOf<{ r: boolean }>(r)[0].r;
    },

    /** Generations left building by a dead worker (one pull per office at a time). */
    async failOrphans(office: string) {
      const r = await db.execute(sql`
        SELECT od_fail(id, 'abandoned: worker stopped before completion', findings) AS r
        FROM od_generations WHERE office = ${office} AND status = 'building'`);
      return rowsOf(r).length;
    },

    async live(office: string) {
      const r = await db.execute(sql`
        SELECT g.id, g.started_at AS "startedAt", g.kind FROM od_live l
        JOIN od_generations g ON g.id = l.generation_id AND g.office = l.office
        WHERE l.office = ${office}`);
      const row = rowsOf<{ id: number; startedAt: string; kind: string }>(r)[0];
      return row ? { ...row, startedAt: new Date(row.startedAt) } : null;
    },

    async counts(gen: number): Promise<Record<string, number>> {
      const r = await db.execute(sql`
        SELECT resource, count(*)::int AS n FROM od_records WHERE generation_id = ${gen} GROUP BY resource`);
      return Object.fromEntries(
        rowsOf<{ resource: string; n: number }>(r).map((x) => [
          x.resource,
          x.n,
        ]),
      );
    },

    async coverage(gen: number) {
      const r = await db.execute(sql`
        SELECT resource, min(record_date) AS "from", max(record_date) AS "to"
        FROM od_records WHERE generation_id = ${gen} AND record_date IS NOT NULL GROUP BY resource`);
      return Object.fromEntries(
        rowsOf<{ resource: string; from: string; to: string }>(r).map((x) => [
          x.resource,
          { from: x.from, to: x.to },
        ]),
      );
    },

    async patNums(gen: number, resource: string): Promise<number[]> {
      const r = await db.execute(sql`
        SELECT DISTINCT pat_num AS p FROM od_records
        WHERE generation_id = ${gen} AND resource = ${resource} AND pat_num IS NOT NULL ORDER BY 1`);
      return rowsOf<{ p: string | number }>(r).map((x) => Number(x.p));
    },

    async completedApptPatientsMissingProcs(
      gen: number,
      limit: number,
    ): Promise<number[]> {
      const r = await db.execute(sql`
        SELECT DISTINCT a.pat_num AS p FROM od_records a
        WHERE a.generation_id = ${gen} AND a.resource = 'appointments' AND a.pat_num IS NOT NULL
          AND a.data->>'AptStatus' IN ('Complete', '2')
          AND NOT EXISTS (SELECT 1 FROM od_records p WHERE p.generation_id = ${gen}
            AND p.resource = 'procedurelogs' AND p.pat_num = a.pat_num)
        ORDER BY 1 LIMIT ${limit}`);
      return rowsOf<{ p: string | number }>(r).map((x) => Number(x.p));
    },

    async claimsMissingProcs(gen: number, limit: number): Promise<number[]> {
      const r = await db.execute(sql`
        SELECT c.record_key AS k FROM od_records c
        WHERE c.generation_id = ${gen} AND c.resource = 'claims'
          AND NOT EXISTS (SELECT 1 FROM od_records cp WHERE cp.generation_id = ${gen}
            AND cp.resource = 'claimprocs' AND cp.data->>'ClaimNum' = c.record_key)
        ORDER BY c.record_key::bigint LIMIT ${limit}`);
      return rowsOf<{ k: string }>(r).map((x) => Number(x.k));
    },

    async referencedPatientsMissing(
      gen: number,
      limit: number,
    ): Promise<number[]> {
      const r = await db.execute(sql`
        SELECT DISTINCT x.pat_num AS p FROM od_records x
        WHERE x.generation_id = ${gen} AND x.resource <> 'patients' AND x.pat_num IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM od_records p WHERE p.generation_id = ${gen}
            AND p.resource = 'patients' AND p.pat_num = x.pat_num)
        ORDER BY 1 LIMIT ${limit}`);
      return rowsOf<{ p: string | number }>(r).map((x) => Number(x.p));
    },

    /** Keep the live generation plus the newest N others; cascade removes their rows. */
    async retention(office: string, keep: number) {
      await db.execute(sql`
        DELETE FROM od_generations WHERE office = ${office} AND status IN ('superseded', 'failed')
          AND id NOT IN (SELECT generation_id FROM od_live WHERE office = ${office})
          AND id NOT IN (SELECT generation_id FROM od_view_cache WHERE office = ${office})
          AND id NOT IN (SELECT id FROM od_generations WHERE office = ${office}
            AND status IN ('superseded', 'failed') ORDER BY id DESC LIMIT ${keep})`);
    },

    /** A filter this office rejected within the last `hours`, and what works instead. */
    async filterRejection(
      office: string,
      resource: string,
      filter: string,
      hours: number,
    ): Promise<{ mode: "unfiltered" | "patient" | null } | null> {
      const r = await db.execute(sql`
        SELECT mode FROM od_filter_rejections WHERE office = ${office} AND resource = ${resource}
          AND filter = ${filter} AND rejected_at > now() - make_interval(hours => ${hours}::int)`);
      return rowsOf<{ mode: "unfiltered" | "patient" | null }>(r)[0] ?? null;
    },

    /** Record a rejection; a known one only gains its working mode, so it still expires. */
    async rejectFilter(
      office: string,
      resource: string,
      filter: string,
      mode: "unfiltered" | "patient" | null,
      isNew: boolean,
    ) {
      await db.execute(sql`
        INSERT INTO od_filter_rejections AS f (office, resource, filter, mode)
        VALUES (${office}, ${resource}, ${filter}, ${mode})
        ON CONFLICT (office, resource) DO UPDATE SET filter = EXCLUDED.filter,
          mode = CASE WHEN ${isNew}::boolean THEN EXCLUDED.mode ELSE COALESCE(EXCLUDED.mode, f.mode) END,
          rejected_at = CASE WHEN ${isNew}::boolean THEN now() ELSE f.rejected_at END`);
    },

    async markAttempt(office: string, mode: string) {
      const now = new Date();
      await db
        .insert(odSyncState)
        .values({
          office,
          lastAttemptAt: now,
          lastAttemptMode: mode,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: odSyncState.office,
          set: { lastAttemptAt: now, lastAttemptMode: mode, updatedAt: now },
        });
    },

    async markResult(
      office: string,
      r:
        | { ok: true; mode: "full" | "incremental" }
        | { ok: false; error: string; verified?: boolean },
    ) {
      const now = new Date();
      const set = r.ok
        ? {
            lastSuccessAt: now,
            verifiedAt: now,
            lastError: null,
            lastErrorAt: null,
            ...(r.mode === "full" ? { lastFullAt: now } : {}),
            updatedAt: now,
          }
        : {
            lastError: r.error.slice(0, 1000),
            lastErrorAt: now,
            ...(r.verified ? { verifiedAt: now } : {}),
            updatedAt: now,
          };
      await db
        .insert(odSyncState)
        .values({ office, ...set })
        .onConflictDoUpdate({ target: odSyncState.office, set });
    },
  };
}

export type SyncStore = ReturnType<typeof createSyncStore>;
