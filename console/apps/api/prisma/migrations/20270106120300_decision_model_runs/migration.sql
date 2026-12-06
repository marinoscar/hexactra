
-- CreateTable
CREATE TABLE "dm_task_settings" (
    "task_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "agent_mode" VARCHAR(16) NOT NULL DEFAULT 'default',
    "safe_to_run_twice" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "dm_task_settings_pkey" PRIMARY KEY ("task_id")
);

-- CreateTable
CREATE TABLE "dm_runs" (
    "run_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "agent_mode" VARCHAR(16) NOT NULL,
    "source" VARCHAR(16) NOT NULL,
    "reason" VARCHAR(16),
    "comparison_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dm_runs_pkey" PRIMARY KEY ("run_id")
);

-- CreateIndex
CREATE INDEX "dm_task_settings_user_id_idx" ON "dm_task_settings"("user_id");

-- CreateIndex
CREATE INDEX "dm_runs_user_id_created_at_idx" ON "dm_runs"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "dm_runs_comparison_id_idx" ON "dm_runs"("comparison_id");

-- AddForeignKey
ALTER TABLE "dm_task_settings" ADD CONSTRAINT "dm_task_settings_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dm_task_settings" ADD CONSTRAINT "dm_task_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dm_runs" ADD CONSTRAINT "dm_runs_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dm_runs" ADD CONSTRAINT "dm_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

