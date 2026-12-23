import handler, { createServerEntry } from "@tanstack/react-start/server-entry";

// Start the durable sync scheduler once per server process (boot delay applies).
void import("@/server/sync/runtime")
  .then((m) => m.startBackground())
  .catch((e) =>
    console.error("[sync] background start failed:", (e as Error).message),
  );

export default createServerEntry({
  fetch(request: Request) {
    return handler.fetch(request);
  },
});
