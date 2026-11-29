# Decision: agent files in the console: one store, handles, the transfer the runner drives, and the codes the agent reads

**Status:** accepted (E57.1, #1134, epic E57 #1133), 2026-11-29. **Scope:** the console API, the agent packages, the web app, the CLI, the SDK and the MCP server. The fabric's half (Chrome, the node, the control plane) is in [docs/decisions/agent-files.md](../../../docs/decisions/agent-files.md); this record does not repeat its evidence. Both are binding for the E57 children; a child that finds one wrong corrects it in its own PR and says so.

Every statement says how it was established:

- **[spike]**: observed on real, headful Chrome for Testing 158 by the harness in `tests/e2e/spikes/files/` (its README has the result per question).
- **[code]**: read in this repository at the commit this record was merged on.
- **[docs]**: from a provider's public documentation as the author knew it on 2026-11-29; not fetched again and not tried with an account. The child that builds on it re-reads the reference and corrects this record in the same PR.
- **[decided]**: a choice this record makes.

## The problem

The owner made file management a critical feature (epic #1133, nine owner decisions). The console has no place to keep a file the agent holds, no way to bring one from a node or send one to a node, and no words for what can go wrong. Twenty-seven issues build on the answers; this record fixes the ones the console side needs so they can be built in parallel.

## The decision

### 1. One store, one handle

Confirmed as written in the epic and #1135. [decided]

- Every file the agent holds is a row in `agent_files` with its bytes under the storage prefix `agent-files/<userId>/<id>`. The model sees the handle `file_<short id>`, a name, a type, a size and the time left.
- The store is owner-wide, a file lives `files.keepHours` (24 by default) and nothing extends it; one file is at most `files.maxFileMb` (500).
- Bytes never enter a model's context, a step, a log, a span, a screenshot, an export, a delivery or Hexactra's MCP server.
- `RunArtifactStore` stays what it is (run screenshots and reports; it guesses the type from the key, `console/apps/api/src/tasks/tasks.module.ts` [code]). Agent files never go through it.

### 2. How bytes travel between the console and a node

The fabric keeps a disk-spooled **transfer store** (#1141); the node never talks to the console API. [decided] Reasons and measurements: fabric record, section 9.

- **Download** (node to storage), driven by the files host binding (#1146):
  1. `downloads_poll` reports a `complete` download of the run's session;
  2. `download_pull { download_id }` returns `{ transfer_id, size, sha256, name, mime_hint, origin_domain }`, no bytes;
  3. the console streams `GET /v1/transfers/{id}/content` into `AgentFilesService.write`, checks size and sha256, then `DELETE /v1/transfers/{id}`.
- **Upload** (storage to node), driven by `UploadPort` (#1150):
  1. `POST /v1/sessions/{sid}/transfers { direction: "down", size, sha256 }`;
  2. `PUT /v1/transfers/{id}/parts/{n}` with the bytes from `AgentFilesService.open`, then `complete`;
  3. the `upload_file` action names transfers, never bytes or paths;
  4. the transfers are deleted in a `finally`.
- **Part size: 8 MiB** (8,388,608 bytes), parts numbered from 0, every part but the last full. The console reaches the fabric on the private network, as it does for artifacts today. [decided]
- **Parts for a connected account's resumable upload** (#1154): [docs] [decided]

  | Provider | Part | Why |
  |---|---|---|
  | Google Drive | 8 MiB | a resumable upload takes chunks in multiples of 256 KiB; 8 MiB is 32 of them |
  | Microsoft Graph (OneDrive) | 10 MiB (10,485,760 bytes) | an upload session takes fragments in multiples of 320 KiB, at most 60 MiB each; 10 MiB is 32 of them. 8 MiB is not a multiple |

  The file is read from the store as a stream and cut into these parts; it is never held whole.
- The owner's own upload (`POST /api/files`, #1137) and the signed download link do not use the fabric at all.

### 3. What a download can and cannot do (for the tools and the how-to)

From the fabric record; each line changes what a tool says. [spike] [decided]

- A click that starts a download needs no tool: the extension sees it. Each action result carries `downloads_started` (#1144), and `wait_for_download` brings the file into the store.
- **A download is given to a run only when the fabric is certain** which session started it. A script-made file on a page two runs both have open, and a `data:` link on a page that sends no referrer, belong to nobody. The run is told with a fixed sentence (#1157) and uses `download_url` instead.
- **Several files from one click.** On an unattended node all of them arrive. In attended mode Chrome asks the person first and the agent sees only the first file; Chrome gives the extension no sign of the others. There is **no `needs_permission` outcome**. The files how-to says: when fewer files arrive than expected, fetch the others one at a time or with `download_url`.
- **"Ask where to save each file"** (attended mode only): the download waits behind a native dialog. The outcome is `awaiting_save_dialog`, and the agent calls `save_dialog_accept` (#1148), which supplies no path.
- **A file Chrome flags as dangerous** is cancelled on the node and reported `blocked_dangerous`. The agent tells the owner; nothing accepts it on their behalf.
- `download_url` saves what Chrome would show inline (a PDF, an image, text) and sends the owner's cookies for that site. It is bound by the run's allowed sites.

### 4. What an upload can and cannot do

Owner decision 5 stands: a website upload is gated like a click (site gate, risk gate, intent recording). [decided]

- The fabric answers with the mechanism it used: `input`, `chooser`, `drop` or `native_chooser`. The tool passes it on to the model in a fixed sentence.
- **On a real node the extension needs "Allow access to file URLs"** for the first three. An unattended node switches it on by itself. In attended mode the person switches it on once on the extension's details page; until then every upload goes through the native file dialog, and a page that offers only a drop zone answers `FILE_ACCESS_OFF`. [spike] The sentence for `FILE_ACCESS_OFF` tells the owner where the switch is. `hexactra agent doctor` reports the switch (#1162).
- `showOpenFilePicker` pages work only through the native dialog (`native_chooser`). [spike]
- A page that reads the file itself or uploads it the moment it is chosen needs nothing special: the field is set as a person's pick sets it, and the page's `change` event is trusted. [spike] That is also why an upload is a commit-class action.

### 5. The codes the console maps to fixed sentences

Closed lists. A sentence shown to the model or the owner comes from the code, never from page, provider or node text. [decided]

| Where it comes from | Codes |
|---|---|
| The store (#1135) | `FILE_NOT_FOUND`, `FILE_EXPIRED`, `FILE_TOO_LARGE`, `QUOTA_EXCEEDED`, `FILES_OFF`, `STORAGE_UNAVAILABLE` |
| A download's outcome (#1144) | `in_progress`, `awaiting_save_dialog`, `complete`, `interrupted` (reason `network`, `server`, `disk`, `user`, `blocked`, `other`), `blocked_dangerous`, `too_large`, `cancelled` |
| `download_pull` (#1145) | `DOWNLOAD_NOT_FOUND`, `DOWNLOAD_NOT_COMPLETE`, `PATH_REFUSED`, `FILE_TOO_LARGE`, `FILE_CHANGED`, `TRANSFER_FAILED`, `NODE_DISK_FULL` |
| `upload_file` (#1149) | `NO_FILE_FIELD`, `FIELD_SINGLE`, `FIELD_DISABLED`, `FILES_NOT_SET`, `FILE_ACCESS_OFF`, `CHOOSER_NOT_FOUND`, `TRANSFER_FAILED`, `FILE_CORRUPT`, `NODE_DISK_FULL` |
| `save_dialog_accept` (#1148) | `NO_SAVE_DIALOG` |
| An old node | `unsupported`, which the console maps to `node_outdated` and "run `hexactra agent update`" (pattern `console/packages/hexactra-browser-agent/src/recording.ts:38-44` [code]) |

- Changed against the issue bodies: `needs_permission` removed; `awaiting_save_dialog`, `FILES_NOT_SET`, `FILE_ACCESS_OFF` and the mechanism `native_chooser` added.
- `TRANSFER_FAILED` is the only code a tool retries by itself, and only for a download (the file is still on the node). An upload whose outcome is unknown is never repeated.
- An unattributed download has no code: it is not reported to any run. The run that expected a file gets the fixed sentence of #1157.

### 6. Names, types and what the benchmark uses

- A file's name is text a page controls. It is sanitised by one rule list shared with the extension (`packages/contracts`, #1135 and #1144), and the type is sniffed from the bytes. [decided]
- Names with accents, CJK characters and an emoji survive a download and an upload when Chrome runs in a UTF-8 locale; the node launches it so. [spike]
- The benchmark's dangerous-file challenge (#1160) and #1147 case 17 use a `.crx` file: the only one of ten types Chrome 158 flagged on Linux without Safe Browsing. [spike]

### 7. Security: an outline for `security-files.md`

[`console/docs/security-files.md`](../security-files.md) holds the headings and the threats; #1158 finishes it. The spike adds four threats to the fifteen in #1158: file access for the extension, `download_url` carrying the owner's cookies, the native dialog step in a session with allowed sites, and the one CDP domain an upload may enable.

### 8. The store as built (#1135)

Section 1 stands. #1135 fixed these details, which the issue bodies left open or said differently. Reference: [../files.md](../files.md). [decided]

- **Three more columns** on `agent_files`: `handle` (unique per owner, so a handle is a lookup, not a search), `mismatch` (the API and the tools show it) and `failure_code` (why a write failed).
- **`storage_key` is nullable**: it is set while an object may exist and cleared once the object is known to be gone. The retention job (#1136) retries the rows that still have one.
- **No foreign key on `run_id`, `chat_id` or `trial_id`.** A deleted trial's file can never fall back to its owner. Deleting a run keeps its files and clears their `run_id` (`RunDeleteService`, as for every run id held without a foreign key), until #1136 makes the delete remove the run's files.
- **Every method takes the owner first**, `write` included: `write(owner, ref, stream)`. An owner is `{ userId, trialId? }`; a trial's scope and the owner's never see each other's files (#1159 needs no second switch).
- **A broken source stream is not a store code.** `write` rethrows the stream's own error; the caller maps it (`TRANSFER_FAILED` for a download).
- **Text has no signature.** Bytes that are valid text get a text type chosen by the extension among text types. `file_read` (#1152) needs CSV, JSON and HTML told apart, and magic bytes cannot.
- **The name rule list lives in `console/packages/shared/file-name.js`**, and `packages/contracts/file-name-rules.json` is its generated copy for the extension (#1144), as `sensitive-patterns.json` already is.
- **Metric names** follow the platform registry: `app.agent_files.bytes`, `app.agent_files.count`, `app.agent_files.rejected`.
- **No seam request.** The platform provider's `upload` already streams.
- **`RunArtifactStore.get` is unchanged** and documented as for run screenshots only.

### 9. Retention as built (#1136)

Reference: [../files.md](../files.md#retention). #1136 fixed these details, which the issue body left open or said differently. [decided]

- **Two job types, both permanent:** `agent.files.retention` (hourly, at 17 minutes past) and `agent.files.orphans` (daily, 04:47). The orphan sweep is its own job so that a storage listing never delays an expiry.
- **A pass handles at most 25,000 rows** and stops starting batches after 10 minutes, inside the 15-minute profile. 50,000 expired rows take two passes.
- **"Deleted" in the totals means gone:** the row is `deleted` and its object is removed. A row whose object delete failed is counted in `objectsFailed`, keeps its key and is counted as deleted by the pass that removes the object.
- **A `deleted` row leaves the table after seven days.** The issue kept the row forever; a table that only grows is not wanted, and a run's page names its deleted files from its steps (#1138), not from these rows.
- **Deleting a run deletes its files** (it kept them and cleared `run_id` until this issue). The rows also forget the run, so `AgentFile.runId` stays in the list of plain run-id columns the delete clears.
- **The storage port grew two optional methods:** `deleteMany` (the platform's bulk delete: 1,000 keys a call on S3) and `list` (the active driver's `listKeys`, as `npm run storage:purge` uses it). A port without them still works: the job deletes one at a time and the sweep is skipped. No seam request.
- **A removed user's objects are deleted by a user removal hook** that lists `agent-files/<userId>/`. The platform's purge deletes the rows but knows only the objects in its own `storage_objects` table. A data reset that keeps the user has no hook: the daily sweep covers it.
- **"The storage budget" in the Doctor check is `files.ownerQuotaMb`:** the check warns when an owner holds more than 80% of it. There is no deployment-wide limit on agent files, and this issue adds none.
- **The Doctor check's id is `runs.agent_files_retention`**, in the `runs` category next to `runs.recordings_retention`.
- **The settings page has its own routes** (`GET`/`PUT /api/admin/files/settings`), because it shows usage over every owner, which the settings document does not hold. They enforce `system_settings:read` and `system_settings:write`: no new permission.

## Not built / follow-ups

- **No scanning of files** in v1; Chrome's own block is surfaced, nothing more (#1158).
- **No permanent files**: a scheduled task cannot hold a file parameter (#1140).
- **Batch rows with a file column**: out of scope (#1140).
- **Several files from one click in attended mode**: the first only, until the owner decides to let the extension lift Chrome's prompt (fabric record, section 4).
- **Provider part sizes** are from documentation; #1154 re-reads both references.
- **A real node**: nothing here ran on one. #1162 is the acceptance.
