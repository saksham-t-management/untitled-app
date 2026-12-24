import { describe, expect, it } from "vitest";
import { clientIp, emailAllowed, sanitize, validateConfig } from "@/lib/config";
import { practiceToday, resolvePreset } from "@/lib/dates";
import { parseOffices, patientId, toPrefix, toSlug } from "@/lib/offices";
import { contentHash, prepareRows, RESOURCES } from "@/lib/resources";
import { visibleTabs } from "@/lib/tabs";

describe("offices", () => {
  it("normalizes slug and prefix", () => {
    expect(toSlug("  Life Point Dental  Jefferson ")).toBe(
      "life-point-dental-jefferson",
    );
    expect(toPrefix("Life Point Dental Jefferson")).toBe(
      "LIFE_POINT_DENTAL_JEFFERSON",
    );
  });
  it("classifies pending / error / configured and name override", () => {
    const r = parseOffices({
      OD_LOCATIONS: "Alpharetta, Start Smiling, Peachtree Smiles",
      OD_LOC_ALPHARETTA_DEVELOPER_KEY: "d",
      OD_LOC_ALPHARETTA_CUSTOMER_KEY: "c",
      OD_LOC_ALPHARETTA_NAME: "Alpharetta Dental Associates",
      OD_LOC_START_SMILING_DEVELOPER_KEY: "d",
    });
    expect(r.offices.map((o) => [o.slug, o.status])).toEqual([
      ["alpharetta", "configured"],
      ["start-smiling", "error"],
      ["peachtree-smiles", "pending"],
    ]);
    expect(r.offices[0].name).toBe("Alpharetta Dental Associates");
    expect(r.errors).toHaveLength(1);
  });
  it("rejects duplicate normalized slugs", () => {
    const r = parseOffices({
      OD_LOCATIONS: "Buckhead Atlanta,buckhead-atlanta",
    });
    expect(r.offices).toHaveLength(1);
    expect(r.errors[0]).toMatch(/both normalize/);
  });
  it("supports legacy single office", () => {
    const r = parseOffices({ OD_DEVELOPER_KEY: "d", OD_CUSTOMER_KEY: "c" });
    expect(r.legacy).toBe(true);
    expect(r.offices[0].slug).toBe("default");
    expect(r.offices[0].status).toBe("configured");
  });
  it("scopes identities per office", () => {
    expect(patientId("alpharetta", 5)).not.toBe(patientId("start-smiling", 5));
  });
});

describe("dates (America/New_York)", () => {
  // 2026-03-01 03:00 UTC is still Feb 28 in New York.
  const now = new Date("2026-03-01T03:00:00Z");
  it("uses practice-local today", () =>
    expect(practiceToday(now)).toBe("2026-02-28"));
  it("last month is previous calendar month", () =>
    expect(resolvePreset("last-month", { now })).toEqual({
      from: "2026-01-01",
      to: "2026-01-31",
    }));
  it("rolling ranges are open-ended", () => {
    expect(resolvePreset("last-30", { now })).toEqual({
      from: "2026-01-29",
      to: null,
    });
    expect(resolvePreset("last-90", { now })).toEqual({
      from: "2025-11-30",
      to: null,
    });
    expect(resolvePreset("last-12m", { now })).toEqual({
      from: "2025-02-28",
      to: null,
    });
    expect(resolvePreset("ytd", { now })).toEqual({
      from: "2026-01-01",
      to: null,
    });
    expect(resolvePreset("all", { now })).toEqual({ from: null, to: null });
  });
  it("custom is inclusive, validated, and swapped if reversed", () => {
    expect(
      resolvePreset("custom", { from: "2026-02-10", to: "2026-02-01" }),
    ).toEqual({
      from: "2026-02-01",
      to: "2026-02-10",
    });
    expect(resolvePreset("custom", { from: "2026-02-30", to: "x" })).toEqual({
      from: null,
      to: null,
    });
  });
});

describe("resources", () => {
  it("covers all 30 resource types", () => expect(RESOURCES).toHaveLength(30));
  it("dedupes, preserves JSON, extracts indexes", () => {
    const r = prepareRows("claimprocs", [
      {
        ClaimProcNum: 1,
        PatNum: 9,
        DateCP: "2026-01-02",
        ProcNum: 77,
        Extra: { a: 1 },
      },
      { ClaimProcNum: 1, PatNum: 9, DateCP: "2026-01-03", ProcNum: 77 },
      { ClaimProcNum: 2, PatNum: 0, DateCP: "0001-01-01", ProcNum: 78 },
    ]);
    expect(r.duplicates).toBe(1);
    expect(r.rows[0]).toMatchObject({
      recordKey: "1",
      patNum: 9,
      recordDate: "2026-01-03",
      refKey: "77",
    });
    expect(r.rows[1]).toMatchObject({ patNum: null, recordDate: null });
  });
  it("hashes keyless subscriptions deterministically", () => {
    const a = prepareRows("subscriptions", [
      { b: 1, a: 2 },
      { a: 2, b: 1 },
      { a: 3 },
    ]);
    expect(a.rows).toHaveLength(2);
    expect(a.rows[0].keyIsHash).toBe(true);
    expect(contentHash({ x: 1 })).toBe(contentHash({ x: 1 }));
  });
});

