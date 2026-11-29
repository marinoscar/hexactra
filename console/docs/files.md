# Agent files: the store

**Status:** the store (E57.2, #1135) and its retention (E57.3, #1136), epic E57 #1133. There is no owner route, page or tool yet: the API, SDK, CLI and MCP tools are #1137, the Files page is #1138, the agent's file tools are #1146. The owner guide is written by #1162 and replaces this status line. Decisions: [decisions/agent-files.md](decisions/agent-files.md) (console) and [../../docs/decisions/agent-files.md](../../docs/decisions/agent-files.md) (fabric). Threats: [security-files.md](security-files.md).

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

System settings, namespace `files`. An administrator sets them under Administration → Browser agent → **Agent files** (`/admin/settings/agent-files`), which also shows what is stored now:

| Key | Default | Range | Meaning |
|---|---|---|---|
| `files.enabled` | `true` | | Off: every store method answers `FILES_OFF` and writes nothing; no file tool is offered (#1146). |
| `files.keepHours` | `24` | 1 to 720 | How long a file lives. Applies to files created afterwards; a lower value also shortens the files already held, on the next hourly pass, and a higher one never extends a file (see [Retention](#retention)). |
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
| `run_id`, `chat_id` | the run or chat that made it; no foreign key. Deleting a run deletes its files (`RunDeleteService`): the rows become `deleted` and forget the run, the objects are removed after the commit |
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
| `expires_at` | `created_at + files.keepHours`, fixed at creation. Only the retention job changes it, and only to an earlier time, when `files.keepHours` was lowered |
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

## Retention

Every stored file is gone `files.keepHours` after it was stored, on every path that can leave one behind (E57.3, #1136; `apps/api/src/agent-files/agent-files-retention.jobs.ts`).

**At read time.** `open`, `get`, `list` and `usage` treat a file past `expiresAt` as gone (`FILE_EXPIRED`), whether or not the job ran. A file is never served after its expiry.

**The hourly job, `agent.files.retention`** (17 minutes past every hour; the `@Cron` only enqueues it; 15 minutes, 2 attempts). It reads the table and the storage port directly, so it also runs while `files.enabled` is off. One pass:

1. **A lower `files.keepHours`** shortens the files already held: `expiresAt = min(expiresAt, createdAt + keepHours)`. A higher value changes no existing file.
2. **Rows past `expiresAt`** become `deleted`, 500 at a time, at most 25,000 per pass. So do a `pending` or `failed` row two hours after it was created: a write that never finished.
3. **Their objects are removed**, after the commit. A row forgets its `storageKey` only when its object is gone; an object that could not be deleted keeps its row's key and is tried again by the next pass. This step also takes the rows the owner's delete or a run's delete left with a key.
4. **A `deleted` row is forgotten** (removed from the table) seven days after its object went.

A pass stops starting batches after 10 minutes; the next hour goes on. Each pass writes one audit event, `agent_files.purged` (target `job`), with `keepHours`, `shortened`, `expired`, `deleted`, `bytes`, `objectsFailed` and `forgotten`. `deleted` and `bytes` count the files that are gone for good in that pass: row `deleted` **and** object removed. No name, handle, key or owner is in the event or in a log line.

**The daily orphan sweep, `agent.files.orphans`** (04:47 server time). It lists the objects under `agent-files/` and deletes each one that no row holds. A row holds an object while its `storageKey` names it, whatever its state, and a row is always written before its object, so an object with a row is never touched. A key under the prefix that is not `agent-files/<userId>/<fileId>` is counted and left alone. Storage that cannot list its keys is skipped. Audit event `agent_files.orphans_swept` with `supported`, `listed`, `deleted`, `failed`, `unrecognised`.

**The other paths:**

| Path | What happens |
|---|---|
| The owner deletes a file (`remove`) | The row is `deleted` at once, then the object; a failed object delete is retried by the hourly job. |
| A run is deleted (by hand, by filter, by run retention) | The files with that `run_id` become `deleted` in the same transaction and their objects are removed after the commit. Run retention needs no rule of its own: files expire long before a run does. |
| A user is removed (factory reset, offboarding) | The rows go with the user (the user-owned data registry). A removal hook (`agent-files.objects`) deletes everything under `agent-files/<userId>/` at once. |
| A user deletes their data but stays | The rows go with the data category; the objects are orphans and the daily sweep deletes them. |
| Factory reset, `npm run storage:purge` | The registered prefix `agent-files/` is purged. |

The node's and the fabric's own copies are not this job's: #1143 and #1141 delete theirs.

**The Doctor check `runs.agent_files_retention`** (Administration → Doctor) warns when the hourly job has not succeeded in 3 hours, and when an owner holds more than 80% of `files.ownerQuotaMb`. That setting is the only storage budget there is: nothing limits the deployment as a whole. Its data has the last pass's totals and the files and bytes stored now.

**The administrator's routes** (`apps/api/src/agent-files/agent-files-admin.controller.ts`): `GET /api/admin/files/settings` (`system_settings:read`) answers the four settings and `usage: { files, bytes, owners }` over every owner; `PUT /api/admin/files/settings` (`system_settings:write`) changes the fields sent and records the audit event `files.settings.changed` with the keys changed and the new values. They write the same document `/api/system-settings` does.

## What is not here yet

- **Range reads** (#1137). `open` returns the whole object.
- **Owner routes, the Files page, the tools** (#1137, #1138, #1146).
