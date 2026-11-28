-- E55.2 (#1095): a short AI title per run. Additive; existing runs get '' and show the task's name or the cut goal.
-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "title" VARCHAR(120) NOT NULL DEFAULT '';
