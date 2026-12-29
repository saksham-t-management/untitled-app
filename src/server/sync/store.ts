import { and, eq, inArray, sql } from "drizzle-orm";
import type { NeonHttpDatabase } from "drizzle-orm/neon-http";
import type { PreparedRow } from "@/lib/resources";
import * as schema from "@/server/db/schema";

export type Db = NeonHttpDatabase<typeof schema>;
const { odGenerations, odRecords, odPulls, odProgress, odSyncState } = schema;

/** The outcome of one finished step of a full pull, with what it reported. */
export type StepData = {
  result: unknown;
  findings: schema.SyncFinding[];
  failures: Array<{ resource: string; error: string }>;
  known: string[];
};
export type Progress = {
  steps: Map<string, StepData>;
  /** Patients or payments completed, per kind of work. */
  done: Map<string, Set<number>>;
};
type Lease = { jobId: number; workerId: string };

type Meta = {
  complete: boolean;
  counts: Record<string, number>;
  coverage: Record<string, { from: string | null; to: string | null }>;
  failures: Array<{ resource: string; error: string }>;
  findings: schema.SyncFinding[];
};

const CHUNK = 400;
const COPY_BATCH = 20_000;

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

  const markDone = (gen: number, step: string, key: number) =>
    db
      .insert(odProgress)
      .values({ generationId: gen, step, key })
      .onConflictDoNothing();

  return {
    db,
    /**
     * Reopen the office's newest unfinished full pull that is recent enough
     * and newer than the live snapshot. It keeps its original start time, so
     * the next incremental covers everything changed while it was running.
     */
    async resumeFull(office: string, maxAgeHours: number) {
      const r = await db.execute(sql`
        UPDATE od_generations SET status = 'building', error = NULL, finished_at = NULL, findings = '[]'::jsonb
        WHERE id = (SELECT g.id FROM od_generations g
          WHERE g.office = ${office} AND g.kind = 'full' AND g.status IN ('building', 'failed')
            AND g.started_at > now() - make_interval(hours => ${maxAgeHours}::int)
            AND g.id > COALESCE((SELECT generation_id FROM od_live WHERE office = ${office}), 0)
            AND EXISTS (SELECT 1 FROM od_progress p WHERE p.generation_id = g.id)
          ORDER BY g.id DESC LIMIT 1)
        RETURNING id`);
      return rowsOf<{ id: number }>(r)[0]?.id ?? null;
    },

    async progress(gen: number): Promise<Progress> {
      const r = await db.execute(sql`
        SELECT step, key, data FROM od_progress WHERE generation_id = ${gen}`);
      const out: Progress = { steps: new Map(), done: new Map() };
      for (const x of rowsOf<{
        step: string;
        key: string | number;
        data: StepData | null;
      }>(r)) {
        if (x.data) {
          out.steps.set(x.step, x.data);
          continue;
        }
        const set = out.done.get(x.step) ?? new Set<number>();
        set.add(Number(x.key));
        out.done.set(x.step, set);
      }
      return out;
    },

    async saveStep(gen: number, step: string, data: StepData) {
      await db
        .insert(odProgress)
        .values({ generationId: gen, step, key: 0, data })
        .onConflictDoUpdate({
          target: [odProgress.generationId, odProgress.step, odProgress.key],
          set: { data: sql`excluded.data` },
        });
    },

    /** The pull is finished, or must not be continued. */
    async clearProgress(gen: number) {
      await db.delete(odProgress).where(eq(odProgress.generationId, gen));
    },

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

    /**
     * Database-side copy of the parent snapshot into a building generation, in
     * batches: one statement for a large office outlasts the database's reply limit.
     */
    async copyFrom(
      gen: number,
      parent: number,
      office: string,
      batch = COPY_BATCH,
    ) {
      let last = { resource: "", record_key: "" };
      for (;;) {
        const r = await db.execute(sql`
          WITH src AS MATERIALIZED (
            SELECT * FROM od_records
            WHERE generation_id = ${parent} AND office = ${office}
              AND (resource, record_key) > (${last.resource}, ${last.record_key})
            ORDER BY resource, record_key LIMIT ${batch}),
          ins AS (
            INSERT INTO od_records (generation_id, office, resource, record_key, key_is_hash, pat_num, record_date, ref_key, data, fetched_at)
            SELECT ${gen}, office, resource, record_key, key_is_hash, pat_num, record_date, ref_key, data, fetched_at
            FROM src)
          SELECT resource, record_key FROM src ORDER BY resource DESC, record_key DESC LIMIT 1`);
        const end = rowsOf<typeof last>(r)[0];
        if (!end) return;
        last = end;
      }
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
      /** Record the patient as completed for this kind of work, in the same transaction. */
      track?: string,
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
      await db.batch([
        del,
        ...inserts,
        ...(track ? [markDone(gen, track, patNum)] : []),
      ]);
    },

    /** Replace records sharing a reference key (e.g. paysplits of one PayNum). */
    async replaceByRef(
      gen: number,
      office: string,
      resource: string,
      refKey: string,
      rows: PreparedRow[],
      track?: string,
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
      await db.batch([
        del,
        ...inserts,
        ...(track ? [markDone(gen, track, Number(refKey))] : []),
      ]);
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
      lease?: Lease,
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

    /** With a lease, only its holder may fail the pull: a new owner may be continuing it. */
    async fail(
      gen: number,
      error: string,
      findings: schema.SyncFinding[],
      lease?: Lease,
    ): Promise<boolean> {
      const call = sql`SELECT od_fail(${gen}, ${error}, ${JSON.stringify(findings)}::jsonb) AS r`;
      const r = await db.execute(
        lease
          ? sql`${call} FROM jobs WHERE id = ${lease.jobId} AND worker_id = ${lease.workerId} AND status = 'running'`
          : call,
      );
      return rowsOf<{ r: boolean }>(r)[0]?.r ?? false;
    },

    /** Generations left building by a dead worker (one pull per office at a time). */
    async failOrphans(office: string, except: number | null = null) {
      const r = await db.execute(sql`
        SELECT od_fail(id, 'abandoned: worker stopped before completion', findings) AS r
        FROM od_generations WHERE office = ${office} AND status = 'building' AND id IS DISTINCT FROM ${except}::int`);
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
      except: number[] = [],
    ): Promise<number[]> {
      const r = await db.execute(sql`
        SELECT DISTINCT x.pat_num AS p FROM od_records x
        WHERE x.generation_id = ${gen} AND x.resource <> 'patients' AND x.pat_num IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM od_records p WHERE p.generation_id = ${gen}
            AND p.resource = 'patients' AND p.pat_num = x.pat_num)
          AND NOT (x.pat_num = ANY(string_to_array(${except.join(",")}, ',')::bigint[]))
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
