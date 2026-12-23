import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handlePlaybooks } from "@/services/api4";

export const Route = createFileRoute("/api/playbooks")({
  server: {
    handlers: {
      GET: ({ request }) => handlePlaybooks(request),
      POST: ({ request }) => handlePlaybooks(request),
      PUT: methodNotAllowed("GET, POST"),
      DELETE: methodNotAllowed("GET, POST"),
    },
  },
});
