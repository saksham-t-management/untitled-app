import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleChatSessions } from "@/services/apiMs";

export const Route = createFileRoute("/api/email/chat/sessions")({
  server: {
    handlers: {
      GET: ({ request }) => handleChatSessions(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
