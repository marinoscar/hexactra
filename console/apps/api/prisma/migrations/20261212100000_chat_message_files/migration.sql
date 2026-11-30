-- E57.6 (#1140): the files the owner attached to a chat message. `chat_messages` does not change.
-- `file_id` is an `agent_files.id` without a foreign key: a file is deleted after its keep time, and the message then shows it is gone.
CREATE TABLE "chat_message_files" (
    "message_id" UUID NOT NULL,
    "file_id" UUID NOT NULL,

    CONSTRAINT "chat_message_files_pkey" PRIMARY KEY ("message_id","file_id")
);

CREATE INDEX "chat_message_files_file_id_idx" ON "chat_message_files"("file_id");

ALTER TABLE "chat_message_files" ADD CONSTRAINT "chat_message_files_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "chat_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
