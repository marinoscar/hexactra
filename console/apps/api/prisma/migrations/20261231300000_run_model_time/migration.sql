-- E58.27: calls and milliseconds per model that served a run, so the run page and the policy editor can say which model is slow.
ALTER TABLE "runs" ADD COLUMN "model_time" JSONB;
