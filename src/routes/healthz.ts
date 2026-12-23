import { createFileRoute } from "@tanstack/react-router";
import { handleHealth, methodNotAllowed } from "@/services/api";

export const Route = createFileRoute("/healthz")({
  server: {
    handlers: {
      GET: ({ request }) => handleHealth(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
