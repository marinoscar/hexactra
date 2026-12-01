-- E58.26: what the owner's notification of a request did, per handoff step (codes only). A table of its own: run_steps is unchanged.
CREATE TABLE "run_step_notifications" (
    "step_id" UUID NOT NULL,
    "notified" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_step_notifications_pkey" PRIMARY KEY ("step_id")
);

ALTER TABLE "run_step_notifications" ADD CONSTRAINT "run_step_notifications_step_id_fkey" FOREIGN KEY ("step_id") REFERENCES "run_steps"("id") ON DELETE CASCADE ON UPDATE CASCADE;
