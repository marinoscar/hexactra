-- E58.9 (#1223): a hint the server sets on a handoff card: `{ kind: 'saved_logins_off', taskId }` when the run's task has saved logins off
-- while the owner keeps saved logins. Set by the runner only, never from a request or model text.

-- AlterTable
ALTER TABLE "questions" ADD COLUMN "hint" JSONB;
