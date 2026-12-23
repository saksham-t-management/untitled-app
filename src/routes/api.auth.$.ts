import { createFileRoute } from "@tanstack/react-router";
import { handleAuthReplaced } from "@/services/api";

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }) => handleAuthReplaced(request),
      POST: ({ request }) => handleAuthReplaced(request),
    },
  },
});
