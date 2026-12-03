# Hexactra API Documentation

## Overview

Hexactra provides a RESTful HTTP API for browser automation, along with MCP (Model Context Protocol) tools for AI agents.

## Authentication

All endpoints (except `/health`) require authentication via Bearer token:

```
Authorization: Bearer <token>
```

Tokens are issued by the identity provider and include scopes for granular access control.

## Error Handling

Errors return JSON with structure:

```json
{
  "error": {
    "code": "INVALID_INPUT",
    "message": "Human-readable error message",
    "details": {},
    "request_id": "uuid"
  }
}
```

Error codes:
- `INVALID_INPUT` - Request validation failed
- `NOT_FOUND` - Resource not found
- `UNAUTHORIZED` - Authentication required/failed
- `FORBIDDEN` - Insufficient permissions
- `CONFLICT` - Resource already exists or state conflict
- `INTERNAL_ERROR` - Server-side error
- `TIMEOUT` - Operation timed out
- `SERVICE_UNAVAILABLE` - Service temporarily unavailable

## Idempotency

Mutating requests support the `Idempotency-Key` header. Repeated requests with the same key return the original response without re-executing the operation.

## API Endpoints

### System

#### Health Check
```
GET /health
```

Returns service health status.

### Sessions

#### List Sessions
```
GET /sessions
Scopes: sessions:read
```

#### Create Session
```
POST /sessions
Scopes: sessions:write
```

Body:
```json
{
  "profile_id": "uuid",
  "timeout_minutes": 30
}
```

### Goals

The fabric has no goals API. The early `POST /goals`, `GET /goals` and `GET /goals/{goalId}` routes (scopes `goals:read` and `goals:write`) were stubs that the router never mounted, and they have been removed together with the Rust planning loop. A goal is delegated to the console's agent loop (`POST /api/runs`, the `run_goal` MCP tool, `hexactra runs start`); the fabric only executes the browser actions that loop sends. See [decisions/one-agent-loop.md](decisions/one-agent-loop.md).

### Operations

#### List Operations
```
GET /operations
Scopes: operations:read
```

#### Get Operation
```
GET /operations/{operationId}
Scopes: operations:read
```

### Human handoffs

