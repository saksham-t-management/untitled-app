import { createFileRoute } from "@tanstack/react-router";
import { handleLocations, methodNotAllowed } from "@/services/api";

export const Route = createFileRoute("/api/locations")({
  server: {
    handlers: {
      GET: ({ request }) => handleLocations(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
