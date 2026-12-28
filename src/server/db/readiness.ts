/** Whether this database has everything the background workers need, right now. */
import { getTableName, sql, type Table } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { DatabaseProblem, databaseProblem } from "@/server/db/problem";
import * as s from "@/server/db/schema";
import type { Db } from "@/server/sync/store";

const TABLES: PgTable[] = [
  s.jobs,
  s.odGenerations,
  s.odLive,
  s.odRecords,
  s.odPulls,
  s.odSyncState,
  s.odViewCache,
  s.odRequestPace,
  s.odFilterRejections,
  s.odProgress,
  s.odLedgerMonths,
  s.odLedgerDaily,
  s.odLedgerChecks,
  s.odMonthCache,
  s.odArAging,
];
const FUNCTIONS = ["od_publish", "od_publish_fenced", "od_fail"];
const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

/** Primary-key columns, which every ON CONFLICT target here relies on. */
const keyOf = (t: PgTable) => {
  const c = getTableConfig(t);
  const composite = c.primaryKeys[0]?.columns.map((x) => x.name);
  return (
    composite ?? c.columns.filter((x) => x.primary).map((x) => x.name)
  ).sort();
};

/** Read-only check through the app's own connection; null when ready. */
export async function readinessProblem(
  db: Db,
): Promise<DatabaseProblem | null> {
  try {
    const names = TABLES.map((t) => getTableName(t as Table));
    const found = new Map(
      rowsOf<{
        name: string;
        cols: Record<string, string> | null;
        keys: string[] | null;
        allowed: boolean | null;
      }>(
        await db.execute(sql`
          SELECT n.name,
            (SELECT jsonb_object_agg(a.attname, format_type(a.atttypid, NULL)) FROM pg_attribute a
              WHERE a.attrelid = to_regclass(n.name) AND a.attnum > 0 AND NOT a.attisdropped) AS cols,
            (SELECT jsonb_agg(k.cols) FROM (SELECT (SELECT string_agg(a.attname, ',' ORDER BY a.attname)
                FROM pg_attribute a WHERE a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey::int2[])) AS cols
              FROM pg_index i WHERE i.indrelid = to_regclass(n.name)
                AND i.indisunique AND i.indisvalid AND i.indpred IS NULL) k) AS keys,
            has_table_privilege(to_regclass(n.name), 'SELECT') AND has_table_privilege(to_regclass(n.name), 'INSERT')
              AND has_table_privilege(to_regclass(n.name), 'UPDATE') AS allowed
          FROM unnest(string_to_array(${names.join(",")}, ',')) AS n(name)`),
      ).map((r) => [r.name, r]),
    );
    for (const t of TABLES) {
      const name = getTableName(t as Table);
      const f = found.get(name);
      if (!f?.cols)
        return new DatabaseProblem(
          "missing_table",
          "42P01",
          `relation "${name}" does not exist`,
        );
      for (const c of getTableConfig(t).columns) {
        const type = f.cols[c.name];
        if (
          !type ||
          (/^timestamp/.test(c.getSQLType()) && type !== c.getSQLType())
        )
          return new DatabaseProblem(
            "missing_column",
            "42703",
            `column "${c.name}" of "${name}" ${type ? `has type ${type}` : "does not exist"}`,
          );
      }
      if (!f.keys?.includes(keyOf(t).join(",")))
        return new DatabaseProblem(
          "missing_constraint",
          "42P10",
          `"${name}" has no unique constraint on (${keyOf(t).join(", ")})`,
        );
      if (!f.allowed)
        return new DatabaseProblem(
          "permission",
          "42501",
          `permission denied for table ${name}`,
        );
    }
    const missing = rowsOf<{ f: string }>(
      await db.execute(
        sql`SELECT f FROM unnest(string_to_array(${FUNCTIONS.join(",")}, ',')) AS f WHERE to_regproc(f) IS NULL`,
      ),
    )[0];
    if (missing)
      return new DatabaseProblem(
        "missing_function",
        "42883",
        `function ${missing.f} does not exist`,
      );
    // Catalog answers are not enough: read stored records as reports do.
    await db.execute(sql`SELECT resource, data FROM od_records LIMIT 1`);
    return null;
  } catch (e) {
    return (
      databaseProblem(e) ??
      new DatabaseProblem("unknown", null, "readiness check failed")
    );
  }
}
