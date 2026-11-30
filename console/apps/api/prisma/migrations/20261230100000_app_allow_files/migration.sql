-- E57.24 (#1158): an AI app's runs get the file tools (the owner's stored files are owner-wide) while the owner leaves this on for that app.
-- On by default, for every app (a new one and one saved before), as `allow_web_search`.

-- AlterTable
ALTER TABLE "connected_app_settings" ADD COLUMN "allow_files" BOOLEAN NOT NULL DEFAULT true;
