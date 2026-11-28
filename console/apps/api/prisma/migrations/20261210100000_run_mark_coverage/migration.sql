-- E55.5 (#1109): what the numbered marks covered over a run's page screenshots, counts only. Additive and nullable: existing runs get null.
-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "mark_coverage" JSONB;
