// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Every backend entry point applies the same viewer/domain/config checks. */
describe("entry-point guards", () => {
  it("every server function checks the viewer", () => {
    const src = readFileSync("src/services/appService.ts", "utf8");
    const handlers = src.split("export const ").slice(1);
    expect(handlers.length).toBeGreaterThanOrEqual(5);
    for (const h of handlers) {
      const name = h.slice(0, h.indexOf(" "));
      expect(/requireViewer\(\)|resolveViewer\(/.test(h), name).toBe(true);
      expect(h.includes("requireAppAccess("), name).toBe(true);
    }
  });
  it("every data API handler checks the viewer", () => {
    const src = readFileSync("src/services/api.ts", "utf8");
    for (const name of [
      "handleMe",
      "handleLocations",
      "handleSync",
      "handleSnapshot",
      "handleOverview",
      "handleHealth",
      "handleArAging",
    ]) {
      const body = src
        .slice(src.indexOf(`export const ${name}`))
        .split("export const ")[1];
      expect(body.includes("resolveViewer("), name).toBe(true);
    }
    const cron = src.slice(src.indexOf("export const handleCronTick"));
    expect(cron).toMatch(/timingSafeEqual/);
  });
});
