-- Run recordings report their stats (#1289): frames and the longest gap of the finished video.
ALTER TABLE "run_recordings" ADD COLUMN "frames" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "run_recordings" ADD COLUMN "longest_gap_ms" INTEGER NOT NULL DEFAULT 0;
