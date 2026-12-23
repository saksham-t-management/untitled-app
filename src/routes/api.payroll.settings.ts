import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "@/services/api";
import { handlePayrollSettings } from "@/services/api4";

export const Route = createFileRoute("/api/payroll/settings")({
  server: {
    handlers: {
      GET: ({ request }) => handlePayrollSettings(request),
      PUT: ({ request }) => handlePayrollSettings(request),
      POST: methodNotAllowed("GET, PUT"),
      DELETE: methodNotAllowed("GET, PUT"),
    },
  },
});
