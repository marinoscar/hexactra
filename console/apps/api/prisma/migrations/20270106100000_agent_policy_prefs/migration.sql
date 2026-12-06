-- #1453: turn an agent policy off to hide it from the pickers. One row per user and policy reference (`builtin:<key>` or an own
-- policy's id) that was ever switched; no row means on. A new table only; no policy's spec, version or export changes.
CREATE TABLE "agent_policy_prefs" (
    "user_id" UUID NOT NULL,
    "policy_ref" VARCHAR(64) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "agent_policy_prefs_pkey" PRIMARY KEY ("user_id","policy_ref")
);

ALTER TABLE "agent_policy_prefs" ADD CONSTRAINT "agent_policy_prefs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
