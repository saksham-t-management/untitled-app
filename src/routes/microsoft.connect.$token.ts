import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handleMsConnectPage } from "@/services/apiMs";

/** Public approval landing (no app sign-in): explains the request; POST starts it. */
export const Route = createFileRoute("/microsoft/connect/$token")({
  server: {
    handlers: {
      GET: ({ request, params }) => handleMsConnectPage(request, params.token),
      POST: ({ request, params }) => handleMsConnectPage(request, params.token),
      PUT: methodNotAllowed("GET, POST"),
      DELETE: methodNotAllowed("GET, POST"),
    },
  },
});
