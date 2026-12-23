import { createServerOnlyFn } from "@tanstack/react-start";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });

export const methodNotAllowed = (allow: string) => () =>
  new Response(JSON.stringify({ error: "Method not allowed" }), {
    status: 405,
    headers: { "content-type": "application/json", allow },
  });

export const handleHealth = createServerOnlyFn(async (request: Request) => {
  const { getConfig, resolveViewer, locationsPayload } = await import(
    "@/server/core"
  );
  const { report } = getConfig();
  let db = "unknown";
  try {
    const { getDb } = await import("@/lib/db");
    const { sql } = await import("drizzle-orm");
    await (await getDb()).execute(sql`select 1`);
    db = "ok";
  } catch {
    db = "unavailable";
  }
  const healthy =
    db === "ok" && !(report.production && report.errors.length > 0);
  const body: Record<string, unknown> = {
    status: healthy ? "ok" : "degraded",
    database: db,
    time: new Date().toISOString(),
  };
  const viewer = await resolveViewer(request.headers).catch(() => null);
  if (viewer?.ok) {
    const loc = await locationsPayload();
    body.offices = loc.offices.map((o) => ({
      slug: o.slug,
      status: o.status,
      publishedAt: o.snapshot?.publishedAt ?? null,
    }));
    body.configErrors = report.errors;
  }
  return json(healthy ? 200 : 503, body);
});

export const handleMe = createServerOnlyFn(async (request: Request) => {
  const { resolveViewer, audit } = await import("@/server/core");
  const v = await resolveViewer(request.headers);
  if (!v.ok) return json(v.status, { error: v.error });
  await audit("session_seen", { email: v.email, headers: request.headers });
  return json(200, v);
});

export const handleLocations = createServerOnlyFn(async (request: Request) => {
  const { resolveViewer, locationsPayload } = await import("@/server/core");
  const v = await resolveViewer(request.headers);
  if (!v.ok) return json(v.status, { error: v.error });
  return json(200, await locationsPayload());
});

/** Spec auth endpoints: replaced by platform sign-in (decision recorded). */
export const handleAuthReplaced = createServerOnlyFn(
  async (request: Request) => {
    const { audit } = await import("@/server/core");
    await audit("auth_endpoint_replaced", {
      headers: request.headers,
      detail: { path: new URL(request.url).pathname },
    });
    return json(404, {
      error:
        "Not available: sign-in and registration are handled by the AI Squared platform.",
    });
  },
);
