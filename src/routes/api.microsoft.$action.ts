import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleMsAction } from "@/services/apiMs";

export const Route = createFileRoute("/api/microsoft/$action")({
  server: {
    handlers: {
      POST: ({ request, params }) => handleMsAction(request, params.action),
      GET: methodNotAllowed("POST"),
      PUT: methodNotAllowed("POST"),
      DELETE: methodNotAllowed("POST"),
    },
  },
});
