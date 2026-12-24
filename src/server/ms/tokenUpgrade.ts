/**
 * Update 2: move stored Microsoft authorization to the dedicated storage key.
 *
 * Rows not yet encrypted with the current MS_TOKEN_ENCRYPTION_KEY (legacy v1
 * rows keyed from a client secret, or v2 rows under a previous storage key)
 * are re-encrypted one at a time. Each replacement is verified by decrypting
 * it before it is written, and is written with a compare-and-swap on the
 * original ciphertext, so the original stays in place until the verified
 * replacement lands. An interrupted run simply resumes on the next one.
 *
 * Rows no available key can open are never deleted: only that mailbox is
 * marked "Reconnect required". The original ciphertext is kept, so it can
 * still be upgraded if the old key material is supplied later.
 */
import { sql } from "drizzle-orm";
import { decryptToken, encryptToken, keyRingOf } from "@/server/ms/crypto";
import { type MsDeps, nowOf } from "@/server/ms/identity";
import { logActivity } from "@/server/ms/service";

const rowsOf = <T>(r: unknown): T[] =>
  ((r as { rows?: T[] }).rows ?? (r as T[])) as T[];

export type UpgradeResult = {
  upgraded: number;
  unreadable: number;
  raced: number;
  skipped?: string;
};

export async function upgradeTokenEncryption(
  d: MsDeps,
  opts: { batch?: number; beforeWrite?: (mailboxId: number) => void } = {},
): Promise<UpgradeResult> {
  const ring = keyRingOf(d.settings);
  if (!ring.current)
    return { upgraded: 0, unreadable: 0, raced: 0, skipped: "no key" };
  const prefix = `v2.${ring.current.id}.%`;
  const rows = rowsOf<{
    mailbox_id: number;
    ciphertext: string;
    status: string;
  }>(
    await d.db.execute(sql`SELECT t.mailbox_id, t.ciphertext, m.status FROM ms_tokens t
      JOIN ms_mailboxes m ON m.id = t.mailbox_id
      WHERE m.kind = 'personal' AND t.ciphertext NOT LIKE ${prefix}
      ORDER BY t.mailbox_id LIMIT ${opts.batch ?? 500}`),
  );
  const r: UpgradeResult = { upgraded: 0, unreadable: 0, raced: 0 };
  for (const row of rows) {
    const id = Number(row.mailbox_id);
    const plain = decryptToken(row.ciphertext, ring);
    const now = nowOf(d).toISOString();
    if (plain === null) {
      const marked = rowsOf(
        await d.db.execute(sql`UPDATE ms_mailboxes SET status = 'reconnect_required',
            last_error = 'Reconnect required: the key that protected this stored authorization is not available.',
            updated_at = ${now}
          WHERE id = ${id} AND status = 'active' RETURNING id`),
      );
      if (marked.length) {
        r.unreadable++;
        await logActivity(d, "token_key_unavailable", { mailboxId: id });
      }
      continue;
    }
    const next = encryptToken(plain, ring);
    if (decryptToken(next, ring) !== plain) throw new Error("verify failed");
    opts.beforeWrite?.(id);
    const ok = rowsOf(
      await d.db.execute(sql`UPDATE ms_tokens SET ciphertext = ${next}, version = version + 1, updated_at = ${now}
        WHERE mailbox_id = ${id} AND ciphertext = ${row.ciphertext} RETURNING mailbox_id`),
    );
    if (ok.length) r.upgraded++;
    else r.raced++;
  }
  if (r.upgraded)
    await logActivity(d, "token_encryption_upgraded", {
      detail: `${r.upgraded} mailbox authorization(s) moved to the storage key`,
    });
  return r;
}
