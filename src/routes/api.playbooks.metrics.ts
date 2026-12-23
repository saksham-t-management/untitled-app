import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handlePlaybookMetrics } from "@/services/api4";

export const Route = createFileRoute("/api/playbooks/metrics")({
  server: {
    handlers: {
      GET: ({ request }) => handlePlaybookMetrics(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
