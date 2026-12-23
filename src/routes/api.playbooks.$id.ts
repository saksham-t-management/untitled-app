import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handlePlaybook } from "@/services/api4";

export const Route = createFileRoute("/api/playbooks/$id")({
  server: {
    handlers: {
      PUT: ({ request, params }) => handlePlaybook(request, params.id),
      DELETE: ({ request, params }) => handlePlaybook(request, params.id),
      GET: methodNotAllowed("PUT, DELETE"),
      POST: methodNotAllowed("PUT, DELETE"),
    },
  },
});
