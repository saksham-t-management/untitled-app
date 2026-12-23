import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleChatSession } from "@/services/apiMs";

export const Route = createFileRoute("/api/email/chat/sessions/$id")({
  server: {
    handlers: {
      GET: ({ request, params }) => handleChatSession(request, params.id),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
