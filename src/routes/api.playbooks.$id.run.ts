import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handlePlaybookRun } from "@/services/api4";

export const Route = createFileRoute("/api/playbooks/$id/run")({
  server: {
    handlers: {
      POST: ({ request, params }) => handlePlaybookRun(request, params.id),
      GET: methodNotAllowed("POST"),
      PUT: methodNotAllowed("POST"),
      DELETE: methodNotAllowed("POST"),
    },
  },
});
