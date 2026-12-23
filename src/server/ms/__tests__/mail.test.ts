// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseMsSettings } from "@/lib/msSettings";
import { emailState, getEmail, listEmails } from "@/server/ms/email";
import { clearKeyCache, type MsDeps } from "@/server/ms/identity";
import {
  dueMailboxes,
  mailRead,
  mailTick,
  openMailbox,
  requestMailboxCheck,
  syncMailbox,
  validContinuation,
} from "@/server/ms/mail";
import {
  htmlToText,
  normalizeGraphMessage,
  safeWebLink,
  splitQuoted,
} from "@/server/ms/normalize";
import {
  addOrgMailbox,
  completeCallback,
  countMessages,
  refreshDirectory,
  removeOrgMailbox,
  searchMessages,
  startOrgConsent,
  startPersonal,
  type Who,
} from "@/server/ms/service";
import { createTestDb, hasDb } from "@/server/sync/__tests__/testDb";
import {
  type Account,
  CLIENT_ID,
  fakeMicrosoft,
  GRAPH,
  LOGIN,
} from "@/server/ms/__tests__/fakeMicrosoft";

describe("mail normalization", () => {
  it("HTML becomes readable text; scripts, styles and comments are dropped", () => {
    const t = htmlToText(
      `<html><head><style>p{color:red}</style><script>alert(1)</script></head><body><p>Hi&nbsp;Dr.&nbsp;Ng,</p><!-- hidden --><div>Line&#39;s two &amp; <b>three</b></div><ul><li>Crown</li><li>Exam</li></ul><img src="https://tracker.test/p.gif"><br>Thanks</body></html>`,
    );
    expect(t).toBe("Hi Dr. Ng,\nLine's two & three\n- Crown\n- Exam\nThanks");
    expect(t).not.toMatch(/alert|color|hidden|tracker/);
  });

  it("separates the newest message from quoted history", () => {
    expect(
      splitQuoted(
        "Sounds good.\n\nOn Tue, Dec 22, 2026 at 9:01 AM Lab <lab@x.test> wrote:\n> Crown ready?\n> Thanks",
      ),
    ).toEqual({
      newest: "Sounds good.",
      quoted:
        "On Tue, Dec 22, 2026 at 9:01 AM Lab <lab@x.test> wrote:\n> Crown ready?\n> Thanks",
    });
    expect(
      splitQuoted("Yes\n-----Original Message-----\nFrom: a\nold").newest,
    ).toBe("Yes");
    const outlook = splitQuoted(
      "Approved.\n\n________________________________\nFrom: Billing <b@x.test>\nSent: Monday, December 21, 2026 4:00 PM\nTo: Front Desk\nSubject: Claim 123\n\nPlease approve.",
    );
    expect(outlook.newest).toBe("Approved.");
    expect(outlook.quoted).toMatch(/^_{8,}\nFrom: Billing/);
    expect(
      splitQuoted("Answer\nFrom: Dr. Lee\nDate: Dec 1\nTo: us\n\nquestion")
        .newest,
    ).toBe("Answer");
    expect(
      splitQuoted("Thanks!\n\n> earlier line one\n> earlier line two").quoted,
    ).toBe("> earlier line one\n> earlier line two");
    expect(splitQuoted("No history here.\nFrom: the desk of Dr. Ng")).toEqual({
      newest: "No history here.\nFrom: the desk of Dr. Ng",
      quoted: "",
    });
  });

  it("maps Graph messages; drafts and @removed are ignored; only Outlook https links are kept", () => {
    expect(normalizeGraphMessage({ id: "x", isDraft: true })).toBeNull();
    expect(
      normalizeGraphMessage({ id: "x", "@removed": { reason: "deleted" } }),
    ).toBeNull();
    const m = normalizeGraphMessage({
      id: "AAMk1",
      subject: "Hi",
      from: { emailAddress: { name: "Lab", address: "LAB@X.TEST" } },
      toRecipients: [
        { emailAddress: { name: "Desk", address: "desk@x.test" } },
      ],
      ccRecipients: [],
      receivedDateTime: "2026-12-20T10:00:00Z",
      body: {
        contentType: "html",
        content: "<p>New</p><p>On Mon, Lab wrote:</p><p>old</p>",
      },
      categories: ["Billing", 4],
      hasAttachments: true,
      webLink: "https://outlook.office365.com/owa/?ItemID=AAMk1",
    });
    expect(m).toMatchObject({
      fromAddress: "lab@x.test",
      to: [{ name: "Desk", address: "desk@x.test" }],
      categories: ["Billing"],
      hasAttachments: true,
      bodyNewest: "New",
      bodyQuoted: "On Mon, Lab wrote:\nold",
      bodyWasHtml: true,
    });
    expect(safeWebLink("javascript:alert(1)")).toBeNull();
    expect(safeWebLink("http://outlook.office365.com/x")).toBeNull();
    expect(safeWebLink("https://evil.test/outlook.office365.com")).toBeNull();
    expect(safeWebLink("https://outlook.office.com/mail/id")).toBe(
      "https://outlook.office.com/mail/id",
    );
  });
});

