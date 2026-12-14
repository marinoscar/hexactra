-- E64.6 (#1509, epic E64 #1503): phone calls. New tables only: a run's calls, their masked call transcript turns and the table for a
-- call's audio (rows written by E64.19). No column of an existing table changes. The full phone number is never stored.

-- CreateTable
CREATE TABLE "run_calls" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "step_seq" INTEGER NOT NULL,
    "to_masked" VARCHAR(32) NOT NULL,
    "to_hash" VARCHAR(64) NOT NULL,
    "language" VARCHAR(16) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'dialing',
    "outcome" VARCHAR(16),
    "started_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answered_at" TIMESTAMPTZ,
    "ended_at" TIMESTAMPTZ,
    "talk_seconds" INTEGER NOT NULL DEFAULT 0,
    "hold_seconds" INTEGER NOT NULL DEFAULT 0,
    "cost_usd" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "cost_known" BOOLEAN NOT NULL DEFAULT true,
    "telephony_provider" VARCHAR(40) NOT NULL,
    "voice_model_provider" VARCHAR(40) NOT NULL,
    "engine_provider" VARCHAR(40) NOT NULL,
    "voice_model" VARCHAR(80) NOT NULL,
    "summary" VARCHAR(1000),
    "reported" JSONB NOT NULL DEFAULT '{}',
    "joined_by_owner" BOOLEAN NOT NULL DEFAULT false,
    "recorded" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "run_calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "run_call_turns" (
    "id" UUID NOT NULL,
    "call_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "speaker" VARCHAR(8) NOT NULL,
    "text" VARCHAR(2000) NOT NULL,
    "masked" INTEGER NOT NULL DEFAULT 0,
    "at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_call_turns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "run_call_recordings" (
    "id" UUID NOT NULL,
    "call_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "status" VARCHAR(12) NOT NULL DEFAULT 'recording',
    "object_key" VARCHAR(500),
    "bytes" BIGINT NOT NULL DEFAULT 0,
    "duration_ms" INTEGER NOT NULL DEFAULT 0,
    "mime" VARCHAR(64) NOT NULL DEFAULT 'audio/ogg',
    "note" VARCHAR(64),
    "started_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "run_call_recordings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "run_calls_run_id_started_at_idx" ON "run_calls"("run_id", "started_at");

-- CreateIndex
CREATE INDEX "run_calls_user_id_created_at_idx" ON "run_calls"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "run_call_turns_call_id_seq_key" ON "run_call_turns"("call_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "run_call_recordings_call_id_key" ON "run_call_recordings"("call_id");

-- CreateIndex
CREATE INDEX "run_call_recordings_status_created_at_idx" ON "run_call_recordings"("status", "created_at");

-- CreateIndex
CREATE INDEX "run_call_recordings_user_id_created_at_idx" ON "run_call_recordings"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "run_calls" ADD CONSTRAINT "run_calls_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_calls" ADD CONSTRAINT "run_calls_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_call_turns" ADD CONSTRAINT "run_call_turns_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "run_calls"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_call_recordings" ADD CONSTRAINT "run_call_recordings_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "run_calls"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_call_recordings" ADD CONSTRAINT "run_call_recordings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
