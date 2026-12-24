/**
 * Update 1: the organization-wide Microsoft mailbox feature is removed.
 * Idempotent retirement of its leftover state. Rows are archived in place
 * (never deleted); runtime queries already exclude them by kind, so they are
 * unreadable before, during and after this routine.
 */
import { sql } from "drizzle-orm";
import { type MsDeps, nowOf } from "@/server/ms/identity";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export const RETIRED_EVENT = "organization_feature_retired";
export const REMOVED_MESSAGE =
  "Organization mailbox access has been removed. Each person connects their own mailbox.";

const done = new WeakSet<object>();

export async function retireOrganizationFeature(d: MsDeps) {
  const now = nowOf(d).toISOString();
  const n = (r: unknown) => rowsOf(r).length;
  const [mailboxes, cursors, jobs, dirJob, invites, flows, orgs] =
    (await d.db.batch([
      d.db.execute(sql`UPDATE ms_mailboxes SET status = 'retired', updated_at = ${now}
        WHERE kind <> 'personal' AND status <> 'retired' RETURNING id`),
      d.db.execute(sql`UPDATE ms_mailbox_sync SET next_link = NULL, delta_link = NULL, state = 'retired',
          last_error = 'Organization mailbox retired.', updated_at = ${now}
        WHERE mailbox_id IN (SELECT id FROM ms_mailboxes WHERE kind <> 'personal')
          AND (state <> 'retired' OR next_link IS NOT NULL OR delta_link IS NOT NULL) RETURNING mailbox_id`),
      d.db.execute(sql`UPDATE jobs SET status = 'cancelled', finished_at = now(), lease_until = NULL,
          error = 'Organization mailbox feature removed.'
        WHERE status IN ('queued', 'running') AND (kind = 'msdir' OR (kind = 'mail'
          AND office IN (SELECT id::text FROM ms_mailboxes WHERE kind <> 'personal'))) RETURNING id`),
      d.db.execute(sql`UPDATE ms_jobs SET status = 'idle', next_run_at = NULL, last_error = 'Directory refresh removed.'
        WHERE key = 'directory' AND (next_run_at IS NOT NULL OR status <> 'idle') RETURNING key`),
      d.db.execute(sql`UPDATE ms_invitations SET expires_at = ${now}
        WHERE purpose = 'org_consent' AND used_at IS NULL AND expires_at > ${now} RETURNING id`),
      d.db.execute(sql`UPDATE ms_oauth_flows SET consumed_at = ${now}, outcome = 'feature_removed'
        WHERE kind = 'org_consent' AND consumed_at IS NULL RETURNING id`),
      d.db.execute(sql`UPDATE ms_org_connections SET status = 'retired', updated_at = ${now}
        WHERE status <> 'retired' RETURNING id`),
    ] as never)) as unknown[];
  const counts = {
    mailboxes: n(mailboxes),
    cursors: n(cursors),
    jobs: n(jobs) + n(dirJob),
    invitations: n(invites),
    flows: n(flows),
    organizations: n(orgs),
  };
  // Recorded once, ever.
  await d.db.execute(sql`INSERT INTO ms_activity (created_at, actor, event, detail)
    SELECT ${now}, 'system', ${RETIRED_EVENT}, ${JSON.stringify(counts)}
    WHERE NOT EXISTS (SELECT 1 FROM ms_activity WHERE event = ${RETIRED_EVENT})`);
  done.add(d.db as object);
  return counts;
}

/** Run once per process per database (still safe to re-run). */
export async function ensureRetired(d: MsDeps) {
  if (done.has(d.db as object)) return;
  await retireOrganizationFeature(d);
}
