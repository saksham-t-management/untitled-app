import { createFileRoute } from "@tanstack/react-router";
import { handleSync, methodNotAllowed } from "@/services/api";

export const Route = createFileRoute("/api/sync")({
  server: {
    handlers: {
      GET: ({ request }) => handleSync(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
