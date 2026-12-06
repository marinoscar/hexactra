-- E62.16 (#1452): the decision model's agent mode moves from the task to the agent policy, per user. The epic is unreleased, so a
-- task's agent mode is dropped, not copied: `dm_task_settings` keeps only the Safe to run twice flag.

-- AlterTable
ALTER TABLE "dm_task_settings" DROP COLUMN "agent_mode";

-- CreateTable
CREATE TABLE "dm_policy_settings" (
    "user_id" UUID NOT NULL,
    "policy_ref" VARCHAR(64) NOT NULL,
    "agent_mode" VARCHAR(16) NOT NULL DEFAULT 'default',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "dm_policy_settings_pkey" PRIMARY KEY ("user_id","policy_ref")
);

-- AddForeignKey
ALTER TABLE "dm_policy_settings" ADD CONSTRAINT "dm_policy_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
