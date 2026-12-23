import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleMsStatus } from "@/services/apiMs";

export const Route = createFileRoute("/api/microsoft")({
  server: {
    handlers: {
      GET: ({ request }) => handleMsStatus(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
