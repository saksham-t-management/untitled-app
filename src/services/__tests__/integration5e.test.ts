// @vitest-environment node
/** Stage 5E integration regressions: route guards, lanes, permissions, secrets, migrations. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MS_DELEGATED_SCOPES } from "@/lib/msSettings";
import { DELEGATED_SCOPE } from "@/server/ms/identity";

const read = (f: string) => readFileSync(f, "utf8");
const SERVICES = ["api.ts", "api4.ts", "apiMs.ts", "apiAccess.ts"]
  .map((f) => read(`src/services/${f}`))
  .join("\n");
const defOf = (name: string) => {
  const i = SERVICES.indexOf(`export const ${name} `);
  if (i < 0) return "";
  const j = SERVICES.indexOf("\nexport const ", i + 10);
  return SERVICES.slice(i, j < 0 ? undefined : j);
};

/** Handlers that deliberately do not use the viewer guard, each with its own control. */
const PUBLIC: Record<string, RegExp> = {
  handleHealth: /./, // liveness only
  handleCronTick: /timingSafeEqual/, // SYNC_CRON_SECRET
  handleAuthReplaced: /./, // legacy endpoint replaced by platform auth
  handleMsConnectPage: /readInvitation|startFromInvitation/, // invitation token
  handleMsApproved: /completeCallback/, // single-use browser-bound flow
  handleMsDirectory: /featureRemovedResponse\(\)/, // removed in Update 1: 410, no work
};

describe("Stage 5E integration", () => {
  it("every API/server route applies the platform viewer guard or its own documented control", () => {
    const files = readdirSync("src/routes").filter(
      (f) => /^(api\.|microsoft\.|healthz)/.test(f) && f.endsWith(".ts"),
    );
    expect(files.length).toBeGreaterThanOrEqual(30);
    for (const f of files) {
      const src = read(join("src/routes", f));
      const handlers = [...src.matchAll(/\b(handle[A-Za-z0-9]+)\(/g)].map(
        (m) => m[1],
      );
      expect(handlers.length, f).toBeGreaterThan(0);
      for (const h of new Set(handlers)) {
        const def = defOf(h);
        expect(def, `${f}: ${h} not found`).not.toBe("");
        if (PUBLIC[h]) expect(def, `${f}: ${h}`).toMatch(PUBLIC[h]);
        else
          expect(def, `${f}: ${h}`).toMatch(
            /guard\(request|chatGuard\(request|resolveViewer\(|requireViewer\(/,
          );
      }
    }
  });

  it("cron wake-up and boot drive dental sync, reports, operations, mail and patient index independently", () => {
    const rt = read("src/server/sync/runtime.ts");
    const tick = rt.slice(
      rt.indexOf("export const tick"),
      rt.indexOf("const recordTick"),
    );
    for (const lane of [
      "reportTick",
      "opsTick",
      "mailLaneTick",
      "patientIndexTick",
    ])
      expect(tick, lane).toMatch(
        new RegExp(`setTimeout\\(\\(\\) => void ${lane}\\(reason\\), 0\\)`),
      );
    const boot = rt.slice(rt.indexOf("export const startBackground"));
    // Mail and patient-index lanes start before the Open Dental "sync disabled" early return.
    const early = boot.indexOf("if (!s.enabled) return;");
    expect(boot.indexOf('patientIndexTick("boot")')).toBeLessThan(early);
    expect(boot.indexOf('mailLaneTick("boot")')).toBeLessThan(early);
    for (const name of [
      "mailDraining",
      "indexDraining",
      "opsDraining",
      "reportsDraining",
    ])
      expect(rt, name).toContain(name);
    expect(read("src/services/api.ts")).toMatch(
      /handleCronTick[\s\S]*void tick\("cron"\)/,
    );
  });

  it("only read permissions: no Microsoft send/write scopes and no Open Dental write methods", () => {
    expect(DELEGATED_SCOPE).toBe(
      "openid profile email offline_access User.Read Mail.Read",
    );
    expect(MS_DELEGATED_SCOPES.join(" ")).not.toMatch(/Send|ReadWrite|\.Write/);
    // Update 1: no application permissions, /.default or client credentials remain.
    // Update 2: the only admin-consent destination is the customer-tenant URL with named delegated scopes.
    for (const f of [
      "src/server/ms/identity.ts",
      "src/server/ms/mail.ts",
      "src/server/ms/service.ts",
    ]) {
      const t = read(f);
      expect(t, f).not.toMatch(
        /client_credentials|\/\.default|appToken|organizations\/v2\.0\/adminconsent|common\/v2\.0\/adminconsent/,
      );
    }
    const od = read("src/server/od/readonly.ts");
    expect(od).toMatch(/if \(m === "PUT" && path === SHORT_QUERY_PATH\)/);
    expect(od).toMatch(
      /Read-only violation: \$\{m\} \$\{path\} is not permitted/,
    );
    for (const f of [
      "src/server/ms/mail.ts",
      "src/server/ms/identity.ts",
      "src/server/ms/service.ts",
    ])
      expect(read(f), f).not.toMatch(
        /\/(sendMail|send|move|copy|reply|forward)\b|method: "(PATCH|DELETE|PUT)"/,
      );
  });

  it("client code never reads server secrets or imports server-only modules", () => {
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? e.name === "__tests__"
            ? []
            : walk(join(d, e.name))
          : [join(d, e.name)],
      );
    const client = [
      ...walk("src/components"),
      ...walk("src/routes/_protected"),
      "src/routes/__root.tsx",
    ].filter((f) => /\.tsx?$/.test(f));
    for (const f of client) {
      const s = read(f);
      expect(s, f).not.toMatch(
        /process\.env|from "@\/server\/(?!auth"|protectedServerFn")/,
      );
    }
  });

  it("new migrations only add email/assistant objects; frozen report artifacts are never altered", () => {
    const dir = "src/server/db/migrations";
    for (const f of readdirSync(dir).filter((x) =>
      /^000[6-8]_.*\.sql$/.test(x),
    )) {
      const s = read(join(dir, f));
      expect(s, f).not.toMatch(
        /report_artifacts|playbook_sends|snapshot_cutoffs|DROP TABLE|DROP COLUMN/i,
      );
      expect(s, f).not.toMatch(
        /ALTER TABLE "(od_records|od_generations|od_live|od_ledger_[a-z]+)"/,
      );
    }
    // insertFrozen never overwrites: ON CONFLICT DO NOTHING semantics.
    expect(read("src/server/stage4/snapshot.ts")).toMatch(
      /insertFrozen[\s\S]*ON CONFLICT[\s\S]*DO NOTHING/,
    );
  });
});
