-- CreateTable
CREATE TABLE "dm_usage_daily" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "day" DATE NOT NULL,
    "backend" VARCHAR(40) NOT NULL,
    "model_version" VARCHAR(80) NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "input_tokens" BIGINT NOT NULL DEFAULT 0,
    "estimated_cost_usd" DECIMAL(14,8) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "dm_usage_daily_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dm_run_usage" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "backend" VARCHAR(40) NOT NULL,
    "model_version" VARCHAR(80) NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "input_tokens" BIGINT NOT NULL DEFAULT 0,
    "estimated_cost_usd" DECIMAL(14,8) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "dm_run_usage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dm_usage_daily_day_idx" ON "dm_usage_daily"("day");

-- CreateIndex
CREATE UNIQUE INDEX "dm_usage_daily_user_id_day_backend_model_version_key" ON "dm_usage_daily"("user_id", "day", "backend", "model_version");

-- CreateIndex
CREATE INDEX "dm_run_usage_user_id_created_at_idx" ON "dm_run_usage"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "dm_run_usage_run_id_backend_model_version_key" ON "dm_run_usage"("run_id", "backend", "model_version");

-- AddForeignKey
ALTER TABLE "dm_usage_daily" ADD CONSTRAINT "dm_usage_daily_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dm_run_usage" ADD CONSTRAINT "dm_run_usage_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dm_run_usage" ADD CONSTRAINT "dm_run_usage_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