describe("config validation", () => {
  it("rejects placeholders and public demo keys in production", () => {
    const r = validateConfig({
      NODE_ENV: "production",
      OD_LOCATIONS: "A,B",
      OD_LOC_A_DEVELOPER_KEY: "changeme",
      OD_LOC_A_CUSTOMER_KEY: "real",
      OD_LOC_B_DEVELOPER_KEY: "NFF6i0KrXrxDkZHt",
      OD_LOC_B_CUSTOMER_KEY: "VzkmZEaUWOjnQX2z",
    });
    expect(r.errors.join("\n")).toMatch(/placeholder/);
    expect(r.errors.join("\n")).toMatch(/public Open Dental demo/);
  });
  it("requires sign-in in production", () => {
    expect(
      validateConfig({
        NODE_ENV: "production",
        AIS_AUTH_ENABLED: "false",
      }).errors.join(),
    ).toMatch(/sign-in/);
    expect(validateConfig({ AIS_AUTH_ENABLED: "false" }).openAccess).toBe(true);
  });
  it("feature flag and timezone defaults", () => {
    const r = validateConfig({});
    expect(r.featureExtendedTabs).toBe(false);
    expect(r.timezone).toBe("America/New_York");
    expect(validateConfig({ PLAYBOOK_TZ: "Mars/Base" }).errors).toHaveLength(1);
  });
  it("domain restriction, sanitize, client ip", () => {
    expect(emailAllowed("a@tmgmt.com", ["tmgmt.com"])).toBe(true);
    expect(emailAllowed("a@gmail.com", ["tmgmt.com"])).toBe(false);
    expect(sanitize("a\nb\u0000c")).toBe("a b c");
    // Update 3: forwarding headers are untrusted unless a proxy boundary is configured.
    expect(
      clientIp(
        new Headers({ "x-forwarded-for": "1.2.3.4, 10.0.0.1" }),
        null,
        {},
      ),
    ).toBeNull();
    expect(
      clientIp(
        new Headers({ "x-forwarded-for": "1.2.3.4, 10.0.0.1" }),
        "10.0.0.9",
        { CLIENT_IP_SOURCE: "x-forwarded-for", TRUSTED_PROXY_HOPS: "1" },
      ),
    ).toBe("10.0.0.1");
  });
});

describe("tabs", () => {
  it("hides six extended tabs by default; Financial and Finance distinct", () => {
    expect(visibleTabs(false).map((t) => t.label)).toEqual([
      "Financial",
      "Finance",
      "Provider Production & Income",
    ]);
    expect(visibleTabs(true)).toHaveLength(9);
  });
});

describe("stage 2 foundation fixes", () => {
  it("rejects placeholder variants", async () => {
    const { isPlaceholder } = await import("@/lib/config");
    for (const v of [
      "__REPLACE_WITH_DEVELOPER_KEY__",
      "__anything__",
      "<dev key>",
      "your-key",
      "changeme",
      "REPLACE_ME",
      "${OD_KEY}",
      "{{key}}",
    ])
      expect(isPlaceholder(v), v).toBe(true);
    expect(isPlaceholder("a8Fk29xQp1")).toBe(false);
    const r = validateConfig({
      OD_LOCATIONS: "A",
      OD_LOC_A_DEVELOPER_KEY: "__REPLACE_WITH_DEV__",
      OD_LOC_A_CUSTOMER_KEY: "ok123456",
    });
    expect(r.errors.join()).toMatch(/placeholder/);
  });
  it("normalizes indexed dates to YYYY-MM-DD", async () => {
    const { toDate } = await import("@/lib/resources");
    expect(toDate("2026-01-31T23:59:59")).toBe("2026-01-31");
    expect(toDate("2026-01-31 08:00:00")).toBe("2026-01-31");
    expect(toDate("0001-01-01T00:00:00")).toBeNull();
    expect(toDate("2026-02-30")).toBeNull();
    expect(toDate("garbage")).toBeNull();
  });
  it("validates sync settings and rejects write mode", async () => {
    const { parseSyncSettings } = await import("@/lib/syncSettings");
    const d = parseSyncSettings({});
    expect(d.errors).toEqual([]);
    expect(d.settings).toMatchObject({
      baseUrl: "https://api.opendental.com/api/v1",
      readOnly: true,
      odConcurrency: 4,
      patientCap: 100000,
      paymentWindowDays: 60,
      paymentCap: 6000,
      rosterLookbackDays: 180,
      rosterCap: 20000,
      resourceCap: 3000,
      samplePatients: 50,
      retryDelaySec: 120,
      fallbackPageSize: 1,
      repairMax: 500,
      dropMin: 10,
      dropPct: 2,
      intervalMin: 60,
      fullIntervalHours: 24,
      overlapMin: 60,
      bootDelaySec: 20,
    });
    expect(parseSyncSettings({ OD_CONCURRENCY: "8" }).errors).toHaveLength(1);
    expect(parseSyncSettings({ OD_READ_ONLY: "false" }).errors[0]).toMatch(
      /not supported/,
    );
    expect(
      parseSyncSettings({ OD_BASE_URL: "http://evil.example" }).errors,
    ).toHaveLength(1);
  });
  it("short cron secrets are rejected", () => {
    expect(validateConfig({ SYNC_CRON_SECRET: "short" }).errors.join()).toMatch(
      /24/,
    );
  });
});
