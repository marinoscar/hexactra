-- E58.10 (#1227): saved logins and saved identity details are always on (no per-task or per-chat switch). The columns are kept for old
-- clients and rows, set to true and defaulted to true; no run reads them. Saved cards (`use_saved_cards`) stay a per-task opt-in.

-- AlterTable
ALTER TABLE "tasks" ALTER COLUMN "use_saved_logins" SET DEFAULT true,
ALTER COLUMN "use_saved_identity" SET DEFAULT true;

-- AlterTable
ALTER TABLE "conversations" ALTER COLUMN "use_saved_logins" SET DEFAULT true,
ALTER COLUMN "use_saved_identity" SET DEFAULT true;

UPDATE "tasks" SET "use_saved_logins" = true, "use_saved_identity" = true WHERE "use_saved_logins" = false OR "use_saved_identity" = false;
UPDATE "conversations" SET "use_saved_logins" = true, "use_saved_identity" = true WHERE "use_saved_logins" = false OR "use_saved_identity" = false;
