-- E59.7: the weekly run review, one row per owner and week (counts, codes, run ids; never `reasoning`).
CREATE TABLE "run_reviews" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "week_start" VARCHAR(10) NOT NULL,
    "time_zone" VARCHAR(64) NOT NULL,
    "review" JSONB NOT NULL,
    "computed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notified_at" TIMESTAMPTZ,

    CONSTRAINT "run_reviews_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "run_reviews_user_id_week_start_key" ON "run_reviews"("user_id", "week_start");

ALTER TABLE "run_reviews" ADD CONSTRAINT "run_reviews_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
