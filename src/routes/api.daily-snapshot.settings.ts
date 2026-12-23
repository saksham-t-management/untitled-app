import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleSnapshotSettings } from "@/services/api4";

export const Route = createFileRoute("/api/daily-snapshot/settings")({
  server: {
    handlers: {
      GET: ({ request }) => handleSnapshotSettings(request),
      PUT: ({ request }) => handleSnapshotSettings(request),
      POST: methodNotAllowed("GET, PUT"),
      DELETE: methodNotAllowed("GET, PUT"),
    },
  },
});
