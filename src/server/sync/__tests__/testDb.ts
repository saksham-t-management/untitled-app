/**
 * Isolated test database: a throw-away Postgres schema on the dev database.
 * Every statement runs inside a transaction that sets search_path to that
 * schema, so tests never read or write the application's own tables.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { neon } from "@neondatabase/serverless";
import { config } from "dotenv";
import { drizzle } from "drizzle-orm/neon-http";
import * as schema from "@/server/db/schema";
import type { Db } from "@/server/sync/store";

config({ path: ".env.local", quiet: true });

export const hasDb = !!process.env.DATABASE_URL;

type Base = ReturnType<typeof neon<boolean, boolean>>;
type QueryOpts = Record<string, unknown> | undefined;

function scopedClient(base: Base, schemaName: string, role?: string) {
  // One statement, so results keep their positions.
  const setPath = () =>
    base.query(
      `SELECT set_config('search_path', '"${schemaName}"', true)${role ? `, set_config('role', '${role}', true)` : ""}`,
    );
  const query = (q: string, params?: unknown[], opts?: QueryOpts) => {
    const raw = base.query(q, params, opts as never);
    const thenable = {
      __raw: raw,
      // biome-ignore lint/suspicious/noThenProperty: lazy query object like neon's own
      then(res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) {
        return base
          .transaction([setPath(), raw], (opts ?? {}) as never)
          .then((r: unknown[]) => r[1])
          .then(res, rej);
      },
    };
    return thenable;
  };
  const fn = Object.assign(
    (strings: TemplateStringsArray, ...vals: unknown[]) => {
      let q = "";
      strings.forEach((s, i) => {
        q += s + (i < vals.length ? `$${i + 1}` : "");
      });
      return query(q, vals);
    },
    {
      query,
      transaction: (qs: Array<{ __raw: unknown }>, opts?: QueryOpts) =>
        base
          .transaction(
            [setPath(), ...qs.map((q) => q.__raw as never)],
            (opts ?? {}) as never,
          )
          .then((r: unknown[]) => r.slice(1)),
    },
  );
  return fn;
}

/** `through`: stop after that many migrations, like an installation before an upgrade. */
export async function createTestDb(opts: { through?: number } = {}) {
  const url = process.env.DATABASE_URL as string;
  const base = neon(url);
  const name = `tm_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await base.query(`CREATE SCHEMA "${name}"`);
  const dir = join(process.cwd(), "src/server/db/migrations");
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const apply = async (f: string) => {
    const text = readFileSync(join(dir, f), "utf8").replaceAll(
      '"public".',
      `"${name}".`,
    );
    for (const stmt of text.split("--> statement-breakpoint")) {
      if (!stmt.trim()) continue;
      await base.transaction([
        base.query(`SET LOCAL search_path TO "${name}"`),
        base.query(stmt),
      ]);
    }
  };
  for (const f of files.slice(0, opts.through)) await apply(f);
  const client = scopedClient(base as unknown as Base, name);
  const db = drizzle(client as never, { schema }) as unknown as Db;
  return {
    db,
    name,
    /** Apply the migrations left out by `through`. */
    upgrade: async () => {
      for (const f of files.slice(opts.through ?? files.length)) await apply(f);
    },
    /** The same schema through another database role. */
    as: (role: string) =>
      drizzle(scopedClient(base as unknown as Base, name, role) as never, {
        schema,
      }) as unknown as Db,
    raw: (q: string, params: unknown[] = []) =>
      base
        .transaction([
          base.query(`SET LOCAL search_path TO "${name}"`),
          base.query(q, params),
        ])
        .then((r: unknown[]) => r[1] as Array<Record<string, unknown>>),
    drop: () => base.query(`DROP SCHEMA "${name}" CASCADE`),
  };
}
