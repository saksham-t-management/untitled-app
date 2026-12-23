import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleDailySnapshotPdf } from "@/services/api4";

export const Route = createFileRoute("/api/daily-snapshot.pdf")({
  server: {
    handlers: {
      GET: ({ request }) => handleDailySnapshotPdf(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
