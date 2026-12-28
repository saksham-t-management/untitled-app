/** Stage 4 operations lane: per-minute scheduling, then a durable job drain. */
import { databaseProblem, logMessage, safeMessage } from "@/server/db/problem";
import { advanceChecks, runDataCheck } from "@/server/stage4/checks";
import { advanceCutoffs, runCapture } from "@/server/stage4/cutoff";
import type { OpsDeps } from "@/server/stage4/deps";
import { advanceFreezes, runFreezeJob } from "@/server/stage4/payroll";
import { advancePlaybooks, runPlaybook } from "@/server/stage4/playbooks";
import type { PayrollPeriod } from "@/lib/stage4/payroll";

export async function scheduleOps(deps: OpsDeps) {
  const actions: string[] = [];
  const step = async (name: string, f: () => Promise<string[]>) => {
    try {
      actions.push(...(await f()));
    } catch (e) {
      deps.log?.(`[ops] ${name} failed: ${logMessage(e)}`);
      actions.push(`error:${name}`);
    }
  };
  await step("playbooks", () => advancePlaybooks(deps));
  await step("cutoffs", () => advanceCutoffs(deps));
  await step("freezes", () => advanceFreezes(deps));
  await step("checks", () => advanceChecks(deps));
  return actions;
}

export async function drainOps(deps: OpsDeps, maxJobs = 25) {
  const results: Array<{ kind: string; key: string; outcome: unknown }> = [];
  await deps.ops.recover();
  for (let n = 0; n < maxJobs; n++) {
    const t = await deps.ops.claim(deps.workerId, deps.sync.leaseSec);
    if (!t) break;
    const hb = setInterval(
      () =>
        void deps.ops
          .heartbeat(t.id, deps.workerId, deps.sync.leaseSec)
          .catch(() => false),
      Math.max(1000, (deps.sync.leaseSec * 1000) / 3),
    );
    const jobRef = `job:${t.id}`;
    try {
      const p = t.payload as Record<string, unknown>;
      if (t.kind === "capture") {
        const r = await runCapture(deps, String(p.date), jobRef);
        if (!r.done) await deps.ops.defer(t.id, deps.workerId, r.retryInSec, r);
        else await deps.ops.complete(t.id, deps.workerId, r);
        results.push({ kind: t.kind, key: t.office, outcome: r });
      } else if (t.kind === "freeze") {
        const r = await runFreezeJob(
          deps,
          p as { period: PayrollPeriod; stale: string[] },
          jobRef,
        );
        await deps.ops.complete(t.id, deps.workerId, r);
        results.push({ kind: t.kind, key: t.office, outcome: r });
      } else if (t.kind === "playbook") {
        const r = await runPlaybook(
          deps,
          p as {
            id: number;
            periodKey: string;
            dueAt?: string;
            manual?: boolean;
          },
        );
        if (r.status === "deferred")
          await deps.ops.defer(t.id, deps.workerId, r.retryInSec, r);
        else if (r.status === "failed" && r.retryInSec)
          await deps.ops.defer(t.id, deps.workerId, r.retryInSec, r);
        else await deps.ops.complete(t.id, deps.workerId, r);
        results.push({ kind: t.kind, key: t.office, outcome: r });
      } else if (t.kind === "check") {
        const r = await runDataCheck(
          deps,
          p.kind as "report" | "copy",
          String(p.trigger ?? "schedule"),
          String(p.periodKey ?? ""),
        );
        await deps.ops.complete(t.id, deps.workerId, r);
        results.push({ kind: t.kind, key: t.office, outcome: r });
      } else
        await deps.ops.complete(t.id, deps.workerId, {
          skipped: "unknown kind",
        });
    } catch (e) {
      deps.log?.(`[ops] ${t.kind} ${t.office} failed: ${logMessage(e)}`);
      if (databaseProblem(e)?.shared)
        await deps.ops
          .defer(t.id, deps.workerId, 60, { deferred: safeMessage(e) })
          .catch(() => undefined);
      else
        await deps.ops
          .fail(t.id, deps.workerId, safeMessage(e), 120)
          .catch(() => undefined);
      results.push({
        kind: t.kind,
        key: t.office,
        outcome: { error: safeMessage(e) },
      });
    } finally {
      clearInterval(hb);
    }
  }
  return results;
}

export async function opsStep(deps: OpsDeps) {
  const scheduled = await scheduleOps(deps);
  const results = await drainOps(deps);
  return { scheduled, results };
}
