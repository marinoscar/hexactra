-- E59.4 (#1295): text-message sign-in codes through the Android app, with the owner's permission. A paired phone (its personal access
-- token's id, never the value) and the code questions it may answer (the site the browser was on). New tables only; no code is stored.

-- CreateTable
CREATE TABLE "phone_code_devices" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_id" VARCHAR(64) NOT NULL,
    "label" VARCHAR(100) NOT NULL,
    "last_used_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "phone_code_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "phone_code_asks" (
    "question_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "site" VARCHAR(253) NOT NULL,
    "answered_at" TIMESTAMPTZ,
    "device_id" UUID,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "phone_code_asks_pkey" PRIMARY KEY ("question_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "phone_code_devices_token_id_key" ON "phone_code_devices"("token_id");

-- CreateIndex
CREATE INDEX "phone_code_devices_user_id_idx" ON "phone_code_devices"("user_id");

-- CreateIndex
CREATE INDEX "phone_code_asks_user_id_created_at_idx" ON "phone_code_asks"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "phone_code_devices" ADD CONSTRAINT "phone_code_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "phone_code_asks" ADD CONSTRAINT "phone_code_asks_question_id_fkey" FOREIGN KEY ("question_id") REFERENCES "questions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "phone_code_asks" ADD CONSTRAINT "phone_code_asks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
