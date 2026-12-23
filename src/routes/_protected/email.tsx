import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { EmailWorkspace } from "@/components/tm/email";
import { TmShell, validateRangeSearch } from "@/components/tm/shell";

export const Route = createFileRoute("/_protected/email")({
  validateSearch: validateRangeSearch,
  component: EmailPage,
});

function EmailPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  return (
    <TmShell
      search={search}
      onSearch={(s) => navigate({ to: "/email", search: s })}
    >
      <h1 className="mb-3 text-lg font-semibold">Email</h1>
      <EmailWorkspace />
    </TmShell>
  );
}
