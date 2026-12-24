import { createFileRoute } from "@tanstack/react-router";
import { handleAccountsDecide, handleAccountsList } from "@/services/apiAccess";
import { methodNotAllowed } from "@/services/api";

export const Route = createFileRoute("/api/accounts")({
  server: {
    handlers: {
      GET: ({ request }) => handleAccountsList(request),
      POST: ({ request }) => handleAccountsDecide(request),
      PUT: methodNotAllowed("GET, POST"),
      DELETE: methodNotAllowed("GET, POST"),
    },
  },
});
