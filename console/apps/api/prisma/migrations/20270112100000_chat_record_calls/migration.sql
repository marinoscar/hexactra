-- #1599: the chat's Record call audio switch.

-- AlterTable
ALTER TABLE "conversations" ADD COLUMN     "record_calls" BOOLEAN NOT NULL DEFAULT false;
