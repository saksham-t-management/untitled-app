import { createFileRoute } from "@tanstack/react-router";
import { handleOverview, methodNotAllowed } from "@/services/api";

export const Route = createFileRoute("/api/overview")({
  server: {
    handlers: {
      GET: ({ request }) => handleOverview(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
