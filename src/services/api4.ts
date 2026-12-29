/**
 * Stage 4 HTTP API: Daily SnapShot, payroll, playbooks and data checks.
 * Every handler applies the shared viewer/domain/config checks; mutations
 * also require write access. Page reads use stored data and saved artifacts.
 */
import { databaseProblem, logMessage, safeMessage } from "@/server/db/problem";
import { createServerOnlyFn } from "@tanstack/react-start";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

const dbFailure = (e: unknown) => {
  console.error("[api4]", logMessage(e));
  const db = databaseProblem(e);
  if (db)
    return json(500, {
      error: "Database unavailable; this is not the same as having no data.",
      ref: db.ref,
    });
  return json(500, { error: safeMessage(e).slice(0, 300) });
};

/** Viewer check for every request; write access for mutations. */
const guard = createServerOnlyFn(async (request: Request, write: boolean) => {
  const { resolveViewer } = await import("@/server/core");
  const v = await resolveViewer(request.headers);
  if (!v.ok)
    return { res: json(v.status, { error: v.error, code: v.code }) } as const;
  if (write) {
    try {
      const { requireAppAccess } = await import("@/server/protectedServerFn");
      await requireAppAccess("write");
    } catch (e) {
      return {
        res: json(403, {
          error: (e as Error).message || "Write access required.",
        }),
      } as const;
    }
  }
  return { viewer: v } as const;
});

const body = async (request: Request): Promise<Record<string, unknown>> => {
  try {
    const t = await request.text();
    return t ? (JSON.parse(t) as Record<string, unknown>) : {};
  } catch {
    throw new Error("Request body must be JSON.");
  }
};

const ctx = createServerOnlyFn(async () => {
  const { getOpsDeps } = await import("@/server/sync/runtime");
  const { practiceToday } = await import("@/lib/dates");
  const deps = await getOpsDeps();
  const now = new Date();
  return { deps, now, today: practiceToday(now, deps.tz) };
});

const isDate = (s: string | null): s is string =>
  !!s &&
  /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const wantsLive = (u: URL) =>
  /^(1|true|yes)$/i.test(u.searchParams.get("live") ?? "");

// ---------- Daily SnapShot ----------

const sheetFor = createServerOnlyFn(async (request: Request) => {
  const url = new URL(request.url);
  const c = await ctx();
  const date = url.searchParams.get("date") || c.today;
  if (!isDate(date))
    return { error: json(400, { error: "date must be YYYY-MM-DD" }) } as const;
  if (date > c.today)
    return { error: json(400, { error: "date is in the future" }) } as const;
  const { getSheet } = await import("@/server/stage4/snapshot");
  const sheet = await getSheet({
    db: c.deps.db,
    date,
    today: c.today,
    tz: c.deps.tz,
    offices: c.deps.offices,
    rs: c.deps.report,
    live: wantsLive(url),
    now: c.now,
    page: true,
  });
  return { sheet, c } as const;
});

export const handleDailySnapshot = createServerOnlyFn(
  async (request: Request) => {
    const g = await guard(request, false);
    if ("res" in g) return g.res;
    try {
      const r = await sheetFor(request);
      if ("error" in r) return r.error;
      const { readCutoff } = await import("@/server/stage4/cutoff");
      return json(200, {
        sheet: r.sheet,
        today: r.c.today,
        cutoff: await readCutoff(r.c.deps.db, r.sheet.date),
      });
    } catch (e) {
      return dbFailure(e);
    }
  },
);

export const handleDailySnapshotPdf = createServerOnlyFn(
  async (request: Request) => {
    const g = await guard(request, false);
    if ("res" in g) return g.res;
    try {
      const r = await sheetFor(request);
      if ("error" in r) return r.error;
      const { renderSnapshotPdf } = await import("@/server/stage4/snapshotPdf");
      const pdf = renderSnapshotPdf(r.sheet);
      return new Response(pdf.bytes as unknown as BodyInit, {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-disposition": `attachment; filename="daily-snapshot-${r.sheet.date}${r.sheet.mode === "saved" ? "" : "-current"}.pdf"`,
          "cache-control": "no-store",
        },
      });
    } catch (e) {
      return dbFailure(e);
    }
  },
);

