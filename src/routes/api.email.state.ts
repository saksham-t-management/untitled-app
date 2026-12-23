import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleEmailState } from "@/services/apiMs";

export const Route = createFileRoute("/api/email/state")({
  server: {
    handlers: {
      GET: ({ request }) => handleEmailState(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
