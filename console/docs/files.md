# Agent files: the store

**Status:** the store only (E57.2, #1135, epic E57 #1133). There is no tool, route or page yet: retention is #1136, the API, SDK, CLI and MCP tools are #1137, the Files page is #1138, the agent's file tools are #1146. The owner guide is written by #1162 and replaces this status line. Decisions: [decisions/agent-files.md](decisions/agent-files.md) (console) and [../../docs/decisions/agent-files.md](../../docs/decisions/agent-files.md) (fabric). Threats: [security-files.md](security-files.md).

Every file the agent holds (a download, a file the owner gave it, a file from a connected account, a mail attachment, a file from an added tool, a saved web response) is kept in one place: `AgentFilesService` (`console/apps/api/src/agent-files/`).

## What a stored file is

- One row in `agent_files` and one object under `agent-files/<userId>/<fileId>`. The key holds ids only, never the file's name.
- **Owner-wide.** A file from one run or chat can be used by a later one while it lives. Each file records the run or chat that made it.
- **Temporary.** A file expires `files.keepHours` (24 by default) after it was stored. `expiresAt` is written once, at creation. Nothing extends it, and a file past it is gone for every read even before the retention job removed it.
- **Data.** Never an instruction, never a permission. Its name is text a page controls.
- **Never opened or run.** The store reads the first bytes to tell the type, and nothing else.
- **Never in telemetry.** A log line, a span and a metric carry no file name, no domain, no handle and no id. The audit event carries the file id, source, size and run id.

The model and the owner name a file by its **handle**: `file_` and ten hex digits (`file_ab12cd34ef`). A handle is unique per owner. Every method takes an id or a handle.

## Settings

System settings, namespace `files` (Administration; the settings page is #1136):

| Key | Default | Range | Meaning |
|---|---|---|---|
| `files.enabled` | `true` | | Off: every store method answers `FILES_OFF` and writes nothing; no file tool is offered (#1146). |
| `files.keepHours` | `24` | 1 to 720 | How long a file lives. Applies to files created afterwards. |
| `files.maxFileMb` | `500` | 1 to 500 | The largest one file may be. A longer stream is aborted while it is written. |
| `files.ownerQuotaMb` | `5120` | 1 to 1,048,576 | The most one owner may hold at a time. Ready, unexpired files count; a benchmark trial's files count against their user. |

A stored value that is missing or malformed takes its default, field by field.

## The table

`agent_files` (`console/apps/api/prisma/fragments/agent-files.prisma`):

| Column | Notes |
|---|---|
| `id` | uuid |
| `user_id` | the owner; deleted with the user |
| `handle` | `file_` and the first ten hex digits of `id`; unique per owner |
| `run_id`, `chat_id` | the run or chat that made it; no foreign key. Deleting a run keeps the file and clears its `run_id` (`RunDeleteService`); #1136 changes that to deleting the run's files |
| `trial_id` | set for a benchmark trial's file |
| `source` | `download`, `owner`, `account`, `mail`, `mcp`, `web`, `generated`, `benchmark` |
| `name` | sanitised, at most 200 characters; the original is not kept |
| `content_type` | sniffed from the first bytes |
| `mismatch` | the sniffed type disagrees with the name's extension |
| `size`, `sha256` | computed while streaming |
| `origin_domain` | the registrable domain only; null for the owner's files |
| `state` | `pending`, `ready`, `failed`, `deleted` |
| `failure_code` | why a write failed: `FILE_TOO_LARGE`, `QUOTA_EXCEEDED`, `STORAGE_UNAVAILABLE`; null when the source stream broke off |
| `storage_key` | `agent-files/<userId>/<id>` while an object may exist; null once the object is known to be gone |
| `expires_at` | `created_at + files.keepHours`, fixed at creation |
| `created_at`, `deleted_at` | |

Indexes: `(user_id, handle)` unique, `(user_id, state, expires_at)`, `(run_id)`, `(trial_id)`, `(expires_at)`.

## The service

`AgentFilesService`, exported by `AgentFilesModule`. Streams only: a file is never held whole.

Every method takes a `FileOwner`: `{ userId, trialId? }`. Without `trialId` it is the owner's own files; with it, that benchmark trial's files only. The two never see each other's files. Every read goes through `PrismaService.forUser`.

| Method | Does |
|---|---|
| `create(owner, { source, name, runId?, chatId?, origin?, expectedSize? })` | A `pending` row, no bytes. Sanitises the name, keeps the registrable domain of `origin`, fixes `expiresAt`. |
| `write(owner, ref, stream, { maxBytes? })` | Stores the bytes of a `pending` file and makes it `ready`. Computes size and sha256, sniffs the type, enforces the cap and the quota while streaming. |
| `put(owner, input, stream, opts?)` | `create` then `write`. |
| `open(owner, ref)` | `{ meta, stream }` of a `ready` file. The caller consumes or destroys the stream. |
| `get(owner, ref)` | One file's record, whatever its state (not `deleted`). |
| `list(owner, { runId?, chatId?, source?, limit?, cursor? })` | `{ items, nextCursor }`: the `ready`, unexpired files, newest first. 50 by default, 200 at most. |
| `usage(owner)` | `{ files, bytes, quotaUsedBytes, quotaBytes, maxFileBytes }`. |
| `remove(owner, ref)` | Deletes now: the row becomes `deleted`, then the object is removed. |
| `available()` | Whether `files.enabled` is on and there is storage. |
| `settings()` | The `files` settings in force. |

A record (`AgentFileMeta`) never holds the bytes or the storage key.

### Errors

A closed list, thrown as `AgentFileError` with a `code`. The message is a fixed sentence; a provider's words are never passed on.

| Code | When |
|---|---|
| `FILE_NOT_FOUND` | No such file for this owner and scope; a `pending` or `failed` file was opened; a file was deleted. |
| `FILE_EXPIRED` | The file is past `expiresAt`. |
| `FILE_TOO_LARGE` | The stream passed `files.maxFileMb` (or the caller's `maxBytes`), or the announced size is over it. |
| `QUOTA_EXCEEDED` | The owner has no room left. |
| `FILES_OFF` | `files.enabled` is off. |
| `STORAGE_UNAVAILABLE` | The storage slice is off, or the provider failed. |

When the stream being stored breaks off (the fabric closed the transfer), `write` marks the row `failed`, removes what was stored and throws **the stream's own error**: it is the caller's stream, and the caller has its own code for it.

### The size cap and the quota

- The cap is checked on every chunk. Above it the write stops at once, the partial object is deleted and the row is `failed` with `FILE_TOO_LARGE`.
- The quota is checked at `create`, every 16 MiB while streaming, and once more at the end under a lock per owner (`pg_advisory_xact_lock`). Of two concurrent writes that together exceed the quota, exactly one succeeds.

### Names and types

- **Name:** one rule list, `@app/shared/file-name` (`console/packages/shared/file-name.js`), re-exported by `agent-files/file-name.ts`. It keeps the last path segment, removes control, bidirectional and invisible characters, replaces characters a file system refuses, collapses whitespace, drops leading dots, prefixes a reserved device name (`CON.txt` becomes `_CON.txt`), clips to 200 characters keeping the extension, and turns an empty name into `file`. The Chrome extension applies the same rules from a generated copy, `packages/contracts/file-name-rules.json` (`node scripts/gen-file-name-rules.mjs`; CI fails when it is stale). The copy also holds the cases every implementation must pass.
- **Type:** `agent-files/file-type.ts` compares the first 4,100 bytes with known signatures (`magic-bytes.js`). The name's extension may choose among the formats the bytes allow (a ZIP named `.docx`), never outside them. Bytes with no signature that are valid text get a text type, chosen by the extension among text types (`.csv`, `.json`), otherwise `text/plain`. Anything else is `application/octet-stream`. `mismatch` is true when the extension is a known one and stands for another type (a PNG named `report.pdf`).

### Storage

The store uses the platform `StorageProvider` through a three-method port (`agent-files.objects.ts`: `put`, `get`, `delete`). `provider.upload` streams (the S3 driver sends a multipart upload part by part), so no seam request was needed. The prefix `agent-files/` is registered in `platform/storage/storage-prefixes.ts`: the storage purge and the factory reset remove it, and a user's files go with the user.

`RunArtifactStore` is not used: it holds whole objects in memory and guesses a picture type from the key. It stays for run screenshots, reports and recording parts.

### Telemetry

- Spans `agent_files.write` and `agent_files.open`, attributes `agent_files.source`, `agent_files.size_bucket` (`empty`, `lt_1mb`, `lt_10mb`, `lt_100mb`, `lt_500mb`, `gte_500mb`) and `agent_files.outcome` (`ok`, a code in lowercase, or `source_failed`).
- Metrics `app.agent_files.bytes{source}`, `app.agent_files.count{state}` (`ready`, `failed`, `deleted`) and `app.agent_files.rejected{reason}`.
- Audit events `agent_file.created` (when a file becomes ready) and `agent_file.deleted`: target `agent_file`, with file id, source, size and run id.

## What is not here yet

- **The retention job** (#1136). Until it runs, an expired file cannot be read but its row and object remain. It finds leftover objects by `state = 'deleted'` (or `failed`) with `storage_key` not null.
- **Range reads** (#1137). `open` returns the whole object.
- **Routes, the Files page, the tools** (#1137, #1138, #1146).
