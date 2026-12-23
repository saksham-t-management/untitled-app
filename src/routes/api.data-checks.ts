import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleDataChecks } from "@/services/api4";

export const Route = createFileRoute("/api/data-checks")({
  server: {
    handlers: {
      GET: ({ request }) => handleDataChecks(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
