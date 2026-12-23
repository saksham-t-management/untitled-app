import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleMsDirectory } from "@/services/apiMs";

export const Route = createFileRoute("/api/microsoft/directory")({
  server: {
    handlers: {
      GET: ({ request }) => handleMsDirectory(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
