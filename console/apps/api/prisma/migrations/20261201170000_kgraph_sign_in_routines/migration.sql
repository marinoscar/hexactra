-- E59.1 (#1292): a site's sign-in routine, learned from a clean signed-in run's recorded steps and replayed by the harness without a model
-- call per step. Selectors, click roles and the saved login's label only, never a value. kg_ tables only.

-- CreateTable
CREATE TABLE "kg_sign_in_routines" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "site" VARCHAR(253) NOT NULL,
    "state" VARCHAR(12) NOT NULL DEFAULT 'active',
    "routine" JSONB NOT NULL,
    "source_run_id" UUID,
    "replays" INTEGER NOT NULL DEFAULT 0,
    "misses" INTEGER NOT NULL DEFAULT 0,
    "last_used_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "kg_sign_in_routines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "kg_sign_in_routines_user_id_site_key" ON "kg_sign_in_routines"("user_id", "site");

-- AddForeignKey
ALTER TABLE "kg_sign_in_routines" ADD CONSTRAINT "kg_sign_in_routines_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
