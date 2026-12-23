import { Outlet, createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/components/layout/app-shell";
// MULTI-PAGE apps: switch to the full layout (sidebar + header) by importing
// AppLayout and using it below instead of AppShell, then register your pages in
// `src/components/layout/index.ts`. See the "Layout" section in
// `src/components/AGENTS.md`.
// import { AppLayout } from "@/components/layout/app-layout";

// Auth is enforced centrally in __root.tsx beforeLoad; this route is layout-only.
export const Route = createFileRoute("/_protected")({
  component: ProtectedLayout,
});

function ProtectedLayout() {
  // Single-page default: minimal shell, no navigation bar or header.
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );

  // Multi-page: use the sidebar + header layout instead —
  // return (
  //   <AppLayout>
  //     <Outlet />
  //   </AppLayout>
  // );
}
