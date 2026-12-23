import type { Stage4Settings } from "@/lib/stage4Settings";
import type { TaskQueue } from "@/server/reports/tasks";
import type { ReportDeps } from "@/server/reports/worker";
import type { Mailer } from "@/server/stage4/mail";

/** Dependencies for the Stage 4 operations lane. */
export type OpsDeps = ReportDeps & {
  s4: Stage4Settings;
  /** Operations queue (capture / playbook / freeze / check). */
  ops: TaskQueue;
  mailer: Mailer;
  /** Wait helper (tests replace it to avoid real sleeps). */
  sleep?: (ms: number) => Promise<void>;
};

export const nowOf = (d: { now?: () => Date }) =>
  (d.now ?? (() => new Date()))();
