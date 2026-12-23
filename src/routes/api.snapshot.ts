import { createFileRoute } from "@tanstack/react-router";
import { handleSnapshot, methodNotAllowed } from "@/services/api";

export const Route = createFileRoute("/api/snapshot")({
  server: {
    handlers: {
      GET: ({ request }) => handleSnapshot(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
