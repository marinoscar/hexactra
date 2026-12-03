-- E59.2 (#1293): health checks. A table of its own: tasks is unchanged.
CREATE TABLE "task_health" (
    "task_id" UUID NOT NULL,
    "enabled" BOOLEAN,
    "status" VARCHAR(8),
    "problem" VARCHAR(16),
    "reason" VARCHAR(300),
    "fix" VARCHAR(300),
    "last_run_id" UUID,
    "checked_at" TIMESTAMPTZ,
    "site" VARCHAR(253),
    "signed_in_at" TIMESTAMPTZ,
    "notified_run_id" UUID,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_health_pkey" PRIMARY KEY ("task_id")
);

CREATE INDEX "task_health_status_idx" ON "task_health"("status");

ALTER TABLE "task_health" ADD CONSTRAINT "task_health_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
