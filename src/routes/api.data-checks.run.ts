import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleDataChecksRun } from "@/services/api4";

export const Route = createFileRoute("/api/data-checks/run")({
  server: {
    handlers: {
      POST: ({ request }) => handleDataChecksRun(request),
      GET: methodNotAllowed("POST"),
      PUT: methodNotAllowed("POST"),
      DELETE: methodNotAllowed("POST"),
    },
  },
});
