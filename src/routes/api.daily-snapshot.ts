import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleDailySnapshot } from "@/services/api4";

export const Route = createFileRoute("/api/daily-snapshot")({
  server: {
    handlers: {
      GET: ({ request }) => handleDailySnapshot(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
