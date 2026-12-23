import { createFileRoute } from "@tanstack/react-router";
import { handleMe, methodNotAllowed } from "@/services/api";

export const Route = createFileRoute("/api/me")({
  server: {
    handlers: {
      GET: ({ request }) => handleMe(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
