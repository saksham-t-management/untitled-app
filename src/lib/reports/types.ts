import type { Range } from "@/lib/reports/ranges";
import type { SyncFinding } from "@/lib/syncTypes";

export type ReportMeta = {
  office: string;
  source: "stored snapshot";
  range: Range;
  rangeKind: "preset" | "custom";
  preset: string | null;
  /** Generation the displayed view was built from (may trail the live one while rebuilding). */
  generationId: number;
  liveGenerationId: number;
  generationKind: string;
  lastFetchedAt: string;
  publishedAt: string | null;
  builtAt: string;
  state: "fresh" | "stale" | "building" | "error";
  building: boolean;
  error: string | null;
  complete: boolean;
  coverage: Record<string, { from: string | null; to: string | null }>;
  findings: SyncFinding[];
  inheritedFindings: SyncFinding[];
  failedResources: string[];
  missingResources: string[];
  notices: string[];
  extendedTabs: boolean;
  formatVersion: number;
};