export const handleSnapshotSettings = createServerOnlyFn(
  async (request: Request) => {
    const write = request.method === "PUT";
    const g = await guard(request, write);
    if ("res" in g) return g.res;
    try {
      const c = await ctx();
      const { readSnapshotSettings, writeSetting } = await import(
        "@/server/stage4/snapshot"
      );
      const { validateSnapshotSettings } = await import(
        "@/lib/stage4/snapshot"
      );
      if (write) {
        let v: ReturnType<typeof validateSnapshotSettings>;
        try {
          v = validateSnapshotSettings(await body(request));
        } catch (e) {
          return json(400, { error: (e as Error).message });
        }
        await writeSetting(c.deps.db, "snapshot.settings", v, g.viewer.email);
        const { audit } = await import("@/server/core");
        await audit("snapshot_settings_updated", {
          email: g.viewer.email,
          headers: request.headers,
        });
      }
      const { sql } = await import("drizzle-orm");
      const cut = await c.deps.db.execute(
        sql`SELECT report_date, cutoff_at, prep_start_at, state, attempts, artifact_id, updated_at FROM snapshot_cutoffs ORDER BY report_date DESC LIMIT 10`,
      );
      return json(200, {
        settings: await readSnapshotSettings(c.deps.db),
        timing: {
          prepHours: c.deps.s4.prepHours,
          prepRetryMinutes: c.deps.s4.prepRetryMin,
          prepMaxWaitMinutes: c.deps.s4.prepMaxWaitMin,
          cutoffRetryMinutes: c.deps.s4.cutoffRetryMin,
          cutoffRetryWindowMinutes: c.deps.s4.cutoffRetryWindowMin,
          newPatientsCurrentMinutes: c.deps.s4.npCurrentMin,
          scheduledProductionMinutes: c.deps.s4.schedProdMin,
          priorYearCacheDays: c.deps.s4.priorYearCacheDays,
        },
        cutoffs: (cut as unknown as { rows?: unknown[] }).rows ?? cut,
        timezone: c.deps.tz,
      });
    } catch (e) {
      return dbFailure(e);
    }
  },
);

// ---------- Payroll ----------

export const handlePayrollPeriods = createServerOnlyFn(
  async (request: Request) => {
    const g = await guard(request, false);
    if ("res" in g) return g.res;
    try {
      const c = await ctx();
      const { listPeriods, readPayrollSettings } = await import(
        "@/server/stage4/payroll"
      );
      return json(
        200,
        await listPeriods(
          c.deps.db,
          await readPayrollSettings(c.deps.db),
          c.now,
          c.deps.tz,
          c.deps.s4.freezeLateDays,
        ),
      );
    } catch (e) {
      return dbFailure(e);
    }
  },
);

export const handlePayrollSettings = createServerOnlyFn(
  async (request: Request) => {
    const write = request.method === "PUT";
    const g = await guard(request, write);
    if ("res" in g) return g.res;
    try {
      const c = await ctx();
      const { readPayrollSettings } = await import("@/server/stage4/payroll");
      if (write) {
        const { validatePayrollSettings } = await import(
          "@/lib/stage4/payroll"
        );
        const { writeSetting } = await import("@/server/stage4/snapshot");
        let v: ReturnType<typeof validatePayrollSettings>;
        try {
          v = validatePayrollSettings(await body(request));
        } catch (e) {
          return json(400, { error: (e as Error).message });
        }
        // Existing frozen artifacts are never touched by a calendar change.
        await writeSetting(c.deps.db, "payroll.settings", v, g.viewer.email);
        const { audit } = await import("@/server/core");
        await audit("payroll_settings_updated", {
          email: g.viewer.email,
          headers: request.headers,
        });
      }
      return json(200, { settings: await readPayrollSettings(c.deps.db) });
    } catch (e) {
      return dbFailure(e);
    }
  },
);

