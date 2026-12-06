-- The decision gate's record (E62.9, #1404): one row per question the decision model was asked in a run's round. New table only.

-- CreateTable
CREATE TABLE "dm_decisions" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "round" INTEGER NOT NULL,
    "seq" INTEGER NOT NULL,
    "point" VARCHAR(8) NOT NULL,
    "backend" VARCHAR(32) NOT NULL,
    "model" VARCHAR(128) NOT NULL,
    "model_version" VARCHAR(128) NOT NULL,
    "answer" VARCHAR(32),
    "p" DOUBLE PRECISION,
    "agree" BOOLEAN,
    "acted" BOOLEAN NOT NULL DEFAULT false,
    "hand_back" VARCHAR(24),
    "tool" VARCHAR(64),
    "latency_ms" INTEGER NOT NULL,
    "live" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dm_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dm_decisions_run_id_seq_idx" ON "dm_decisions"("run_id", "seq");

-- CreateIndex
CREATE INDEX "dm_decisions_user_id_created_at_idx" ON "dm_decisions"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "dm_decisions" ADD CONSTRAINT "dm_decisions_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dm_decisions" ADD CONSTRAINT "dm_decisions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
