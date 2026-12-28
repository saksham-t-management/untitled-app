import { afterEach, expect, it, vi } from "vitest";
import { api, ServerUnavailableError } from "@/components/tm/stage4";

afterEach(() => vi.unstubAllGlobals());
const reply = (body: string, status: number) =>
  vi.stubGlobal("fetch", async () => new Response(body, { status }));

it("reports a plain-text gateway reply as a temporary outage", async () => {
  for (const status of [200, 502, 503]) {
    reply("Upstream unavailable", status);
    const e = await api("/api/x").catch((x: Error) => x as Error);
    expect(e).toBeInstanceOf(ServerUnavailableError);
    expect((e as Error).message).not.toMatch(/token|JSON/);
  }
});

it("keeps the app's own errors and data", async () => {
  reply('{"error":"date is in the future"}', 400);
  await expect(api("/api/x")).rejects.toThrow("date is in the future");
  reply("Not found", 404);
  await expect(api("/api/x")).rejects.toThrow("Request failed (404)");
  reply('{"a":1}', 200);
  await expect(api("/api/x")).resolves.toEqual({ a: 1 });
});
