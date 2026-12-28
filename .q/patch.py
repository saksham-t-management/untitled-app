def sub(path,pairs):
    t=open(path).read()
    for a,b in pairs:
        assert t.count(a)==1,(path,t.count(a),a[:90])
        t=t.replace(a,b)
    open(path,'w').write(t)
sub('src/server/od/endpoints.ts',[("/** Failure of these makes a snapshot unusable. */","""/**
 * Row caps for tables larger than the ordinary cap, about 1.5 times the largest
 * office counted on 2026-12-28. Benefits (up to 370,000 rows) are complete only
 * for smaller offices. Security logs (millions of rows, newest first, no date
 * filter) keep the ordinary cap. Reaching a cap is always recorded as a gap.
 */
export const RESOURCE_CAPS: Readonly<Record<string, number>> = {
  insplans: 30_000,
  inssubs: 60_000,
  benefits: 50_000,
  fees: 100_000,
  recalls: 100_000,
  treatplans: 75_000,
  commlogs: 60_000,
  statements: 150_000,
  labcases: 20_000,
};

/** Failure of these makes a snapshot unusable. */""")])
sub('src/server/sync/store.ts',[
("""    async referencedPatientsMissing(
      gen: number,
      limit: number,
    ): Promise<number[]> {""","""    async referencedPatientsMissing(
      gen: number,
      limit: number,
      except: number[] = [],
    ): Promise<number[]> {"""),
("""            AND p.resource = 'patients' AND p.pat_num = x.pat_num)
        ORDER BY 1 LIMIT ${limit}`);
      return rowsOf<{ p: string | number }>(r).map((x) => Number(x.p));
    },

    /** Keep the live""","""            AND p.resource = 'patients' AND p.pat_num = x.pat_num)
          AND NOT (x.pat_num = ANY(string_to_array(${except.join(",")}, ',')::bigint[]))
        ORDER BY 1 LIMIT ${limit}`);
      return rowsOf<{ p: string | number }>(r).map((x) => Number(x.p));
    },

    /** Keep the live"""),
])
sub('src/lib/resources.ts',[("""  const m = /^(\\d{4})-(\\d{2})-(\\d{2})/.exec(v.trim());
""","""  // Security logs come as "7/6/2023 11:48:55 AM"; everything else is ISO.
  const us = /^(\\d{1,2})\\/(\\d{1,2})\\/(\\d{4})\\b/.exec(v.trim());
  const text = us
    ? `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`
    : v.trim();
  const m = /^(\\d{4})-(\\d{2})-(\\d{2})/.exec(text);
""")])
e='src/server/sync/engine.ts'
sub(e,[
("  PATIENT_HISTORY,\n","  PATIENT_HISTORY,\n  RESOURCE_CAPS,\n"),
("  /** Whole history for one patient; throws if any page fails. */","""  /**
   * Patient numbers from a read-only query, or null when this office's key or
   * version does not answer it; callers then fall back to a wider read.
   */
  async function patientList(query: string): Promise<number[] | null> {
    const out: number[] = [];
    try {
      for (let page = 0; page < 1000; page++) {
        const rows = await client.shortQuery(query, out.length);
        for (const r of rows) out.push(Number(r.PatNum));
        if (rows.length < 100)
          return out.every((n) => Number.isInteger(n)) ? out : null;
      }
      return null;
    } catch (e) {
      if (mustStop(e)) throw e;
      return null;
    }
  }

  /**
   * Communications changed since `since`. Before Open Dental 25.1.13 they can
   * only be read per patient, so the patients who have any are listed first.
   */
  async function commlogs(since: string) {
    const resource = "commlogs";
    const window = { from: since.slice(0, 10), to: null };
    const done = (rows: number, how: string) =>
      findings.push({
        code: "commlog_window",
        severity: "info",
        resource,
        count: rows,
        detail: `Communications changed since ${since.slice(0, 10)}, read ${how}. Older ones are not in this snapshot.`,
      });
    const r = await sweep(
      resource,
      OD_PATHS.commlogs,
      { DateTStamp: since },
      Math.max(settings.resourceCap, RESOURCE_CAPS.commlogs),
      undefined,
      window,
      { deferBadRequest: true },
    );
    if (r.ok) {
      done(r.rows, "for the whole practice");
      return r;
    }
    if (r.error?.kind !== "bad_request") return r;
    const pats =
      badRequestCause(r.error.detail, "DateTStamp") === "patient_required"
        ? await patientList(
            `SELECT DISTINCT PatNum FROM commlog WHERE DateTStamp >= '${since}' AND PatNum > 0 ORDER BY PatNum`,
          )
        : null;
    if (!pats) {
      await recordFailed(resource, r.error, window);
      return r;
    }
    const startedAt = new Date();
    const saved = progress?.done.get(resource);
    let failed = pats.filter((p) => !saved?.has(p));
    for (const last of [false, true]) {
      const again: number[] = [];
      await pool(
        failed,
        settings.odConcurrency,
        async (p) => {
          try {
            const raw = await collectAll(
              OD_PATHS.commlogs,
              { PatNum: p },
              100,
            );
            const rows = raw.filter(
              (x) =>
                String(x.DateTStamp ?? x.CommDateTime ?? "").replace(
                  "T",
                  " ",
                ) >= since,
            );
            await store.replacePatient(
              gen,
              office,
              p,
              { commlogs: prepareRows(resource, rows).rows },
              resource,
            );
          } catch (e) {
            if (mustStop(e)) throw e;
            // A deleted patient has nothing to read.
            if (!isDeletedPatient(e)) again.push(p);
          }
        },
        ctx.signal,
      );
      failed = again;
      if (!failed.length || last) break;
      await (ctx.sleep ?? ((ms) => new Promise((x) => setTimeout(x, ms))))(
        settings.retryDelaySec * 1000,
      );
    }
    known.add(resource);
    const rows = (await store.counts(gen)).commlogs ?? 0;
    await store.recordPull({
      generationId: gen,
      office,
      resource,
      status: failed.length ? "partial" : "ok",
      rows,
      pages: pats.length,
      rangeFrom: window.from,
      rangeTo: null,
      startedAt,
      error: failed.length
        ? `${failed.length} of ${pats.length} patients could not be read`
        : undefined,
    });
    if (failed.length)
      findings.push({
        code: "patient_history_dropped",
        severity: "gap",
        resource,
        resources: [resource],
        count: failed.length,
        detail: `${failed.length} patient commlogs histories could not be retrieved after retry; they will be retried on the next pull.`,
        sample: failed.slice(0, 20),
        targets: failed,
      });
    done(rows, `patient by patient for the ${pats.length} patients who have any`);
    return { ok: true, truncated: false, rows };
  }

  /** One reference table, or the recent communications. */
  const globalResource = (res: string, now: Date) =>
    res === "commlogs"
      ? commlogs(odDateTime(daysAgo(now, settings.paymentWindowDays), ctx.tz))
      : sweep(
          res,
          `/${res}`,
          {},
          Math.max(settings.resourceCap, RESOURCE_CAPS[res] ?? 0),
        );

  /** Whole history for one patient; throws if any page fails. */"""),
("const num = (v: unknown) => {","""/** Open Dental's definite answer that a patient was deleted: not a failed read. */
const isDeletedPatient = (e: unknown) =>
  e instanceof OdError &&
  e.kind === "bad_request" &&
  /patient has been deleted/i.test(e.detail);

const num = (v: unknown) => {"""),
("""    const skip = new Set(skipped);
    const targets = all.filter((p) => !skip.has(p));""","""    const skip = new Set(skipped);
    // Asking who has adjustments replaces one empty reply per patient without any.
    const having = await step("adjustment_patients", () =>
      patientList(
        "SELECT DISTINCT PatNum FROM adjustment WHERE PatNum > 0 ORDER BY PatNum",
      ),
    );
    const has = having && new Set(having);
    const targets = all.filter((p) => !skip.has(p) && (!has || has.has(p)));"""),
("  async function repairAndCheck(extraRefs: number[] = []): Promise<number[]> {","""  async function repairAndCheck(
    extraRefs: number[] = [],
    /** Known to be deleted in Open Dental; not asked for again. */
    knownDeleted: number[] = [],
  ): Promise<number[]> {"""),
("""    const refs = [
      ...new Set([
        ...(await store.referencedPatientsMissing(gen, settings.repairMax)),
        ...extraRefs,
      ]),
    ];
    const lookupFailed: number[] = [];""","""    const referenced = await store.referencedPatientsMissing(
      gen,
      settings.repairMax + 1,
      knownDeleted,
    );
    if (referenced.length > settings.repairMax) {
      referenced.length = settings.repairMax;
      findings.push({
        code: "referenced_patients_unchecked",
        severity: "gap",
        resource: "patients",
        detail: `More than ${settings.repairMax} referenced patients are missing (SYNC_REPAIR_MAX); the rest are looked up by the next pulls.`,
      });
    }
    const deleted = new Set(knownDeleted);
    const refs = [
      ...new Set([...referenced, ...extraRefs.filter((p) => !deleted.has(p))]),
    ];
    const lookupFailed: number[] = [];"""),
("""        if (mustStop(e)) throw e;
        firstFail.push(p);""","""        if (mustStop(e)) throw e;
        if (isDeletedPatient(e)) deleted.add(p);
        else firstFail.push(p);"""),
("""          if (mustStop(e)) throw e;
          lookupFailed.push(p);""","""          if (mustStop(e)) throw e;
          if (isDeletedPatient(e)) deleted.add(p);
          else lookupFailed.push(p);"""),
("""    if (lookupFailed.length)
      findings.push({
        code: "patient_lookup_failed",""","""    if (deleted.size) {
      const targets = [...deleted].sort((a, b) => a - b);
      findings.push({
        code: "patient_deleted",
        severity: "info",
        resource: "patients",
        count: targets.length,
        detail:
          "Open Dental confirmed that these referenced patients were deleted there; only records mentioning them remain.",
        sample: targets.slice(0, 20),
        targets,
      });
    }
    if (lookupFailed.length)
      findings.push({
        code: "patient_lookup_failed","""),
("    repairAndCheck,\n    enforce","    repairAndCheck,\n    globalResource,\n    enforce"),
("          const x = await run.sweep(res, `/${res}`, {}, settings.resourceCap);","          const x = await run.globalResource(res, now);"),
("""        const r = await run.sweep(
          f.resource,
          `/${f.resource}`,
          {},
          settings.resourceCap,
        );""","""        const r = await run.globalResource(
          f.resource,
          (ctx.now ?? (() => new Date()))(),
        );"""),
("    const lookupDrops = await run.repairAndCheck(inheritedLookups);","""    const lookupDrops = await run.repairAndCheck(
      inheritedLookups,
      parent.findings
        .filter((f) => f.code === "patient_deleted")
        .flatMap((f) => f.targets ?? []),
    );"""),
("""    // The live snapshot was accepted with these missing (patients deleted in Open
    // Dental stay missing); against a few changed patients they would always reject.
    const accepted = new Set(inheritedLookups);
    const dropped = new Set([
      ...hist.dropped,
      ...retriedDrops,
      ...lookupDrops.filter((p) => !accepted.has(p)),
    ]);
    run.enforceDropPolicy(dropped.size, attempted);""","""    const dropped = new Set([...hist.dropped, ...retriedDrops, ...lookupDrops]);
    run.enforceDropPolicy(dropped.size, attempted + inheritedLookups.length);"""),
("""  "patient_lookup_failed",
  "incremental_scope",""","""  "patient_lookup_failed",
  "patient_deleted",
  "referenced_patients_unchecked",
  "incremental_scope","""),
])
t=open('src/server/sync/__tests__/resume.test.ts').read()
a=t.index('    it("patients already accepted as deleted'); b=t.index('    it("a worker that lost its job cannot')
t=t[:a]+'''    it("confirmed deleted patients are recorded, not counted as dropped; real failures still reject", async () => {
      const data = practice();
      const claim = (n: number, edited: string) => ({
        ClaimNum: 4000 + n,
        PatNum: 9000 + n,
        DateService: "2026-12-12",
        SecDateTEdit: edited,
      });
      for (let n = 0; n < 3; n++)
        data.claims.push(claim(n, "2026-12-12 10:00:00"));
      const answers: Partial<FakeOptions> = {
        fail: (q) =>
          /^\\/patients\\/900[0-2]$/.test(q.path)
            ? Response.json("Patient has been deleted.", { status: 400 })
            : /^\\/patients\\/9/.test(q.path)
              ? new Response("x", { status: 500 })
              : undefined,
      };
      const go = () =>
        rig("deleted", data, undefined, answers, { dropMin: 1, dropPct: 2 });
      const recorded = expect.objectContaining({
        code: "patient_deleted",
        severity: "info",
        targets: [9000, 9001, 9002],
      });
      const full = await runFullSync(go().ctx);
      expect(full.status).toBe("published");
      expect(full.findings).toContainEqual(recorded);
      const quick = go();
      const res = await runIncrementalSync(quick.ctx);
      expect(res.status).toBe("published");
      expect(res.findings).toContainEqual(recorded);
      expect(quick.f.log.some((l) => /^\\/patients\\/9/.test(l.path))).toBe(false);
      for (let n = 3; n < 6; n++)
        data.claims.push(claim(n, "2099-01-01 00:00:00"));
      expect((await runIncrementalSync(go().ctx)).status).toBe("rejected");
    });

    it("lists who has adjustments, and reads communications by window or by patient", async () => {
      const log = (n: number, pat: number, at: string) => ({
        CommlogNum: n,
        PatNum: pat,
        CommDateTime: at,
        DateTStamp: at,
      });
      for (const old of [false, true]) {
        const office = old ? "comm-old" : "comm-new";
        const data = practice();
        data.commlogs = [
          log(1, 3, "2026-12-01 10:00:00"),
          log(2, 40, "2026-12-02 10:00:00"),
          log(3, 40, "2020-01-01 10:00:00"),
        ];
        const queries: string[] = [];
        const { ctx, f } = rig(office, data, undefined, {
          fail: (q) =>
            old && q.path === "/commlogs" && !q.params.has("PatNum")
              ? Response.json("PatNum is required.", { status: 400 })
              : undefined,
        });
        const get = ctx.client.shortQuery.bind(ctx.client);
        void get;
        ctx.client.shortQuery = async (query) => {
          queries.push(query);
          return (query.includes("FROM adjustment") ? [12, 220] : [3, 40]).map(
            (PatNum) => ({ PatNum }),
          );
        };
        const res = await runFullSync(ctx);
        expect(res.status).toBe("published");
        const keys = (resource: string) =>
          t
            .raw(
              `SELECT record_key k FROM od_records WHERE generation_id = $1 AND resource = $2 ORDER BY 1`,
              [res.generationId, resource],
            )
            .then((r) => r.map((x) => x.k));
        expect(await keys("commlogs"), office).toEqual(["1", "2"]);
        expect(await keys("adjustments")).toEqual(["700", "750"]);
        expect(
          f.log
            .filter((l) => l.path === "/adjustments")
            .map((l) => l.params.get("PatNum")),
        ).toEqual(["12", "220"]);
        expect(queries).toHaveLength(old ? 2 : 1);
      }
    });

'''.replace('''        const get = ctx.client.shortQuery.bind(ctx.client);
        void get;
''','')+t[b:]
t=t.replace('import { createSyncStore, type','import { toDate } from "@/lib/resources";\nimport { createSyncStore, type',1)
t=t.replace('describe.skipIf(!hasDb)(','''it("indexes security-log dates, which are not ISO", () => {
  expect(toDate("7/6/2023 11:48:55 AM")).toBe("2023-07-06");
  expect(toDate("13/40/2023 1:00:00 AM")).toBeNull();
  expect(toDate("2026-12-28 01:00:00")).toBe("2026-12-28");
});

describe.skipIf(!hasDb)(''',1)
open('src/server/sync/__tests__/resume.test.ts','w').write(t)
