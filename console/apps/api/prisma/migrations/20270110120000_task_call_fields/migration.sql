-- E64.16 (#1519): the per-task opt-ins for phone calls, and the run's copy of the recording switch.

-- AlterTable
ALTER TABLE "runs" ADD COLUMN     "record_calls" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN     "allowed_numbers" VARCHAR(16)[] DEFAULT ARRAY[]::VARCHAR(16)[],
ADD COLUMN     "phone_instructions" VARCHAR(2000),
ADD COLUMN     "record_calls" BOOLEAN NOT NULL DEFAULT false;
