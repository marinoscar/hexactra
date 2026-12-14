-- E64.21 (#1524): an AI app's runs may place phone calls only while the owner switches this on for that app.
-- Off by default, for every app (a new one and one saved before): the app writes the goal, so Hexactra cannot tell a number the owner gave
-- from one the app chose.

-- AlterTable
ALTER TABLE "connected_app_settings" ADD COLUMN "allow_calls" BOOLEAN NOT NULL DEFAULT false;
