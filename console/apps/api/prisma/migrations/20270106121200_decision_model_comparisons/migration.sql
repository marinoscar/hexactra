-- CreateTable
CREATE TABLE "dm_comparisons" (
    "id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "arm_order" VARCHAR(24) NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "stop_reason" VARCHAR(24),
    "first_run_id" UUID,
    "second_run_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "dm_comparisons_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dm_comparisons_task_id_kind_created_at_idx" ON "dm_comparisons"("task_id", "kind", "created_at");

-- CreateIndex
CREATE INDEX "dm_comparisons_user_id_created_at_idx" ON "dm_comparisons"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "dm_comparisons_first_run_id_key" ON "dm_comparisons"("first_run_id");

-- CreateIndex
CREATE UNIQUE INDEX "dm_comparisons_second_run_id_key" ON "dm_comparisons"("second_run_id");

-- AddForeignKey
ALTER TABLE "dm_comparisons" ADD CONSTRAINT "dm_comparisons_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dm_comparisons" ADD CONSTRAINT "dm_comparisons_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
