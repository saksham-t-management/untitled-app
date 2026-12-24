// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flowCookie } from "@/services/apiMs";

/** Stage 5B entry points: platform checks on /api, public pages only for approvals. */
describe("Microsoft 365 entry-point guards", () => {
  const src = readFileSync("src/services/apiMs.ts", "utf8");
  const handlers = src.split("export const ").slice(1);
  const get = (n: string) => handlers.find((h) => h.startsWith(`${n} `)) ?? "";
  it("every /api handler runs the viewer + platform access guard", () => {
    for (const n of [
      "handleMsStatus",
      "handleMsAction",
      "handleEmailState",
      "handleEmailList",
      "handleEmailDetail",
    ])
      expect(get(n), n).toMatch(/await guard\(request\)/);
    expect(src).toMatch(
      /resolveViewer\(request\.headers\)[\s\S]*requireAppAccess\("read"\)/,
    );
  });
  it("removed organization endpoints answer 410 before the guard and make no requests", () => {
    expect(get("handleMsDirectory")).toMatch(/featureRemovedResponse\(\)/);
    expect(get("handleMsDirectory")).not.toMatch(/guard|fetch|import\(/);
    expect(get("handleMsAction")).toMatch(
      /REMOVED_ACTIONS\.has\(action\)\) return featureRemovedResponse\(\);\s*const g = await guard/,
    );
    expect(src).not.toMatch(
      /startOrgConsent|disconnectOrg|addOrgMailbox|searchDirectory/,
    );
  });
  it("public approval pages rely on invitation/flow checks, and the callback resolves the app user", () => {
    expect(get("handleMsConnectPage")).toMatch(
      /readInvitation|startFromInvitation/,
    );
    expect(get("handleMsApproved")).toMatch(
      /resolveViewer[\s\S]*completeCallback/,
    );
    const root = readFileSync("src/routes/__root.tsx", "utf8");
    expect(root).toMatch(/"\/microsoft\/approved"/);
    expect(root).toMatch(/startsWith\("\/microsoft\/connect\/"\)/);
    expect(root).toMatch(/getAuthState\(\)/); // the guard itself stays
  });
  it("email page handlers read stored data only and hide inaccessible messages", () => {
    for (const n of [
      "handleEmailState",
      "handleEmailList",
      "handleEmailDetail",
    ])
      expect(get(n), n).not.toMatch(
        /ms\/mail"|syncMailbox|mailRead|openMailbox|fetch\(/,
      );
    expect(get("handleEmailDetail")).toMatch(/404, \{ error: "Not found\." \}/);
    expect(readFileSync("src/server/ms/email.ts", "utf8")).not.toMatch(
      /mailRead|openMailbox|graphGet|fetch\(/,
    );
  });
  it("the mail gateway only issues GET and never logs bodies or tokens", () => {
    const m = readFileSync("src/server/ms/mail.ts", "utf8");
    expect(m).toMatch(/method: "GET"/);
    expect(m).not.toMatch(
      /method: "(POST|PATCH|PUT|DELETE)"|\/(send|move|copy)\b/,
    );
    expect(m).not.toMatch(/console\.[a-z]+\(/);
  });
  it("assistant endpoints use the platform guard; identity never comes from the request body", () => {
    for (const n of ["handleChat", "handleChatStatus"])
      expect(get(n), n).toMatch(/await chatGuard\(request\)/);
    for (const n of ["handleChatSessions", "handleChatSession"])
      expect(get(n), n).toMatch(/await guard\(request\)/);
    expect(src).toMatch(/const chatGuard[\s\S]{0,200}await guard\(request\)/);
    expect(get("handleChat")).toMatch(/runChatTurn\(\s*g\.chat,\s*g\.who,/);
    expect(get("handleChat")).not.toMatch(/b\.(owner|who|user)/);
    const tools = readFileSync("src/server/assistant/tools.ts", "utf8");
    expect(tools).not.toMatch(
      /INSERT|UPDATE|DELETE|mailRead|openMailbox|clientFor|OdClient|fetch\(/,
    );
  });
  it("Check now only queues background work", () => {
    expect(get("handleMsAction")).toMatch(/requestMailboxCheck[\s\S]*kickMail/);
    expect(get("handleMsAction")).not.toMatch(/checkMailbox\(/);
  });
  it("flow cookies are HttpOnly, SameSite=Lax, path-scoped and Secure in production", () => {
    const c = flowCookie({ name: "tm_msf_1", value: "v", maxAge: 900 }, true);
    expect(c).toBe(
      "tm_msf_1=v; Path=/microsoft/approved; Max-Age=900; HttpOnly; SameSite=Lax; Secure",
    );
  });
  it("token values are never logged or returned by the Microsoft modules", () => {
    for (const f of [
      "src/server/ms/service.ts",
      "src/server/ms/identity.ts",
      "src/services/apiMs.ts",
    ]) {
      const s = readFileSync(f, "utf8");
      expect(s, f).not.toMatch(
        /console\.[a-z]+\([^)]*(refresh_token|access_token|ciphertext|clientSecret)/,
      );
    }
    // Only the token module path reads ms_tokens.
    expect(readFileSync("src/services/apiMs.ts", "utf8")).not.toMatch(
      /ms_tokens/,
    );
  });
});
