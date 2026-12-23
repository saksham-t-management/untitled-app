import { createFileRoute } from "@tanstack/react-router";
import { handleArAging, methodNotAllowed } from "@/services/api";

export const Route = createFileRoute("/api/ar-aging")({
  server: {
    handlers: {
      GET: ({ request }) => handleArAging(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
