import { LayoutDashboard } from "lucide-react";
import type { NavItem } from "@/components/layout/nav";

/**
 * Navigation entries for the sidebar + breadcrumb (multi-page apps).
 * Add a page here to make it appear in the nav.
 */
export const routes: NavItem[] = [
  { title: "Dashboard", url: "/", icon: LayoutDashboard },
];