const payrollFor = createServerOnlyFn(async (url: URL) => {
  const c = await ctx();
  const { parsePayrollPeriod, buildPayrollReport, readFrozenPayroll } =
    await import("@/server/stage4/payroll");
  const { payrollDeltas } = await import("@/lib/stage4/payroll");
  const period = parsePayrollPeriod(url.searchParams);
  if ("error" in period)
    return { error: json(400, { error: period.error }) } as const;
  const frozen = await readFrozenPayroll(c.deps.db, period.key);
  const wantFrozen = url.searchParams.get("source") === "frozen";
  if (wantFrozen && !frozen)
    return {
      error: json(404, { error: "This period has not been frozen." }),
    } as const;
  const current =
    wantFrozen && url.searchParams.get("compare") !== "1"
      ? null
      : await buildPayrollReport({
          db: c.deps.db,
          offices: c.deps.offices,
          period,
          today: c.today,
          rs: c.deps.report,
          tz: c.deps.tz,
          now: c.now,
        });
  const report = wantFrozen
    ? (frozen as NonNullable<typeof frozen>)
    : (current as NonNullable<typeof current>);
  const compare =
    url.searchParams.get("compare") === "1" && frozen && current
      ? payrollDeltas(current, frozen)
      : null;
  const provRaw = url.searchParams.get("providers");
  const providers = provRaw
    ? new Set(
        provRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : undefined;
  return {
    report,
    frozenAvailable: !!frozen,
    compare,
    providers,
    view: url.searchParams.get("view"),
  } as const;
});

export const handlePayrollReport = createServerOnlyFn(
  async (request: Request) => {
    const g = await guard(request, false);
    if ("res" in g) return g.res;
    try {
      const r = await payrollFor(new URL(request.url));
      if ("error" in r) return r.error;
      const report = r.providers
        ? {
            ...r.report,
            offices: r.report.offices.map((o) => ({
              ...o,
              rows: o.rows.filter((x) =>
                r.providers?.has(`${o.slug}:${x.provNum}`),
              ),
            })),
          }
        : r.report;
      if (r.view !== "days" || !report.dailyAllowed)
        for (const o of report.offices) o.daily = null;
      return json(200, {
        report,
        frozenAvailable: r.frozenAvailable,
        compare: r.compare,
        dailyNotice: report.dailyAllowed
          ? null
          : "Daily detail and days worked are limited to ranges of 92 days or less.",
      });
    } catch (e) {
      return dbFailure(e);
    }
  },
);

export const handlePayrollCsv = createServerOnlyFn(async (request: Request) => {
  const g = await guard(request, false);
  if ("res" in g) return g.res;
  try {
    const r = await payrollFor(new URL(request.url));
    if ("error" in r) return r.error;
    const { payrollDailyCsv, payrollSummaryCsv } = await import(
      "@/lib/stage4/payroll"
    );
    if (r.view === "days" && !r.report.dailyAllowed)
      return json(400, {
        error: "Daily detail is limited to ranges of 92 days or less.",
      });
    const csv =
      r.view === "days"
        ? payrollDailyCsv(r.report, r.providers)
        : payrollSummaryCsv(r.report, r.providers);
    return new Response(csv, {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="payroll-${r.report.period.from}-${r.report.period.to}-${r.view === "days" ? "daily" : "summary"}-${r.report.source}.csv"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    return dbFailure(e);
  }
});

export const handlePayrollFreeze = createServerOnlyFn(
  async (request: Request) => {
    const g = await guard(request, true);
    if ("res" in g) return g.res;
    try {
      const c = await ctx();
      const b = await body(request).catch(
        () => ({}) as Record<string, unknown>,
      );
      const q = new URLSearchParams(new URL(request.url).search);
      for (const k of ["kind", "key", "from", "to"])
        if (typeof b[k] === "string" && !q.has(k)) q.set(k, b[k] as string);
      const {
        parsePayrollPeriod,
        freezeEligibility,
        freezePeriod,
        readPayrollSettings,
        staleOffices,
      } = await import("@/server/stage4/payroll");
      const period = parsePayrollPeriod(q);
      if ("error" in period) return json(400, { error: period.error });
      const s = await readPayrollSettings(c.deps.db);
      const el = await freezeEligibility(
        c.deps.db,
        period,
        s,
        c.now,
        c.deps.tz,
      );
      if (!el.ok) return json(409, { error: el.reason });
      const stale = await staleOffices(
        c.deps.db,
        c.deps.offices,
        period,
        c.deps.tz,
        c.deps.report,
      );
      const res = await freezePeriod({
        db: c.deps.db,
        offices: c.deps.offices,
        period,
        today: c.today,
        rs: c.deps.report,
        tz: c.deps.tz,
        manual: true,
        late: el.late,
        by: g.viewer.email,
        jobRef: null,
        stale,
        now: c.now,
      });
      if (!res.inserted)
        return json(409, { error: "This period is already frozen." });
      const { audit } = await import("@/server/core");
      await audit("payroll_freeze_manual", {
        email: g.viewer.email,
        headers: request.headers,
        detail: { period: period.key, late: String(el.late) },
      });
      return json(201, {
        frozen: true,
        artifactId: res.id,
        late: el.late,
        label: el.late ? "Manual late capture" : "Manual capture",
        staleOffices: stale,
      });
    } catch (e) {
      return dbFailure(e);
    }
  },
);

// ---------- Playbooks ----------

export const handlePlaybookMetrics = createServerOnlyFn(
  async (request: Request) => {
    const g = await guard(request, false);
    if ("res" in g) return g.res;
    const { METRICS } = await import("@/lib/stage4/playbooks");
    return json(200, { metrics: METRICS });
  },
);

const publicPlaybook = (p: Record<string, unknown>) => p;

export const handlePlaybooks = createServerOnlyFn(async (request: Request) => {
  const write = request.method === "POST";
  const g = await guard(request, write);
  if ("res" in g) return g.res;
  try {
    const c = await ctx();
    const pb = await import("@/server/stage4/playbooks");
    if (write) {
      if (!g.viewer.email)
        return json(403, {
          error: "Creating a schedule requires a signed-in account email.",
        });
      const { validatePlaybook } = await import("@/lib/stage4/playbooks");
      let v: ReturnType<typeof validatePlaybook>;
      try {
        v = validatePlaybook(await body(request), {
          creator: g.viewer.email,
          officeSlugs: c.deps.offices.map((o) => o.slug),
        });
      } catch (e) {
        return json(400, { error: (e as Error).message });
      }
      const row = await pb.createPlaybook(
        c.deps.db,
        v,
        g.viewer.email,
        c.now,
        c.deps.tz,
      );
      const { audit } = await import("@/server/core");
      await audit("playbook_created", {
        email: g.viewer.email,
        headers: request.headers,
        detail: { id: String(row.id), metric: v.metric },
      });
      return json(201, { playbook: row });
    }
    const rows = await pb.listPlaybooks(c.deps.db);
    const out = [];
    for (const r of rows)
      out.push({
        ...publicPlaybook(r as unknown as Record<string, unknown>),
        history: await pb.sendHistory(c.deps.db, r.id, 5),
      });
    return json(200, {
      playbooks: out,
      smtpConfigured: c.deps.mailer.configured,
      timezone: c.deps.tz,
    });
  } catch (e) {
    return dbFailure(e);
  }
});

export const handlePlaybook = createServerOnlyFn(
  async (request: Request, idRaw: string) => {
    const g = await guard(request, true);
    if ("res" in g) return g.res;
    const id = Number(idRaw);
    if (!Number.isSafeInteger(id) || id <= 0)
      return json(400, { error: "Invalid id" });
    try {
      const c = await ctx();
      const pb = await import("@/server/stage4/playbooks");
      const existing = await pb.getPlaybook(c.deps.db, id);
      if (!existing) return json(404, { error: "Schedule not found" });
      const { audit } = await import("@/server/core");
      if (request.method === "DELETE") {
        await pb.deletePlaybook(c.deps.db, id);
        await audit("playbook_deleted", {
          email: g.viewer.email,
          headers: request.headers,
          detail: { id: String(id) },
        });
        return json(200, { deleted: true });
      }
      const { validatePlaybook } = await import("@/lib/stage4/playbooks");
      const input = await body(request);
      // The creator is fixed: it cannot be removed, replaced or redirected.
      if (
        typeof input.creatorEmail === "string" &&
        input.creatorEmail.toLowerCase() !== existing.creator_email
      )
        return json(400, { error: "The creator's email cannot be changed." });
      let v: ReturnType<typeof validatePlaybook>;
      try {
        v = validatePlaybook(input, {
          creator: existing.creator_email,
          officeSlugs: c.deps.offices.map((o) => o.slug),
        });
      } catch (e) {
        return json(400, { error: (e as Error).message });
      }
      const row = await pb.updatePlaybook(c.deps.db, id, v, c.now, c.deps.tz);
      await audit("playbook_updated", {
        email: g.viewer.email,
        headers: request.headers,
        detail: { id: String(id) },
      });
      return json(200, { playbook: row });
    } catch (e) {
      return dbFailure(e);
    }
  },
);

export const handlePlaybookRun = createServerOnlyFn(
  async (request: Request, idRaw: string) => {
    const g = await guard(request, true);
    if ("res" in g) return g.res;
    const id = Number(idRaw);
    if (!Number.isSafeInteger(id) || id <= 0)
      return json(400, { error: "Invalid id" });
    try {
      const c = await ctx();
      const pb = await import("@/server/stage4/playbooks");
      const row = await pb.getPlaybook(c.deps.db, id);
      if (!row) return json(404, { error: "Schedule not found" });
      const r = await pb.queueRunNow(c.deps, row);
      const { kickOps } = await import("@/server/sync/runtime");
      kickOps();
      const { audit } = await import("@/server/core");
      await audit("playbook_run_now", {
        email: g.viewer.email,
        headers: request.headers,
        detail: { id: String(id) },
      });
      return json(202, r);
    } catch (e) {
      return dbFailure(e);
    }
  },
);

// ---------- Data checks ----------

export const handleDataChecks = createServerOnlyFn(async (request: Request) => {
  const g = await guard(request, false);
  if ("res" in g) return g.res;
  try {
    const c = await ctx();
    const { latestRuns } = await import("@/server/stage4/checks");
    const office = new URL(request.url).searchParams.get("location");
    const runs = await latestRuns(c.deps.db);
    const active = await c.deps.ops.active();
    return json(200, {
      enabled: c.deps.s4.dataChecks,
      schedule: {
        report: c.deps.s4.reportCheckTime,
        copy: c.deps.s4.copyCheckTime,
        timezone: c.deps.tz,
      },
      runs: runs.map((r) => {
        if (!office) return r;
        const offices = (r.offices ?? {}) as Record<string, unknown>;
        return {
          ...r,
          offices: { [office]: offices[office] ?? null },
          findings: ((r.findings ?? []) as Array<{ office?: string }>).filter(
            (f) => f.office === office,
          ),
        };
      }),
      queued: active.filter((t) => t.kind === "check").map((t) => t.office),
    });
  } catch (e) {
    return dbFailure(e);
  }
});

export const handleDataChecksRun = createServerOnlyFn(
  async (request: Request) => {
    const g = await guard(request, true);
    if ("res" in g) return g.res;
    const kind = new URL(request.url).searchParams.get("kind");
    if (kind !== "report" && kind !== "copy")
      return json(400, { error: "kind must be report or copy" });
    try {
      const c = await ctx();
      const { sql } = await import("drizzle-orm");
      const running = await c.deps.db.execute(
        sql`SELECT id FROM data_check_runs WHERE kind = ${kind} AND status = 'running' AND started_at > now() - interval '3 hours'`,
      );
      if (
        (
          (running as unknown as { rows?: unknown[] }).rows ??
          (running as unknown as unknown[])
        ).length
      )
        return json(409, {
          error: "A run of this kind is already in progress.",
        });
      await c.deps.ops.enqueue(
        "check",
        kind,
        { kind, periodKey: `manual:${c.now.toISOString()}`, trigger: "manual" },
        0,
      );
      const { kickOps } = await import("@/server/sync/runtime");
      kickOps();
      const { audit } = await import("@/server/core");
      await audit("data_check_run", {
        email: g.viewer.email,
        headers: request.headers,
        detail: { kind },
      });
      return json(202, { queued: true, kind });
    } catch (e) {
      return dbFailure(e);
    }
  },
);
