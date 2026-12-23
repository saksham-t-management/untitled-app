import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleEmailList } from "@/services/apiMs";

export const Route = createFileRoute("/api/email/emails")({
  server: {
    handlers: {
      GET: ({ request }) => handleEmailList(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
