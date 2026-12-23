import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handlePayrollFreeze } from "@/services/api4";

export const Route = createFileRoute("/api/payroll/freeze")({
  server: {
    handlers: {
      POST: ({ request }) => handlePayrollFreeze(request),
      GET: methodNotAllowed("POST"),
      PUT: methodNotAllowed("POST"),
      DELETE: methodNotAllowed("POST"),
    },
  },
});
