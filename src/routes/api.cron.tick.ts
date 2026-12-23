import { createFileRoute } from "@tanstack/react-router";
import { handleCronTick, methodNotAllowed } from "@/services/api";

export const Route = createFileRoute("/api/cron/tick")({
  server: {
    handlers: {
      POST: ({ request }) => handleCronTick(request),
      GET: methodNotAllowed("POST"),
      PUT: methodNotAllowed("POST"),
      DELETE: methodNotAllowed("POST"),
    },
  },
});