const T1 = "aaaaaaaa-0000-4000-8000-000000000001";
const alice: Account = {
  tid: T1,
  oid: "a11ce000-0000-4000-8000-00000000000a",
  name: "Alice Ng",
  upn: "alice@contoso.test",
};
const desk = "f0f0f0f0-0000-4000-8000-0000000000f0";
const A: Who = { id: "alice@practice.test" };
const B: Who = { id: "admin@practice.test" };
const C: Who = { id: "carol@practice.test" };

let seq = 0;
const msg = (o: Record<string, unknown> = {}) => {
  seq++;
  return {
    id: `AAMk-${seq}`,
    conversationId: `conv-${seq}`,
    internetMessageId: `<m${seq}@x.test>`,
    receivedDateTime: `2026-12-${String(10 + (seq % 12)).padStart(2, "0")}T09:00:00Z`,
    from: {
      emailAddress: { name: `Sender ${seq}`, address: `s${seq}@x.test` },
    },
    toRecipients: [
      { emailAddress: { name: "Desk", address: "desk@contoso.test" } },
    ],
    ccRecipients: [],
    subject: `Subject ${seq}`,
    body: { contentType: "text", content: `Body ${seq} crown` },
    categories: [],
    hasAttachments: false,
    webLink: `https://outlook.office365.com/owa/?ItemID=${seq}`,
    isDraft: false,
    ...o,
  };
};

