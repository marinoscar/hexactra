-- E59.3 (#1294): what a schedule's pre-flight found before a firing. A table of its own: task_schedules is unchanged.
CREATE TABLE "schedule_preflights" (
    "schedule_id" UUID NOT NULL,
    "firing_at" TIMESTAMPTZ NOT NULL,
    "checked_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" VARCHAR(12) NOT NULL,
    "checked" JSONB NOT NULL,
    "items" JSONB NOT NULL,
    "notified_at" TIMESTAMPTZ,

    CONSTRAINT "schedule_preflights_pkey" PRIMARY KEY ("schedule_id")
);

ALTER TABLE "schedule_preflights" ADD CONSTRAINT "schedule_preflights_schedule_id_fkey" FOREIGN KEY ("schedule_id") REFERENCES "task_schedules"("id") ON DELETE CASCADE ON UPDATE CASCADE;
