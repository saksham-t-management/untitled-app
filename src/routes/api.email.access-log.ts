import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleAccessLog } from "@/services/apiMs";

export const Route = createFileRoute("/api/email/access-log")({
  server: {
    handlers: {
      GET: ({ request }) => handleAccessLog(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