The early `/interaction-requests` and `/hitl/...` routes were never served and
have been removed. A person is asked for help through the remote control API's
handoffs (`POST /v1/sessions/{id}/handoffs`, `GET /v1/handoffs`,
`POST /v1/handoffs/{id}/respond`, and the `type_secret` action for secrets):
see [remote-control-api.md](remote-control-api.md#human-handoff). The
TypeScript SDK wraps them as `createHandoff`, `listHandoffs`, `getHandoff`,
`respondHandoff`, `cancelHandoff` and `typeSecret`.

### File transfers

Files of up to 500 MiB move between a node and the console by handle, in 8 MiB
parts, through the remote control API's transfer store
(`POST /v1/sessions/{id}/transfers`, `PUT /v1/transfers/{id}/parts/{n}`,
`POST /v1/transfers/{id}/complete`, `GET /v1/transfers/{id}/content` with
`Range`, `DELETE /v1/transfers/{id}`, and the node's own routes under
`/v1/hosts/{id}/`): see
[remote-control-api.md](remote-control-api.md#transfers). A control message
carries the handle, never the bytes.

## MCP Tools

The following MCP tools are available:

- `create_session` - Create a new browser session
- `list_sessions` - List active sessions
- `browser_request_human` - Ask a person for help (a human handoff)
- `browser_type_secret` - Type the answer of a `secret` handoff into the page
- `get_operation_status` - Get operation status
- `get_health` - Check service health

### The console's MCP endpoint

The tools above are the standalone Rust `hexactra-mcp` server (stdio, against a bare fabric; `api/mcp-schemas.json` is its authoritative tool list). It has no goal tools: goals are the console's. The Hexactra Console has its own MCP endpoint, `POST /api/mcp` (Streamable HTTP, stateless), with its own tool set: delegating goals (`run_goal`, `run_wait`, `run_status`, `run_cancel`, `task_*`, `schedule_*`), questions (`ask_human`, `inbox_*`), agent policies (`policy_*`), machines (`hosts_list`) and browser driving (`browser_*`, `browser_desktop_*`).
- **Authentication.** A personal access token (`pat_`) keeps every tool and the user's full authority. Hosted assistants (ChatGPT, Claude) sign in with OAuth 2.1 and receive an `oat_` token limited to the scopes the owner consented to; each tool names the scope that offers it, and a tool outside the consent starts a step-up (`403 insufficient_scope`). The server's OAuth is off until an administrator turns it on.
- **Contract.** Every tool has a title, a scope, an effect (`read`, `write`, `destructive`) and explicit annotations. The generated tool and scope tables, the protocol revisions, limits and errors are in [console/docs/mcp.md](../console/docs/mcp.md); the OAuth recipes per client are in [console/docs/hosted-clients.md](../console/docs/hosted-clients.md). `api/mcp-schemas.json` describes the standalone server only.

## Browser Actions

The authoritative list, with fields and results, is [remote-control-api.md, Actions](remote-control-api.md#actions). In short:
- **By element:** `navigate`, `click`, `type`, `type_secret`, `press`, `scroll`, `wait_for`, `text`, `elements`.
- **What the agent sees:** `screenshot` (with `marks`: numbered interactive elements), `desktop_screenshot`.
- **Trusted input by position:** `click_at`, `mouse`, `drag`, `scroll_at`, `type_keys`, `key`.
- **JavaScript:** `evaluate`, any script in the page.
- **The node's OS desktop:** `desktop_click`, `desktop_move`, `desktop_drag`, `desktop_type`, `desktop_key`, `desktop_scroll`.
- **Files (E57):** `upload_file` puts files into a page's file field by handle (a `down` transfer per file), never bytes in the message; the result names the mechanism used (`input`, `chooser`, `drop`, `native_chooser`).
- **Run recordings (#755):** `record_start`, `record_pull`, `record_pause`, `record_stop`: an opt-in, unmasked video of a tab, pulled in chunks.
- **Live view (#1300):** `live_frame`: the newest picture of the session's tab for the console's live view (a CDP screencast while someone asks), inline, never stored, run beside the session's other actions. Needs an agent that names the `live_frame` capability.
- **Downloads (E57.10, #1144):** `downloads_poll`, `download_url`, `download_cancel`, `download_release`: a session's own downloads, attributed by the extension; see [remote-control-api.md](remote-control-api.md#downloads). `download_pull` (E57.11, #1145) moves a finished one to an `up` transfer and removes it from the node; the result is a handle, a size and a sha256, never bytes ([remote-control-api.md](remote-control-api.md#pulling-a-download-off-the-node)). `print_pdf` (E57.14, #1148) saves the page as a PDF that becomes such a download ([remote-control-api.md](remote-control-api.md#saving-the-page-as-a-pdf)); `save_dialog_accept` and `save_pull` answer the operating system's Save dialog and move the saved file off the node, with no path and no name in the action ([remote-control-api.md](remote-control-api.md#the-native-save-dialog)).
- **Tabs and history:** `tabs`, `new_tab`, `activate_tab`, `close_tab`, `back`, `forward`, `reload`.

## Security Considerations

- Secrets (passwords, tokens, OTPs) are never logged or included in error messages
- User data is redacted before storage
- All sensitive operations require explicit user approval via HITL
- Network access is default-deny; only explicitly configured endpoints allowed

## Console API: agent policies

The Hexactra Console (`console/`) has its own REST API under `/api`, separate from the fabric API above. It authenticates with the console's access token or a personal access token and wraps responses in `{ "data": ... }`. The per-endpoint reference is its generated OpenAPI document at `/api/docs` (committed as `console/packages/sdk/openapi.json`). This section holds the conventions the document cannot: the concepts are in [console/README.md](../console/README.md#agent-policies).

### Policy endpoints

An agent policy sets a run's model tiers, budgets (each may be `null`, unlimited), stall detection and context settings. Permissions are `agent_policies:read` and `agent_policies:write`. A policy id is the UUID of one of your own policies, or `builtin:economy|balanced|thorough|unlimited`.

| Route | Does |
|---|---|
| `GET /api/agent-policies` | The built-ins and your own, each with `spec`, `version`, `isDefault`, `usage` and `hasNoHardStop` |
| `POST /api/agent-policies` | Create from a full `spec` (`400 POLICY_PIN_INVALID`, `409 POLICY_NAME_TAKEN`) |
| `GET /api/agent-policies/{id}` | Read one |
| `PATCH /api/agent-policies/{id}` | Edit; `If-Match: <version>` refuses a stale edit (`412 POLICY_VERSION_CONFLICT`); built-ins answer `403 POLICY_BUILTIN_READONLY` |
| `DELETE /api/agent-policies/{id}` | `409 POLICY_IN_USE` (details list the tasks and schedules) unless `?reassignTo=<id>`; `409 POLICY_IS_DEFAULT` |
| `POST /api/agent-policies/{id}/duplicate` | Copy any policy under a new name |
| `GET`, `PUT /api/agent-policies/default` | Read or set your default (`null` returns to `builtin:balanced`) |
| `GET /api/agent-policies/model-tiers/effective` | The models Fast, Standard and Frontier resolve to, with where each came from |
| `GET /api/agent-policies/export` | The portable file (`ids`, `includePins`) |
| `POST /api/agent-policies/import` | Import a file (`file`, `onConflict`) |

Tasks (`POST`/`PATCH /api/tasks`), schedules (`POST`/`PATCH /api/schedules`) and run starts (`POST /api/runs`, `POST /api/tasks/{id}/runs`) take `policyId`; `null` follows the next level (run, schedule, task, your default, `builtin:balanced`). The task fields `maxSteps`, `maxMinutes` and `model` are deprecated: sending one derives a personal `Task: <name>` policy and the response carries a `Deprecation: true` header. They are removed in the release after the one that introduced agent policies.

The deployment's model tiers, price table and budget ceilings are system settings (`browserAgentTiers`, `agentPricing`, `browserAgentCeilings`; `PATCH /api/system-settings`, `system_settings:write`), and each user's tier overrides and default policy are user settings (`browserAgent`).

### Export file format: `hexactra.agent-policies` version 1

`GET /api/agent-policies/export?ids=all|<id>,<id>&includePins=true|false` answers a JSON attachment `agent-policies-<yyyymmdd>.json` (not wrapped in `data`). `ids` defaults to `all`: the built-ins, then your own.

```json
{
  "kind": "hexactra.agent-policies",
  "formatVersion": 1,
  "exportedAt": "2026-11-17T12:00:00.000Z",
  "policies": [
    {
      "name": "Fare lookups",
      "description": "Cheap and quick",
      "spec": {
        "schemaVersion": 1,
        "models": { "startTier": "fast", "maxTier": "standard", "allowProviderFallback": true },
        "budget": { "maxActions": 40, "maxModelCalls": 80, "maxActiveMinutes": 10, "maxInputTokens": null, "maxOutputTokens": null, "maxCostUsd": 0.5, "warnAtPercent": 80 },
        "stall": { "maxConsecutiveFailures": 4, "maxRepeatedAction": 3, "noProgressActions": 10, "onStall": "nudge_then_escalate", "maxEscalations": 1 },
        "context": { "screenshotsKept": 1, "pruneBatch": 10, "callsPerChunk": 8, "observationChars": 6000 }
      }
    }
  ]
}
```

- **Contents.** Names, descriptions and specs only. No ids, user, version, timestamps, task usage or secret. `includePins=false` removes `models.pins`, so the file works on any deployment.
- **Import.** `POST /api/agent-policies/import` takes `{ "file": <the JSON>, "onConflict": "rename" | "skip" | "replace" }` and answers `{ created, replaced, skipped, warnings, errors }`. The import is one transaction: an invalid policy rejects the file (`400 POLICY_IMPORT_INVALID`, `details.errors` lists each). A newer `formatVersion` or `schemaVersion` is `400 POLICY_IMPORT_UNSUPPORTED_VERSION`; more than 100 policies or 256 KB is `413 POLICY_IMPORT_TOO_LARGE`.
- **Warnings.** `PIN_DROPPED` (a pin names a model this deployment cannot use; the pin is dropped) and `EXCEEDS_CEILING` (a budget above the deployment's ceilings; stored as written, held to the ceiling when a run uses it).

### Run fields

`GET /api/runs`, `GET /api/runs/{id}` and the `run` events of `GET /api/runs/{id}/stream` carry:

| Field | Meaning |
|---|---|
| `policy` | `{ id, name, version, source, builtin }` of the policy the run was snapshotted with; `source` is `run`, `schedule`, `task`, `user_default` or `system_default`. `null` until the run's first step |
| `budget` | `{ effective, used, percent, source, costKnown }`, each keyed by `actions`, `modelCalls`, `activeMinutes`, `inputTokens`, `outputTokens`, `cost`. `effective` is the policy's limit clamped by the deployment ceilings (`null` is unlimited; active time in minutes, cost in USD); `percent` is `null` for an unlimited budget; `source` is `policy` or `ceiling`. `null` until the first step |
| `stopReason` | Why the run ended: `finished`, `budget_actions`, `budget_model_calls`, `budget_active_time`, `budget_input_tokens`, `budget_output_tokens`, `budget_cost`, `stalled`, `cancelled`, `error` or `no_model`. `null` while it runs and on runs from before the field |
| `tier` | `{ start, max, current, escalations, model }`; `null` until the run starts |
| `currentTier` | The tier the run is on now (`fast`, `standard`, `frontier`); it rises when the run stalls and falls after progress |
| `escalations` | How many times a stall moved the run to a stronger tier |
| `costUsd`, `costKnown` | USD spent on model calls from the `agentPricing` table; `costKnown` false means a call had no price and `costUsd` is a lower bound |
| `modelCalls` | Provider round trips so far |

Tasks carry `spend30d` (runs, cost, tokens and the average cost of a successful run over 30 days).
