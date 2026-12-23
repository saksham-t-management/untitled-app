import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleChat, handleChatStatus } from "@/services/apiMs";

export const Route = createFileRoute("/api/email/chat")({
  server: {
    handlers: {
      POST: ({ request }) => handleChat(request),
      GET: ({ request }) => handleChatStatus(request),
      PUT: methodNotAllowed("GET, POST"),
      DELETE: methodNotAllowed("GET, POST"),
    },
  },
});
