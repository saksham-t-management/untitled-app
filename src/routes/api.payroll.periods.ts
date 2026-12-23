import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handlePayrollPeriods } from "@/services/api4";

export const Route = createFileRoute("/api/payroll/periods")({
  server: {
    handlers: {
      GET: ({ request }) => handlePayrollPeriods(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
