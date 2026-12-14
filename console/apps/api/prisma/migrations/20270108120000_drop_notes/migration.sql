-- Remove My notes, the starter's sample feature (E63.1, #1494).
--
-- DESTRUCTIVE: every stored note is deleted with its table. Notes were never
-- read by the agent and were not part of Hexactra.
DROP TABLE IF EXISTS "notes";

-- The sample's permissions: the seed no longer declares them. Their role
-- grants go with them (`role_permissions` cascades).
DELETE FROM "permissions" WHERE "name" IN ('notes:read', 'notes:write');

-- The sample's settings namespace, no longer registered.
UPDATE "system_settings" SET "value" = "value" - 'notes' WHERE jsonb_typeof("value") = 'object' AND "value" ? 'notes';

-- The sample's credential purpose (`notes_webhook`), no longer registered.
DELETE FROM "credentials" WHERE "purpose" = 'notes_webhook';

-- Queued archive jobs whose handler is gone (a worker would fail them). Finished jobs stay as history.
DELETE FROM "jobs" WHERE "type" = 'notes.archive' AND "status" = 'pending';
