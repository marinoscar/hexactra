-- Agent files (#1135, E57.2): every file the agent holds, one row per file. Adds only this table.

-- CreateTable
CREATE TABLE "agent_files" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "handle" VARCHAR(24) NOT NULL,
    "run_id" UUID,
    "chat_id" UUID,
    "trial_id" UUID,
    "source" VARCHAR(12) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "content_type" VARCHAR(128) NOT NULL DEFAULT 'application/octet-stream',
    "mismatch" BOOLEAN NOT NULL DEFAULT false,
    "size" BIGINT NOT NULL DEFAULT 0,
    "sha256" VARCHAR(64),
    "origin_domain" VARCHAR(253),
    "state" VARCHAR(8) NOT NULL DEFAULT 'pending',
    "failure_code" VARCHAR(24),
    "storage_key" VARCHAR(200),
    "expires_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ,

    CONSTRAINT "agent_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_files_user_id_handle_key" ON "agent_files"("user_id", "handle");

-- CreateIndex
CREATE INDEX "agent_files_user_id_state_expires_at_idx" ON "agent_files"("user_id", "state", "expires_at");

-- CreateIndex
CREATE INDEX "agent_files_run_id_idx" ON "agent_files"("run_id");

-- CreateIndex
CREATE INDEX "agent_files_trial_id_idx" ON "agent_files"("trial_id");

-- CreateIndex
CREATE INDEX "agent_files_expires_at_idx" ON "agent_files"("expires_at");

-- AddForeignKey
ALTER TABLE "agent_files" ADD CONSTRAINT "agent_files_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
