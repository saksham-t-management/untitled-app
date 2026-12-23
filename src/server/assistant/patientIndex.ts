/**
 * Patient lookup index from each office's published snapshot. Rebuilt
 * atomically per office (one transaction) when the live generation changes.
 * Reads never start a dental pull.
 */
import { sql } from "drizzle-orm";
import type { Db } from "@/server/sync/store";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

const digits = (col: string) =>
  sql.raw(
    `NULLIF(regexp_replace(COALESCE(r.data->>'${col}', ''), '[^0-9]', '', 'g'), '')`,
  );
const clean = (col: string) =>
  sql.raw(`NULLIF(btrim(COALESCE(r.data->>'${col}', '')), '')`);

/** Rebuild one office's index from a published generation, atomically. */
export async function rebuildPatientIndex(
  db: Db,
  office: string,
  generationId: number,
) {
  const res = (await db.batch([
    db.execute(sql`DELETE FROM od_patient_index WHERE office = ${office}`),
    db.execute(sql`INSERT INTO od_patient_index (office, pat_num, generation_id, full_name, preferred_name, name_search,
        email_lower, phone_mobile, phone_home, phone_work, birth_date, status)
      SELECT ${office}, r.pat_num, ${generationId},
        COALESCE(NULLIF(btrim(concat_ws(' ', ${clean("FName")}, ${clean("MiddleI")}, ${clean("LName")})), ''), 'Patient ' || r.pat_num),
        ${clean("Preferred")},
        lower(concat_ws(' ', ${clean("FName")}, ${clean("Preferred")}, ${clean("MiddleI")}, ${clean("LName")})),
        NULLIF(lower(btrim(COALESCE(r.data->>'Email', ''))), ''),
        ${digits("WirelessPhone")}, ${digits("HmPhone")}, ${digits("WkPhone")},
        CASE WHEN left(r.data->>'Birthdate', 10) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND left(r.data->>'Birthdate', 4) > '1800'
          THEN left(r.data->>'Birthdate', 10) END,
        ${clean("PatStatus")}
      FROM od_records r
      WHERE r.generation_id = ${generationId} AND r.office = ${office} AND r.resource = 'patients' AND r.pat_num IS NOT NULL
      ON CONFLICT (office, pat_num) DO NOTHING
      RETURNING 1`),
    db.execute(sql`INSERT INTO od_patient_index_state (office, generation_id, rows, built_at)
      VALUES (${office}, ${generationId}, 0, now())
      ON CONFLICT (office) DO UPDATE SET generation_id = EXCLUDED.generation_id, built_at = now()`),
  ] as never)) as unknown[];
  const n = rowsOf(res[1]).length;
  await db.execute(
    sql`UPDATE od_patient_index_state SET rows = ${n} WHERE office = ${office} AND generation_id = ${generationId}`,
  );
  return n;
}

/** Rebuild offices whose live generation differs from the indexed one (boot + 5-minute upkeep). */
export async function patientIndexUpkeep(db: Db, offices: string[]) {
  const rebuilt: string[] = [];
  for (const office of offices) {
    const r = rowsOf<{ live: number | null; indexed: number | null }>(
      await db.execute(sql`SELECT (SELECT generation_id FROM od_live WHERE office = ${office}) AS live,
        (SELECT generation_id FROM od_patient_index_state WHERE office = ${office}) AS indexed`),
    )[0];
    if (r?.live != null && Number(r.live) !== Number(r.indexed ?? -1)) {
      await rebuildPatientIndex(db, office, Number(r.live));
      rebuilt.push(office);
    }
  }
  return rebuilt;
}
