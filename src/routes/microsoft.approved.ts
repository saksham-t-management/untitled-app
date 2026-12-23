import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleMsApproved } from "@/services/apiMs";

/** Microsoft redirect URI (PUBLIC_URL + /microsoft/approved). */
export const Route = createFileRoute("/microsoft/approved")({
  server: {
    handlers: {
      GET: ({ request }) => handleMsApproved(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
