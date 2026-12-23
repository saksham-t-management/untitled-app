import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handlePayrollCsv } from "@/services/api4";

export const Route = createFileRoute("/api/payroll/report.csv")({
  server: {
    handlers: {
      GET: ({ request }) => handlePayrollCsv(request),
      POST: methodNotAllowed("GET"),
      PUT: methodNotAllowed("GET"),
      DELETE: methodNotAllowed("GET"),
    },
  },
});
