-- The decision model's masked round record (E62.3, #1398): the owner's opt-in capture of what each round showed the model. New table only.

-- CreateTable
CREATE TABLE "dm_round_states" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "round" INTEGER NOT NULL,
    "seq" INTEGER NOT NULL,
    "tier" VARCHAR(16) NOT NULL,
    "url" VARCHAR(2000),
    "plan_item_id" VARCHAR(8),
    "plan_item" VARCHAR(300),
    "marks" TEXT,
    "shown" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dm_round_states_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dm_round_states_user_id_created_at_idx" ON "dm_round_states"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "dm_round_states_run_id_round_key" ON "dm_round_states"("run_id", "round");

-- AddForeignKey
ALTER TABLE "dm_round_states" ADD CONSTRAINT "dm_round_states_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dm_round_states" ADD CONSTRAINT "dm_round_states_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
