-- Unfinished pulls move to the job kind that continues interrupted work.
UPDATE "jobs" SET "kind" = 'pull', "worker_id" = NULL, "lease_until" = NULL, "status" = 'queued', "attempts" = 0
WHERE "kind" = 'sync' AND "status" IN ('queued', 'running');
