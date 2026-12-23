import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handlePayrollReport } from "@/services/api4";

export const Route = createFileRoute("/api/payroll/report")({
  server: {
    handlers: {
      GET: ({ request }) => handlePayrollReport(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
