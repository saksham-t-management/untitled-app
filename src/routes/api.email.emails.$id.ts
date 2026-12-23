import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleEmailDetail } from "@/services/apiMs";

export const Route = createFileRoute("/api/email/emails/$id")({
  server: {
    handlers: {
      GET: ({ request, params }) => handleEmailDetail(request, params.id),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
