// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Stage 4 API: viewer checks on every handler, write access on every mutation. */
describe("stage 4 entry-point guards", () => {
  const src = readFileSync("src/services/api4.ts", "utf8");
  const handlers = src.split("export const ").slice(1);
  it("every handler runs the shared guard", () => {
    expect(handlers.length).toBeGreaterThanOrEqual(13);
    for (const h of handlers)
      expect(/await guard\(request, /.test(h), h.slice(0, 40)).toBe(true);
  });
  it("mutations require write access", () => {
    for (const name of [
      "handlePayrollFreeze",
      "handlePlaybook",
      "handlePlaybookRun",
      "handleDataChecksRun",
    ]) {
      const h = handlers.find((x) => x.startsWith(`${name} `));
      expect(h, name).toBeTruthy();
      expect(h).toMatch(/guard\(request, true\)/);
    }
    for (const name of ["handleSnapshotSettings", "handlePayrollSettings"])
      expect(handlers.find((x) => x.startsWith(`${name} `))).toMatch(
        /request\.method === "PUT"[\s\S]*guard\(request, write\)/,
      );
    expect(handlers.find((x) => x.startsWith("handlePlaybooks "))).toMatch(
      /request\.method === "POST"[\s\S]*guard\(request, write\)/,
    );
    expect(src).toMatch(/requireAppAccess\("write"\)/);
  });
  it("normal report reads never import the Open Dental client", () => {
    for (const name of [
      "handleDailySnapshot",
      "handleDailySnapshotPdf",
      "handlePayrollReport",
      "handlePayrollCsv",
      "handlePayrollPeriods",
      "handleDataChecks",
    ]) {
      const h = handlers.find((x) => x.startsWith(`${name} `)) ?? "";
      expect(h).not.toMatch(
        /od\/client|clientFor|refresh(Ledger|NewPatients|Scheduled)/,
      );
    }
    for (const f of [
      "src/server/stage4/snapshot.ts",
      "src/server/stage4/payroll.ts",
    ])
      expect(readFileSync(f, "utf8")).not.toMatch(
        /clientFor|OdClient|shortQuery/,
      );
  });
});