describe.skipIf(!hasDb)("Inbox synchronization (simulated Graph)", () => {
  let tdb: Awaited<ReturnType<typeof createTestDb>>;
  let ms: Awaited<ReturnType<typeof fakeMicrosoft>>;
  const clock = { t: new Date("2026-12-23T15:00:00Z") };
  const sleeps: number[] = [];
  let d: MsDeps;
  let personal = 0;
  let shared = 0;

  beforeAll(async () => {
    tdb = await createTestDb();
    ms = await fakeMicrosoft();
    clearKeyCache();
    d = {
      db: tdb.db,
      settings: parseMsSettings({
        PUBLIC_URL: "https://tm.test",
        MS_CLIENT_ID: CLIENT_ID,
        MS_CLIENT_SECRET: "test-secret",
        EMAIL_ADMINS: B.id ?? "",
        MS_LOGIN_URL: LOGIN,
        MS_GRAPH_URL: GRAPH,
      }).settings,
      fetch: (u, i) => ms.fetch(u, i),
      now: () => clock.t,
      sleep: async (ms_) => {
        sleeps.push(ms_);
      },
    };
    const f = await startPersonal(d, A);
    await completeCallback(
      d,
      ms.approve(f.url, alice),
      { [f.cookie.name]: f.cookie.value },
      A,
    );
    personal = Number(
      (await tdb.raw(`SELECT id FROM ms_mailboxes WHERE owner = $1`, [A.id]))[0]
        .id,
    );
    const g = await startOrgConsent(d, B);
    await completeCallback(
      d,
      ms.adminConsent(g.url, T1),
      { [g.cookie.name]: g.cookie.value },
      B,
    );
    ms.setUsers(T1, [
      {
        id: desk,
        displayName: "Front Desk",
        mail: "desk@contoso.test",
        userPrincipalName: "desk@contoso.test",
        accountEnabled: true,
      },
      {
        id: alice.oid,
        displayName: "Alice Ng",
        mail: "alice@contoso.test",
        userPrincipalName: alice.upn,
        accountEnabled: true,
      },
    ]);
  }, 120000);
  afterAll(async () => {
    await tdb?.drop();
  });

  it("directory refresh runs as a background job", async () => {
    const r = await mailTick(d, { workerId: "w1" });
    expect(r.queued).toContain("msdir");
    expect(
      await tdb.raw(`SELECT COUNT(*)::int AS n FROM ms_directory_people`),
    ).toEqual([{ n: 2 }]);
    // The same round also polled Alice's (still empty) mailbox; start the import test fresh.
    await tdb.raw(`DELETE FROM ms_mailbox_sync`);
    shared = await addOrgMailbox(d, B, desk);
  });

  it("multi-page delta with restart: checkpoint per page, bounded round, drafts/old mail skipped", async () => {
    ms.setPageSize(3);
    ms.deliver(
      alice.oid,
      msg(),
      msg(),
      msg({ isDraft: true }),
      msg(),
      msg({ receivedDateTime: "2026-10-01T09:00:00Z" }), // older than MAIL_BACKFILL_DAYS
      msg(),
      msg(),
      msg(),
      msg(),
    );
    const r1 = await syncMailbox(d, personal, { maxPages: 1 });
    expect(r1).toMatchObject({ state: "incomplete", pages: 1, stored: 2 });
    const first = ms.mailLog.at(-1) ?? "";
    expect(first).toContain(`${GRAPH}/me/mailFolders/inbox/messages/delta`);
    expect(decodeURIComponent(first)).toContain(
      "receivedDateTime ge 2026-11-23T15:00:00.000Z",
    );
    expect(decodeURIComponent(first)).toMatch(
      /\$select=id,conversationId,internetMessageId,receivedDateTime,from,toRecipients,ccRecipients,subject,body,categories,hasAttachments,webLink,isDraft/,
    );
    const [s1] = await tdb.raw(
      `SELECT state, initial_complete, next_link, delta_link FROM ms_mailbox_sync WHERE mailbox_id = $1`,
      [personal],
    );
    expect(s1).toMatchObject({
      state: "incomplete",
      initial_complete: false,
      delta_link: null,
    });
    expect(String(s1.next_link)).toContain("$skiptoken=");
    // Visible incomplete-import state.
    const st = await emailState(d, A);
    expect(st.mailboxes.find((m) => m.id === personal)).toMatchObject({
      initialComplete: false,
      importState: "incomplete",
    });
    // "Restart": a later round continues from the saved continuation, not from the start.
    const r2 = await syncMailbox(d, personal);
    expect(r2.state).toBe("complete");
    expect(ms.mailLog.at(-r2.pages)).toContain("$skiptoken=");
    expect(await countMessages(d, A)).toBe(7);
    const [s2] = await tdb.raw(
      `SELECT state, initial_complete, next_link, delta_link, messages_imported FROM ms_mailbox_sync WHERE mailbox_id = $1`,
      [personal],
    );
    expect(s2).toMatchObject({
      state: "complete",
      initial_complete: true,
      next_link: null,
      messages_imported: 7,
    });
    const audit = await tdb.raw(
      `SELECT action, status, item_count FROM ms_read_audit WHERE mailbox_id = $1 AND action = 'inbox_delta' ORDER BY id`,
      [personal],
    );
    expect(audit.length).toBe(ms.mailLog.length);
    expect(audit.every((a) => a.status === "ok")).toBe(true);
  });

  it("incremental delta, duplicates and @removed: stored copies kept, nothing duplicated", async () => {
    const keep = (
      await tdb.raw(
        `SELECT graph_id FROM ms_messages WHERE mailbox_id = $1 ORDER BY id LIMIT 1`,
        [personal],
      )
    )[0].graph_id;
    ms.deliver(alice.oid, msg({ subject: "Lab result ready" }), {
      id: keep,
      "@removed": { reason: "deleted" },
    });
    expect(await syncMailbox(d, personal)).toMatchObject({
      state: "complete",
      stored: 1,
    });
    expect(await countMessages(d, A)).toBe(8);
    // The same page served twice (repeated import) deduplicates.
    let dup = 0;
    ms.setMailHook(async (url) => {
      if (url.includes("$deltatoken") && dup++ === 0) {
        const r = await ms.fetch(
          url.replace(/\$deltatoken=\d+/, "$deltatoken=0"),
          {
            headers: {
              authorization: `Bearer ${(await openMailbox(d, personal)).token}`,
            },
          },
        );
        return r;
      }
      return undefined;
    });
    const r = await syncMailbox(d, personal);
    ms.setMailHook(null);
    expect(r.stored).toBe(0);
    expect(await countMessages(d, A)).toBe(8);
    expect(
      await tdb.raw(
        `SELECT COUNT(*)::int AS n FROM ms_messages WHERE graph_id = $1`,
        [keep],
      ),
    ).toEqual([{ n: 1 }]);
  });

  it("HTTP 410 resets the delta position and re-imports with deduplication", async () => {
    let gone = true;
    ms.setMailHook((url) => {
      if (gone && url.includes("$deltatoken")) {
        gone = false;
        return new Response("{}", { status: 410 });
      }
      return undefined;
    });
    expect(await syncMailbox(d, personal)).toMatchObject({ state: "reset" });
    const [s] = await tdb.raw(
      `SELECT state, initial_complete, delta_link, next_link, resets FROM ms_mailbox_sync WHERE mailbox_id = $1`,
      [personal],
    );
    expect(s).toMatchObject({
      state: "importing",
      initial_complete: false,
      delta_link: null,
      next_link: null,
      resets: 1,
    });
    expect(await dueMailboxes(d)).toContain(personal);
    expect(await syncMailbox(d, personal)).toMatchObject({
      state: "complete",
      stored: 0,
    });
    ms.setMailHook(null);
    expect(await countMessages(d, A)).toBe(8);
  });

  it("throttling: short Retry-After is honored and retried; long Retry-After defers the job", async () => {
    let n = 0;
    ms.setMailHook(() =>
      n++ === 0
        ? new Response("{}", { status: 429, headers: { "retry-after": "2" } })
        : undefined,
    );
    sleeps.length = 0;
    expect(await syncMailbox(d, personal)).toMatchObject({ state: "complete" });
    expect(sleeps).toEqual([2000]);
    ms.setMailHook(
      () =>
        new Response("{}", { status: 429, headers: { "retry-after": "120" } }),
    );
    const r = await syncMailbox(d, personal);
    ms.setMailHook(null);
    expect(r).toMatchObject({ state: "throttled", retryAfterSec: 120 });
    clock.t = new Date(clock.t.getTime() + 5 * 60000);
    // Still inside Retry-After? No: 5 min > 120 s, so due again; check the 120 s window instead.
    clock.t = new Date(clock.t.getTime() - 5 * 60000 + 30000);
    expect(await dueMailboxes(d)).not.toContain(personal);
    clock.t = new Date(clock.t.getTime() + 120000);
    expect(await dueMailboxes(d)).toContain(personal);
  });

  it("partial import failure is not claimed complete; other mailboxes keep syncing", async () => {
    ms.deliver(
      desk,
      msg({ subject: "Desk 1" }),
      msg({ subject: "Desk 2" }),
      msg({ subject: "Desk 3" }),
      msg({ subject: "Desk 4" }),
      msg({ subject: "Desk 5" }),
    );
    ms.setMailHook((url) =>
      url.includes(`/users/${desk}`) && url.includes("$skiptoken")
        ? new Response("{}", { status: 500 })
        : undefined,
    );
    const r = await syncMailbox(d, shared);
    expect(r).toMatchObject({ state: "error", stored: 3 });
    const st = await emailState(d, C);
    const m = st.mailboxes.find((x) => x.id === shared);
    expect(m).toMatchObject({
      initialComplete: false,
      importState: "incomplete",
    });
    expect(m?.problem).toMatch(/Graph error/);
    ms.setMailHook(null);
    // One mailbox failing (403) never stops the others in the background lane.
    ms.deliver(alice.oid, msg({ subject: "Still arrives" }));
    ms.setMailHook((url) =>
      url.includes(`/users/${desk}`)
        ? new Response("{}", { status: 403 })
        : undefined,
    );
    clock.t = new Date(clock.t.getTime() + 10 * 60000);
    const t = await mailTick(d, { workerId: "w2" });
    ms.setMailHook(null);
    expect(t.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          office: String(shared),
          result: expect.objectContaining({ state: "error" }),
        }),
        expect.objectContaining({
          office: String(personal),
          result: expect.objectContaining({ state: "complete", stored: 1 }),
        }),
      ]),
    );
    // Recovery completes the shared import.
    expect(await syncMailbox(d, shared)).toMatchObject({ state: "complete" });
    expect((await listEmails(d, C, { mailboxId: shared }))?.total).toBe(5);
  });

  it("Check now queues coalesced background work with mailbox permissions", async () => {
    const a = await requestMailboxCheck(d, A, personal);
    const b = await requestMailboxCheck(d, A, personal);
    expect(a).toEqual({ queued: true, coalesced: false });
    expect(b).toEqual({ queued: true, coalesced: true });
    await expect(requestMailboxCheck(d, C, personal)).rejects.toThrow(
      /only check your own/,
    );
    await expect(requestMailboxCheck(d, C, shared)).rejects.toThrow(
      /Only email administrators/,
    );
    const jobs = await tdb.raw(
      `SELECT COUNT(*)::int AS n FROM jobs WHERE kind = 'mail' AND office = $1 AND status IN ('queued','running')`,
      [String(personal)],
    );
    expect(jobs).toEqual([{ n: 1 }]);
  });

  it("visibility across state, list, search, count and detail; zero Graph requests on page reads", async () => {
    // Alice's own account also chosen as a shared mailbox: same Graph IDs, separate per-mailbox rows.
    const orgAlice = await addOrgMailbox(d, B, alice.oid);
    expect(await syncMailbox(d, orgAlice)).toMatchObject({ state: "complete" });
    const ids = await tdb.raw(
      `SELECT mailbox_id, COUNT(*)::int AS n FROM ms_messages WHERE subject = 'Lab result ready' GROUP BY mailbox_id ORDER BY mailbox_id`,
    );
    expect(ids.map((r) => Number(r.mailbox_id))).toEqual(
      [personal, orgAlice].sort((x, y) => x - y),
    );
    await removeOrgMailbox(d, B, orgAlice);
    const [priv] = await tdb.raw(
      `SELECT id FROM ms_messages WHERE mailbox_id = $1 AND subject = 'Lab result ready'`,
      [personal],
    );
    const before = { ...ms.calls };
    // Owner.
    const sa = await emailState(d, A);
    expect(sa.mailboxes.map((m) => m.id).sort()).toEqual(
      [personal, shared].sort((x, y) => x - y),
    );
    expect(
      (await listEmails(d, A, { q: "lab ready" }))?.rows.map((r) => r.subject),
    ).toEqual(["Lab result ready"]);
    expect((await listEmails(d, A, { q: "lab missingword" }))?.total).toBe(0);
    expect((await getEmail(d, A, Number(priv.id)))?.subject).toBe(
      "Lab result ready",
    );
    // Administrator who is not the owner, and an ordinary user: shared only.
    for (const w of [B, C]) {
      const s = await emailState(d, w);
      expect(s.mailboxes.map((m) => m.id)).toEqual([shared]);
      expect(
        (await listEmails(d, w, {}))?.rows.every((r) => r.mailboxId === shared),
      ).toBe(true);
      expect((await listEmails(d, w, { q: "lab" }))?.total).toBe(0);
      expect(await listEmails(d, w, { mailboxId: personal })).toBeNull();
      expect(await getEmail(d, w, Number(priv.id))).toBeNull();
      expect(await getEmail(d, w, 99999999)).toBeNull();
      expect(await searchMessages(d, w, "lab")).toEqual([]);
      expect(await countMessages(d, w)).toBe(5);
    }
    expect(await emailState(d, { id: null })).toMatchObject({
      mailboxes: [],
      total: 0,
    });
    // None of the page reads contacted Microsoft.
    expect(ms.calls).toEqual(before);
    const detail = await getEmail(
      d,
      C,
      Number((await listEmails(d, C, {}))?.rows[0].id),
    );
    expect(detail).toMatchObject({
      webLink: expect.stringMatching(/^https:\/\/outlook\.office365\.com\//),
    });
    expect(ms.calls).toEqual(before);
  });

  it("gateway refuses foreign continuation links and removed mailboxes before any request", async () => {
    const ctx = await openMailbox(d, shared);
    const ok = `${GRAPH}/users/${desk}/mailFolders('AAMkADinboxFolderId0001')/messages/delta?$skiptoken=1`;
    expect(validContinuation(d, ctx, ok)).toBe(true);
    for (const bad of [
      `https://evil.test/v1.0/users/${desk}/mailFolders/inbox/messages/delta`,
      `${GRAPH}/users/${alice.oid}/mailFolders/inbox/messages/delta`,
      `${GRAPH}/users/${desk}/mailFolders/sentitems/messages/delta`,
      `${GRAPH}/users/${desk}/messages`,
      `${GRAPH}/me/mailFolders/inbox/messages/delta`,
    ])
      expect(validContinuation(d, ctx, bad), bad).toBe(false);
    const n = ms.calls.mail;
    await expect(
      mailRead(
        d,
        ctx,
        "inbox_delta",
        `${GRAPH}/users/${alice.oid}/mailFolders/inbox/messages/delta`,
      ),
    ).rejects.toThrow(/outside this mailbox/);
    expect(ms.calls.mail).toBe(n);
    // Removal during a job: the page fetched after removal is not stored.
    ms.deliver(desk, msg({ subject: "After removal" }));
    ms.setMailHook(async () => {
      await tdb.raw(
        `UPDATE ms_mailboxes SET status = 'removed' WHERE id = $1`,
        [shared],
      );
      return undefined;
    });
    expect(await syncMailbox(d, shared)).toMatchObject({
      state: "unavailable",
      stored: 0,
    });
    ms.setMailHook(null);
    expect(
      await tdb.raw(
        `SELECT COUNT(*)::int AS n FROM ms_messages WHERE subject = 'After removal'`,
      ),
    ).toEqual([{ n: 0 }]);
    const m = ms.calls.mail;
    expect(await syncMailbox(d, shared)).toMatchObject({
      state: "unavailable",
    });
    expect(ms.calls.mail).toBe(m);
    expect(await dueMailboxes(d)).not.toContain(shared);
  });

  it("revoked personal authorization: Reconnect required, no further mail requests", async () => {
    ms.revokeAll();
    expect(await syncMailbox(d, personal)).toMatchObject({
      state: "reconnect",
    });
    expect(
      (
        await tdb.raw(`SELECT status FROM ms_mailboxes WHERE id = $1`, [
          personal,
        ])
      )[0].status,
    ).toBe("reconnect_required");
    const n = ms.calls.mail;
    const r = ms.calls.refresh;
    clock.t = new Date(clock.t.getTime() + 3600000);
    await mailTick(d, { workerId: "w3" });
    expect(ms.calls.mail).toBe(n);
    expect(ms.calls.refresh).toBe(r);
    // The owner still sees previously stored private copies; the state explains the problem.
    expect(await countMessages(d, A)).toBeGreaterThan(0);
    expect(
      (await emailState(d, A)).mailboxes.find((m) => m.id === personal)
        ?.problem,
    ).toMatch(/Reconnect required/);
    await expect(requestMailboxCheck(d, A, personal)).rejects.toThrow(
      /reconnected first/,
    );
  });

  it("no credentials: the lane does nothing", async () => {
    const off: MsDeps = { ...d, settings: parseMsSettings({}).settings };
    expect(await mailTick(off, { workerId: "w4" })).toEqual({
      skipped: "not configured",
    });
    expect(refreshDirectory).toBeTypeOf("function");
  });
});
