-- E58.26: what the owner's notification of a request did, on its handoff step (codes only).
ALTER TABLE "run_steps" ADD COLUMN "notified" JSONB;
