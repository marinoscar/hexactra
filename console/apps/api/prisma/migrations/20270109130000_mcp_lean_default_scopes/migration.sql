-- E64.20 (#1523): a lean default MCP tool set. The tools that `runs:read` offered beyond following runs and listing tasks moved to new
-- opt-in scopes (`runs:analyze`, `schedules:read`, `policies:read`, `fleet:read`; apps/api/src/mcp/mcp.scopes.ts). An AI app connected
-- before keeps every tool it had: each live grant and token that holds `runs:read` gains the four scopes. Data only, idempotent (a scope
-- already held is not added twice) and order-preserving. Platform tables are written, never altered.

UPDATE "oauth_grants"
SET "scopes" = "scopes" || ARRAY(
  SELECT s FROM unnest(ARRAY['runs:analyze', 'schedules:read', 'policies:read', 'fleet:read']::text[]) AS s WHERE s <> ALL ("scopes")
)
WHERE 'runs:read' = ANY ("scopes") AND "revoked_at" IS NULL;

-- A token's scopes are its own (a refresh copies the refresh token's), limited to its grant's: both are widened, access and refresh alike.
UPDATE "oauth_tokens"
SET "scopes" = "scopes" || ARRAY(
  SELECT s FROM unnest(ARRAY['runs:analyze', 'schedules:read', 'policies:read', 'fleet:read']::text[]) AS s WHERE s <> ALL ("scopes")
)
WHERE 'runs:read' = ANY ("scopes") AND "revoked_at" IS NULL;

-- The step-up tools are no longer listed to OAuth apps by default (`mcp.advertiseStepUpTools`, now false): a stored document wrote the old
-- default (true) on its first save, so it is set to the new default once. An administrator can turn it back on (Administration -> AI app limits).
UPDATE "system_settings"
SET "value" = jsonb_set("value", '{mcp,advertiseStepUpTools}', 'false'::jsonb)
WHERE jsonb_typeof("value") = 'object' AND jsonb_typeof("value" -> 'mcp') = 'object' AND ("value" -> 'mcp') ? 'advertiseStepUpTools';
