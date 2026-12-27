import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { CONFIG_MANIFEST } from "@/lib/manifest";
import { parseMsSettings } from "@/lib/msSettings";
import { ASSISTANT_POLICY } from "@/server/assistant/policy";

const read = (p: string) => readFileSync(p, "utf8");

describe("Update 5 integration", () => {
  it("documents every required setting with redaction for secrets", () => {
    const by = new Map(CONFIG_MANIFEST.map((m) => [m.name, m]));
    for (const n of [
      "MS_CLIENT_ID",
      "MS_CLIENT_SECRET",
      "MS_CUSTOMER_TENANT_ID",
      "MS_LINK_AUTHORITY",
      "PUBLIC_URL",
      "EMAIL_ADMINS",
      "ACCOUNT_ADMINS",
      "MAIL_POLL_SECONDS",
      "MAIL_BACKFILL_DAYS",
      "MS_TOKEN_ENCRYPTION_KEY",
      "SMTP_PASSWORD",
      "SYNC_CRON_SECRET",
      "AIS_ANTHROPIC_API_KEY",
    ])
      expect(by.has(n), n).toBe(true);
    for (const n of [
      "MS_CLIENT_SECRET",
      "MS_TOKEN_ENCRYPTION_KEY",
      "SMTP_PASSWORD",
      "AIS_ANTHROPIC_API_KEY",
    ])
      expect(by.get(n)?.secret, n).toBe(true);
    expect(by.get("MS_TENANT_ID")?.purpose).toMatch(/^OBSOLETE/);
    expect(by.get("DIRECTORY_REFRESH_HOURS")?.purpose).toMatch(/^OBSOLETE/);
    // The client secret no longer keys token storage (Update 2).
    expect(by.get("MS_CLIENT_SECRET")?.validation).not.toMatch(
      /keys refresh-token encryption/,
    );
  });

  it("obsolete settings warn but never error or schedule anything", () => {
    const r = parseMsSettings({
      PUBLIC_URL: "https://tm.test",
      MS_CLIENT_ID: "11111111-1111-1111-1111-111111111111",
      MS_CLIENT_SECRET: "s",
      MS_TENANT_ID: "22222222-2222-2222-2222-222222222222",
      DIRECTORY_REFRESH_HOURS: "6",
    });
    expect(r.errors).toEqual([]);
    expect(r.warnings.join(" ")).toMatch(/removed organization feature/);
  });

  it("assistant instructions limit it to the current user's personal mailboxes", () => {
    expect(ASSISTANT_POLICY).toContain(
      "You see only the current user's own connected personal mailboxes",
    );
    expect(ASSISTANT_POLICY).toMatch(/cannot see anyone else's email/);
  });

  it("no organization-mailbox wording remains in user-facing screens", () => {
    for (const f of [
      "src/components/tm/microsoft.tsx",
      "src/components/tm/email.tsx",
      "src/components/tm/assistant.tsx",
      "src/components/tm/accessLog.tsx",
      "src/components/tm/accounts.tsx",
      "src/routes/_protected/settings.tsx",
    ])
      expect(read(f), f).not.toMatch(
        /organization[- ]wide|shared mailbox|directory refresh|User\.ReadBasic/i,
      );
  });

  it("Settings shows Accounts and Email access log only behind their own permissions", () => {
    const s = read("src/routes/_protected/settings.tsx");
    expect(s).toMatch(/isAccountAdmin && <AccountsPanel/);
    expect(s).toMatch(/isEmailAdmin && <AccessLogPanel/);
  });

  it("Microsoft registration checklist is documented and still pending", () => {
    const d = read("docs/microsoft-app-registrations.md");
    expect(d).toMatch(/Status: PENDING/);
    expect(d).not.toMatch(/- \[x\]/i);
    for (const needle of [
      "delegated permissions only",
      "User.ReadBasic.All",
      "Separately revoke existing application grants",
      "separate, named production credential for each server",
      "six-month",
      "single-tenant",
      "Two named registration owners",
      "PUBLIC_URL/microsoft/approved",
      "MS_CUSTOMER_TENANT_ID",
      "token-storage upgrade",
      "Removing app code is not the same as revoking Microsoft grants",
    ])
      expect(d, needle).toContain(needle);
  });
});
