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
- **On a real node the extension needs "Allow access to file URLs"** for the first three. An unattended node switches it on by itself. In attended mode the person switches it on once on the extension's details page; until then every upload goes through the native file dialog, and a page that offers only a drop zone answers `FILE_ACCESS_OFF`. [spike] The sentence for `FILE_ACCESS_OFF` tells the owner where the switch is. `hexactra agent doctor` was to report the switch: **not built** (found by #1162, which drafted the follow-up); until then the `FILE_ACCESS_OFF` sentence is how the owner learns of it.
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
| `save_dialog_accept`, `save_pull` (#1148) | `NO_SAVE_DIALOG`, `SAVE_NOT_WRITTEN`, `SAVE_NOT_FOUND` (and the console's own `SAVE_BUSY`, `PDF_FAILED`; section 13) |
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

### 10. The tools and the host binding as built (#1146)

Reference: [../runner.md](../runner.md#agent-files-in-runs-e5712), the package's [README](../../packages/hexactra-files-agent/README.md). #1146 fixed these details, which the issue body left open or said differently. [decided]

- **`DownloadPort` has five methods, not four:** `release` beside `poll`, `pull`, `startUrl` and `cancel`. A download that ended without a file stays in the browser's list until it is released; without it every later wait would report it again.
- **`pull` takes the poll's view and a time limit and answers the stored file.** The whole of section 2's download (the pull, the transfer, the store, the check, the delete) is one port call: the package never sees a transfer.
- **Room is checked before the pull**, by creating the pending row with the announced size (`create` with `expectedSize`). A refusal (`FILE_TOO_LARGE`, `QUOTA_EXCEEDED`) leaves the file on the node, so the model can delete files and wait again.
- **The store does not check a hash it is given.** The binding compares the stored size and sha256 with the node's and deletes a file that differs: `FILE_CHANGED`.
- **The session's owner for the transfer routes is found by trying.** A run's session is opened for an owner only when it uses saved logins; a transfer is reached with `owner_id` for such a session and without it otherwise, and the fabric answers 404 for the wrong form. The binding tries the owner's id first and remembers what worked.
- **A pull is given at most ten minutes** (512 KiB a second and a minute, capped), and never more than is left of the job: a job is 30 minutes. A copy cut off reads as `TRANSFER_FAILED`, the file is still on the node and the next wait resumes the transfer (fabric record, section 9).
- **`downloads_started` reaches the model through a hook of the browser toolset** (`BrowserHooks.downloadsStarted`), not through a change of every tool: the browser toolset stays ignorant of files, and a host without agent files reads exactly what it read.
- **Stall detection needed no new rule:** the file reads became observation types, whose returned content already is progress.
- **The run-end drain is not a tool** and runs outside `executeTool`, on the footing of the run recording: after the loop, once, for a run with the file tools, never after the owner's Stop. Its steps have kind `files`.
- **A benchmark trial is offered the file tools in its own scope** (#1159; until then it was offered none). `fileOwnerOf` returns the trial's scope; the grader deletes the trial's files when it ends (`AgentFilesService.removeTrial`) and the retention pass sweeps the files of an ended trial. A trial's bytes count toward its owner's quota while they exist ([decisions/benchmark.md](benchmark.md#files-in-a-benchmark-1159)).
- **A hosted AI app's run is offered the file tools** like any run of its owner. #1146 added no per-app limit; #1158 added `allowFiles` (on by default; see "Safety, as built (#1158)").
- **The chat's own model has no file tool.** A chat's run has them. #1140 gives the chat files.
- **No refusal of an address that looks like it holds a secret.** A download link very often carries a signed token in its query; `download_url` sends the address as given and the step keeps it without its query, as `navigate` does.
- **`awaiting_save_dialog` names `save_dialog_accept`** "if you have that tool", because #1148 has not landed.
- **One more code than section 5 lists for a download:** `DOWNLOAD_FAILED` and `DOWNLOADS_UNAVAILABLE` (the extension's, #1144), `NOT_ALLOWED` (the browser refused the address under the allowed sites), `NODE_OUTDATED`, `NO_BROWSER`, and the general `UNAVAILABLE` and `ABORTED`.

### 11. The connection file port as built (#1153)

Reference: [../connections.md](../connections.md#the-connection-file-port) and its guide "Adding file transfer to a connection". #1153 fixed these details, which the issue body left open or said differently. [decided]

- **The port is reached through the hub** (`CapabilityHub.files(ctx)`), not as methods of `DocumentsCapability`: a stream cannot be validated against a result schema, so it has its own entry that runs the same gate.
- **The file codes are reasons of `CapabilityError`, not new capability codes.** `NOT_SHARED_WITH_APP` is `NOT_FOUND` with `details.reason`; `connectionFileCode(e)` gives the closed code. Everything keyed by the capability code list (deliveries, the web app) is unchanged.
- **The matrix declares the port in its own table** (`FILE_TRANSFER_MATRIX`), printed with the capability matrix in the docs and left out of `GET /api/connections/providers`, whose shape does not change.
- **`file_get` takes `connection` and `file_id`**, the names every other document tool uses, not `account` and `file`: the owner's "which account" answer is told to the model as "call again with connection set to", and `file` already means a stored file's handle in the files toolset.
- **The tool is its own file** (`tools/connections/files.ts`), not part of `docs.ts`, which would pass the 400-line limit.
- **The files toolset got a port, an error table and no tool:** `ConnectionFilesPort` (`ctx.ext.files.connectionFiles.save(...)`) is how a host tool stores a connection's stream, and `CONNECTION_FILE_SENTENCES` holds the six sentences. The tool stays in the app because it reaches a console service.
- **Three caps, each with its own sentence:** the port (`fileGetBytes`, `SOURCE_TOO_LARGE`), the store (`FILE_TOO_LARGE`, `QUOTA_EXCEEDED`) and the run (`connectionFileBytes`, `CONNECTION_FILE_CAP`), which is an optional field of the agent policy's context section beside the two read caps.
- **A declared size is checked three times before the content is read through** (the adapter against its cap, the run's allowance, the store's `create`); the provider's response is open by then and is closed at once.
- **Google native documents default to PDF**, and a binary file is never converted: `export_as` on one is refused unless the file already is that type.
- **Microsoft exports nothing.** Graph can convert some Office files to PDF, but not on every kind of account; it is left out until an experiment on real accounts.
- **A download that breaks off is started again, not resumed** (no `Range` request). The tool gives one file ten minutes at most.
- **The Google layer reads a file through `OutboundHttp.open`**, the streaming request #1156 added (the guards of `send`, the body unread); `GoogleHttp.stream` puts the token, the 401 refresh, the backoff and the typed errors around it, up to the first byte.
- **No real Google or Microsoft account was used.** Both adapters run against the repository's fakes; the points to confirm on real accounts are in [../connections.md](../connections.md#what-has-not-been-verified-and-what-the-owner-must-do).

### 12. Reading a file's text as built (#1152)

Reference: [../files.md](../files.md#reading-a-files-text), `apps/api/src/agent-files/extract/`, the package's [README](../../packages/hexactra-files-agent/README.md). [decided]

**The parsers, and why these.** No dependency was added: every parser was already in the API image, and none has a native part or an install script.

| For | Parser | Licence | Notes |
|---|---|---|---|
| PDF | pdf.js through `unpdf` 2.x (already used by `web_fetch` and the report tests) | MIT (`unpdf`), Apache-2.0 (pdf.js, bundled) | Used as a parser only. `isEvalSupported: false`, no font face, no system fonts, no XFA. A document's scripts run only in a sandbox a viewer sets up; none is set up. |
| HTML, and the XML parts of Word and Excel files | `htmlparser2` 10.x (already used by `web_fetch`) | MIT | A tokeniser. In XML mode it has no DTD processor: it defines and expands no entity of the document, and fetches nothing. A part with a DOCTYPE is refused. |
| The ZIP container of `.docx` and `.xlsx` | our own reader of the central directory, and Node's `zlib` (raw inflate, streamed) | Node's | About 150 lines. Written here because the guards are the point: nothing a ZIP library offers checks declared sizes while it inflates, and none was already in the image. |
| Text encodings | `TextDecoder` (Node, ICU) | Node's | A byte order mark, else valid UTF-8, else UTF-16 without a mark, else Windows-1252. |

Not chosen: `xlsx` (SheetJS) on npm is an old release with known advisories, its maintained builds are not on npm; `exceljs` and `mammoth` bring their own ZIP and XML stacks and read far more of a package than its text; `pdf-parse` wraps an old pdf.js.

**What is read of a Word or Excel file is decided by name, part by part.** Word: the package's relationships and the main document part. Excel: the workbook, its relationships, the styles, one sheet, the shared strings. A macro project, an embedded object, a linked workbook, a connection, a drawing and every relationship marked external are never inflated; a test reads the list of entries that were (`ExtractDebug.entriesRead`).

**The bounds.** Each extraction runs in a worker thread of its own (`worker-host.ts`):
- **Input:** `files.fileReadMaxMb` (50 by default). A longer text file is read up to there and the result says so; a longer PDF, Word, Excel or HTML file is `TOO_LARGE_TO_READ` before a byte leaves storage.
- **Time:** 20 seconds, then `terminate`, which a busy loop cannot refuse.
- **Memory:** a watch asks the thread for its heap and buffer sizes ten times a second and ends it past 384 MB of heap, or 768 MB of heap and buffers. **The runtime's own heap cap (`resourceLimits`) is set but not relied on:** on Node 24.22 a thread given 64 MB reported a limit of 8 GB and grew past 1 GB, and it never covered a parser's buffers, which live outside the heap. (`web_fetch`'s PDF thread relied on that cap alone until #1158 gave it the same watch.)
- **Archives:** at most 10,000 entries and 1 GiB of declared content, refused from the directory alone; an entry of 10 MB or more that declares a ratio over 500 is refused; an entry that produces more than it declared is refused at that byte; all entries together may produce 512 MB. Entries are inflated as a stream and a reader stops when it has what it needs, so a sheet of a million rows costs what its first rows cost.
- **Outside:** the thread has an empty environment, and before a parser is loaded every way out of it (sockets, name lookups, `fetch`, child processes, other threads) is replaced by a refusal that is counted. A test asks for each directly, and the hostile-file tests assert the count is zero.
- **Concurrency:** two extractions at a time in one API process; another waits its turn and hears Stop while it waits.
- A thread, not a child process: the same isolation of the event loop, no second process image to ship, and the input is handed over without a copy. It shares the process, so the memory watch, not the operating system, is what ends a runaway parser. A deployment that wants a hard wall can put a container memory limit on the API as a whole.

**Differences from the issue body.**
- **`.xls` and `.doc` (the old binary formats) are not read:** `UNSUPPORTED_TYPE`. No parser for them is in the image, and the ones on npm are the unmaintained kind this section avoids.
- **Running out of time or memory is `TOO_LARGE_TO_READ`**, not a code of its own: the sentence tells the agent to read a smaller part (fewer pages, fewer rows), which is the remedy in both cases.
- **`FileTextPort.extract` returns more than `{ text, more, kind }`:** `nextOffset`, `pages` (PDF), `sheet` (the sheet read, the sheet names, whether it has more rows; `name: null` when the workbook has no such sheet) and `truncated`.
- **A text file that is not UTF-8 is read** although the store types it `application/octet-stream`: the extractor decides from the bytes whether it is text in an older encoding (no control bytes). Anything else of that type is `UNSUPPORTED_TYPE`.
- **A password-protected Office file is told from an old one** by its container: it is not a ZIP any more but a compound file with an `EncryptedPackage` stream. `PASSWORD_PROTECTED`.
- **Three settings, not two:** `files.fileReadChars` (200,000 a run), `files.fileReadCallChars` (50,000 a call) and `files.fileReadMaxMb` (50).
- **The last read under the cap ends the run's reading.** A call the cap (not the per-call limit) bounded, whose text goes on, takes what is left of the cap whole: the next call is `READ_LIMIT_REACHED` instead of a few characters.
- **One page limit:** a call reads at most 500 pages of a PDF; the result names the pages it covers, and `page_from` goes on.
- **A cut is at a line end** (or a space) within the last 500 characters, never inside a character, so a number or a token is not split across two reads where the mask could miss it.
- **Invisible characters are dropped** from extracted text (zero-width and bidirectional controls, control characters): text a person could not see is how an instruction is hidden. Hidden HTML elements are dropped for the same reason.
- **Word: the main document only.** Headers, footers, footnotes and comments are not read. Tracked deletions, field codes and the fallback copy of a text box are left out.
- **Excel: a formula is its cached value.** A workbook written without cached values (some libraries) shows such cells empty. Dates are shown as dates when the cell's number format is a date format.
- **The host's mask also masks e-mail addresses** in a file's text, as it does in every text it masks.

## Not built / follow-ups

- ~~`web_fetch`'s PDF thread relies on `resourceLimits` alone~~: done in #1158, it is held by the same memory watch.
- ~~**No OCR and no looking at a picture** with `file_read`~~: `file_view` shows the pages to the model (#1247, section 16). There is still no OCR of ours.

- **No scanning of files** in v1; Chrome's own block is surfaced, nothing more ([security-files.md](../security-files.md), row 5).
- **No permanent files**: a scheduled task cannot hold a file parameter (#1140).
- **Batch rows with a file column**: out of scope (#1140).
- **Several files from one click in attended mode**: the first only, until the owner decides to let the extension lift Chrome's prompt (fabric record, section 4).
- **Provider part sizes** are from documentation (section 2); #1154 kept them (Google 8 MiB, a multiple of 256 KiB; Graph 10 MiB, a multiple of 320 KiB) without an account to try them on.
- **A real node**: nothing here ran on one. #1162 is the acceptance.

### 11. The upload tool as built (#1150)

- **One tool, `upload_file`**: `files` (1 to 10 handles) and `target` (`selector`, `mark`, or `x` and `y`; exactly one). Gated like a click (the browser toolset's `site` and `risk` gates), commit-class. [decided]
- **The files package still imports only the harness.** It names the two gates by name and takes what they read through `UploadPort.page` (`open`, `url`, `resolve`, `confirms`, `describe`, `settled`), which the host binds to the browser toolset's own functions. A host without those gates in its pipeline gets an error from the pipeline, never an ungated upload. [code]
- **`UploadPort`** is `stage`, `act`, `release` (and `page`). `stage` checks every file before it opens one; `act` asks the browser once; `release` never throws. [code]
- **Codes.** The fabric's `TRANSFER_FAILED` and `NODE_DISK_FULL` are `UPLOAD_TRANSFER_FAILED` and `UPLOAD_NO_ROOM` in the toolset, because a code is in one table only and those two names mean something else for a download (the file is still on the node). Added: `UPLOAD_SAME_NAME`, `UPLOAD_REFUSED`, `UPLOAD_BUSY` (a pending handoff), `UPLOAD_NO_PAGE`, `UPLOAD_UNKNOWN`. [code]
- **What is unknown.** An operation that timed out or was cancelled, a failure the fabric did not name, a request that broke or a 5xx, Stop while the browser works, and a success whose result cannot be read: the files may be on the page. A 4xx from the control plane (an invalid action, a pending handoff, an ended session) sent nothing. [code]
- **Stop** is checked before the call, before staging and again before the intent: an upload staged while the owner pressed Stop is not sent, and no intent is written for it. [code]
- **`mail_attachment_to_browser`** stores the attachment (source `mail`) and uses the same port; the `runs/<user>/<run>/upload-<uuid>` staging and the `artifact_key` action shape are gone. #662 is closed by this. [code]
- **Not done here:** the upload matrix on real Chrome through the tool (#1151), a benchmark trial's own files (#1159, since done), and the owner's acceptance on a real node (#1162).

### 13. The page as a PDF and the Save window as built (#1148)

Reference: [../files.md](../files.md#the-page-as-a-pdf-and-the-browsers-save-window), [../runner.md](../runner.md#the-page-as-a-pdf-and-the-browsers-save-window-e5714), the fabric record, sections 8, 10 and 13. #1148 fixed these details, which the issue body left open or said differently. [decided]

- **Two tools, one port.** `save_page_pdf` and `save_dialog_accept` are tools of the files package over one new port, `PageSavePort` (`printPdf`, `acceptDialog`, `pending`, `pullSaved`), bound by the host as `ext.files.pageSave`. Both need the download port too: a PDF is a download of the run's session, and a download's own Save window ends as one.
- **`save_dialog_accept` stores the file itself.** The issue has the agent accept the window and "the file is then pulled like a download". A page's file is not a Chrome download, so `wait_for_download` would never see it: the tool that answered the window waits for the page to write the file and stores it. For a download's own window it waits for that download as `wait_for_download` does.
- **A page that is still writing is not a failure and not lost.** When the tool's wait is over (`waitDefaultSeconds`, never longer than the job) it answers `SAVE_NOT_WRITTEN`, and the next `save_dialog_accept` stores the file: with no window on screen and a file still pending, the call fetches it instead of answering `NO_SAVE_DIALOG`. The list of pending files lives in the job's port; a file still pending when the job hands the run on, or when the run ends, is removed from the node with the session.
- **The tool has no parameter.** The model supplies no path and no name, and the fabric action has no field for either.
- **Neither tool is commit-class, and neither is gated.** A PDF is a read of the page; answering a Save window writes a file on the node, into the job's own directory, and sends nothing to a site or an account. A task's allowed sites do not withhold either: the node answers only a Save window of the run's own browser.
- **A PDF is stored with the source `generated`; a file a page saved, with `download`.** The host marks the download `print_pdf` started (`FabricDownloads.markGenerated`), so the one pull stores it under the right source. A page's file has no origin domain: the node does not know which page wrote it.
- **A saved page is not masked, and it is in agent storage only.** It is not a trace image: the trace, the export, the report and a delivery read the `runs/` prefix of object storage and never `agent-files/`. The tool's description says so to the model, and [../files.md](../files.md) to the owner. It never stands in for `save_screenshot` or the run report.
- **Three codes of the console's own** beside the fabric's (`NO_SAVE_DIALOG`, `SAVE_NOT_WRITTEN`, `SAVE_NOT_FOUND`): `PDF_FAILED` (the browser could not print the page; the extension's `DOWNLOAD_FAILED` reads so here), `SAVE_BUSY` (the session waits for its person: the fabric refuses both actions then) and, as everywhere, `NODE_OUTDATED`.
- **Room is asked for after the node let go of a page's file.** `save_pull` answers the size only when the file has left the node, so a store refusal (`QUOTA_EXCEEDED`, `FILE_TOO_LARGE`) loses the file; the model is told and saves it again. For a PDF, as for any download, room is asked for before the pull.
- **The chat's own model is offered neither**, as for every file tool (section 10). A benchmark trial is offered both in its own scope (#1159), like every file tool.

### Safety, as built (#1158)

E57.24 finished the threat model ([../security-files.md](../security-files.md): the fifteen threats of the issue and the five of the spike, each with what stops it, what does not and the tests) and pinned the epic's design rules. [decided] [code]

- **Architecture tests**, each a function over the code that is proved to fire: `apps/api/test/architecture/agent-files.spec.ts` (a file action reaches the fabric only through `runner/host/files/`; the file tools are registered once through `registerRunTools` and no code calls a file tool's `execute`; the chat's own model has no file tool and keeps no `web_fetch` file; a storage key is named only by the store, its retention jobs and the run delete; no export, delivery, run-files or report code reads agent files; Hexactra's MCP server has two file tools, no scope with `files:download` or `files:write`, no output field for bytes, a hash, a link or a key, and no call of the link, content or upload route; the file code's span keys and metric labels are a closed list never set from a name, a handle, an address, a hash or a byte; every worker thread in the API is held by the memory watch; the web, browser and harness packages never import the files toolset). The fabric's are in the fabric record, "Safety, as built (#1158)".
- **The marker scan** (`apps/api/test/files-leak.db.spec.ts`): a real run downloads, lists, describes and reads files whose bytes, text and names hold markers, with Nest's logger (static and per instance) and the process's stdout and stderr captured and an in-memory span exporter; no log line or span holds any marker, and no step, run row, audit row or export holds the bytes or the text.
- **A per-app limit `allowFiles`** (column `connected_app_settings.allow_files`, migration `20261230100000_app_allow_files`, on by default for every app, new and saved). Root `AGENTS.md` says an AI app's run follows the owner's per-app limits, and storage is owner-wide: without one, an app's run reads the files of the owner's other runs with no switch. On by default as `allowConnections` and `allowWebSearch` (E50.17). Off: `runFiles` returns null before reading the owner's settings, the run is offered no file tool and nothing is written to its snapshot. `SnapshotAppLimits.allowFiles` reads an older run's limits as on. `PATCH /api/connected-apps/{clientId}/settings` takes it; the app's page in the console has the switch.
- **`web_fetch`'s PDF thread** is held by the memory watch of `file_read`, lifted to `apps/api/src/agent-files/extract/worker-memory.ts` (`watchWorkerMemory(worker, { heapMb, memoryMb }, onOver)`): 256 MB of heap, 512 MB with buffers, past either `TOO_LARGE`.
- **A given file's name stays unmasked in `runs.context.files`**: it is the owner's own name, as `agent_files.name` and the Files API; steps keep names masked, and no export, delivery or report reads `context`. A run view returns it (REST and MCP `run_status`). Stated in the threat model.
- **`files.enabled` off is byte-identical against the stored snapshots:** two cases of `test/runner-characterisation.db.spec.ts` ("offers every tool…", "pins a run with web search on…") run again with the file store bound and switched off and must equal the pinned run; the snapshot file is unchanged.

### 14. A stored file into a connected account as built (#1154)

Reference: [../connections.md](../connections.md#saving-a-stored-file-to-an-account-e5720). [decided]

- **`file_upload` keeps its name and gains a third source**, `source: "file"` with `file` (a handle). The screenshot and report paths, their card and their hash are unchanged. The tool stays in `docs.ts`; the gate and the call of a stored file are in `tools/connections/stored-upload.ts` (shared support, so `docs.ts` stays under its line limit).
- **One resumable loop for both providers** (`connections/files/resumable-upload.ts`, `resumableUpload` and `readParts`): the adapter speaks its protocol (`send`, `status`, `cancel`), the loop owns flat memory, retry from what the session holds, Stop and what is certain. A failure before the last part is certain (a session makes no file until it has every byte) and the session is cancelled; only a last part with no definite answer carries `outcomeUnknown`, and its session is left alone.
- **Google always uses the resumable session**, even for a small file; **Microsoft** uses a simple upload only for an empty file (an upload session takes none).
- **`fileUploadBytes`** (500 MB) is a new `CapabilityLimits` field; `attachmentBytes` (10 MB) stays for mail and for the run-artifact uploads.
- **The store is reached through `ConnectionFilesPort.open`**, an optional method of the files toolset's existing port (the host binds it to `AgentFilesService.open` for the run's owner). Each try of the call opens the file afresh, so a stream is never sent twice.
- **`commitCall` takes a long call** (`long: { signal, activityMs }`, `unknown`, `outcome`): the owner's Stop then ends the run with the step recorded, and an unknown outcome is remembered as an unknown step, so no saved approval covers that tool on that account again in the run, as after a crash. The other connection tools do not pass `long` and are unchanged.
- **The card adds `Type`, `Account` and `Folder` lines** (and `display: save a file to "<account>"`); the step keeps `args.uploaded` (not `files`, which the run page reads as files a tool stored).
- **No real Google or Microsoft account was used.** The fakes gained the resumable protocols (Google: `uploadType=resumable`, 308 with `Range`, `bytes */total`, 499 on cancel; Graph: 202 with `nextExpectedRanges`, status by GET, DELETE), part-size checks, and a part that fails before or after it is taken; the conformance kit's `putFile` half (300 MB with flat memory and two failed parts, Stop, a broken source, the gate, no token or name in telemetry) passes for both.

### 15. Mail and MCP files as built (#1155)

- **An attachment is read through the connection file port**, not a new interface: `CapabilityHub.attachments(ctx)` (gated by `mail_read`) and `CapabilityProvider.mailAttachments?`, with `FileRef` `{ id: attachmentId, parent: messageId }`; `putFile` is `NOT_SUPPORTED`. Both mail adapters pass the conformance kit (`midBytes` and `bigBytes` are harness options; the kit gained `midBytes`). The Buffer `MailCapability.getAttachment` (10 MB) stays for its callers: changing its result to a stream would have changed the capability schema the deliveries and the hub validate. [decided]
- **Gmail's attachment is JSON** (`attachments.get`, base64url `data`): the field is decoded as it streams (`jsonBase64Field`). The most is 25 MB at Gmail and 150 MB at Outlook (`$value`), lowered by `CapabilityLimits.mailAttachmentBytes` (optional) and `fileGetBytes`. [code]
- **Parameters** are `connection`, `message_id`, `attachment_id` (as `mail_read` lists them and `mail_attachment_to_browser` takes them), not the issue's `account`, `message`, `attachment`. [decided]
- **Outgoing files are a union in `attachments`**: a stored file's handle (a string) or the artifact object, for `mail_send` and (new) `mail_draft`. A separate `files` field would have added a required parameter to every existing call. The bytes are read through `ConnectionFilesPort.open` (#1154) only after the approval (`readStoredFile`, `tools/connections/file-support.ts`). [decided]
- **MCP results** keep files only when the run has agent files (`keepFiles`); off, a result is read exactly as before. 10 files a result, 32 MB on the wire for such a call. Names: the resource address's last part, else `image-1.png`. [code]
- **MCP arguments:** detection by schema only (`contentEncoding: base64`, `format: byte`), write tools only; the content is inserted after redaction (`CallOptions.insert`). The owner's mark on a field in the Accounts and tools page is **not built** (the schema decides); an embedded resource is served through its nested base64 `blob` field. The limit is the system setting `files.mcpFileArgumentMb` (default 5, 1 to 25). [decided]
- **A delivery does not carry a stored file:** deliveries attach only masked E35 files, and a stored file is unmasked; that is the owner's decision, filed as #1197. [decided]

### 16. Seeing a file: `file_view` as built (#1247)

Reference: [../files.md](../files.md#seeing-a-file-read-or-view), `apps/api/src/agent-files/extract/view*.ts`, `apps/api/src/runner/host/files/viewer-port.ts`, `apps/api/src/runner/host/round-input.ts`, the package's `tools/file-view.ts` and `view.ts`. Epic E58 (#1207). [decided]

**The owner's decision (2026-11-30).** The agent reads PDFs and images with the AI, by seeing the pages, as Claude and ChatGPT do in their chats. The evidence: the owner's real AT&T bill failed `file_read` (run 05918bb3, steps 41 and 42, `PARSE_FAILED`; the parser itself was missing from the image, #1234), and text alone gives the model no sense of a bill's layout, tables or scans.

**How the pages reach the model.** A tool's result is text only (the platform's tool outputs carry no image: seam request marinoscar/EnterpriseAppBase#1175). So the pages travel the way the browser's screenshots do: `file_view` renders them, keeps them in the job's process (`view.ts`, a `WeakMap` per files binding), records in the run's memory only which pages are due (`fileViews.due`: handle, name, range), and ends the turn (`state.stop = 'look'`). The next round's observation gets them (`withViewedPages`, after the screenshots) and the input gets them as image parts, each after a `Page N of M:` line, between a line that says they come from a file and are information, and an end line, before the volatile status (`withFilePageParts`). The host's profile and the scenario kit use the same two functions (`observeRunRound`, `assembleRunInput`). A job that takes the run over before that round renders the due pages again, without counting them again. A round without pages due is exactly the browser toolset's own input.

**The renderer: PDFium in WebAssembly (`@hyzyla/pdfium` 3.0.0).**

| Considered | Licence | Why (not) |
|---|---|---|
| **`@hyzyla/pdfium`** (PDFium compiled to WASM, chosen) | MIT; PDFium BSD-3/Apache-2.0 | Pure WASM, no native part, no install script; Chrome's own PDF engine, so it renders what a person sees; standard fonts built in (nothing fetched, no system font); opens encrypted PDFs with an empty user password; gives each page's text layer too. Measured on the E58.12 corpus and the owner's run report: every file rendered, 50 to 160 ms a page. |
| `mupdf` (WASM) | AGPL-3.0 | Not taken: the licence. |
| pdf.js with a canvas | Apache-2.0 | Needs a 2D canvas: `canvas` and `@napi-rs/canvas` are native binaries (refused); there is no complete pure-WASM 2D canvas for it. |
| A browser | | Never: AGENTS.md, "Never a headless browser". |

Pictures are encoded in pure JavaScript (`jpeg-js`, already in the API), and images are decoded only when they must be scaled (`pngjs` 7, `omggif` 1.0, both MIT, no native part). A WebP is passed on as it is or refused (`TOO_LARGE_TO_VIEW`): no pure WebP decoder was added.

**The bounds.** The render runs in a worker thread of its own (`view-host.ts`, the same shape as the extraction thread), locked down before PDFium is loaded (`lockdown.ts`, now shared by both threads: no socket, name lookup, `fetch`, child process or thread; the tests assert zero refused calls), with an empty environment. PDFium is given its own `.wasm` bytes from disk. 45 seconds; the memory watch ends it past 384 MB of heap or 1 GB of heap and buffers (PDFium's WebAssembly memory is a buffer). The input is `files.fileReadMaxMb`. An image's pixel size is read from its header before anything is decoded: more than 40 million pixels is `TOO_LARGE_TO_VIEW`. It takes the same two turns per process as the extraction (`slot`). A document's JavaScript and form actions never run: no form environment and no JavaScript engine are set up (`renderFormFields: false`).

**Sizes.** A page is rendered so its long edge is 1,600 pixels (a letter page at about 145 dpi; providers scale larger images down anyway), as a JPEG at quality 80 (lower, then smaller, until it is under 4 MB). A letter page is about 150 KB. 10 pages a call, 20 a run by default (`files.viewPagesPerRun`, 1 to 500).

**Provider-native PDF input is not used.** The platform's AI service maps a `file` part to Anthropic's `document` block and OpenAI's `input_file`, but (1) the run policies do not say which models take documents, and images work with every vision model they use; (2) a document part sends the whole file, which would bypass the per-call and per-run page caps; (3) the same pictures for every provider keep the budget accounting the same as screenshots. Rendering is the baseline; a native path can be added behind a model capability later without changing the tool.

**A model without vision.** When the tier's model has no vision (`routing.hasVision` false, or the run turned images off), `file_view` asks for the text layer only (`images: false`, no picture is made), returns it and says the pages are not shown. A model that loses vision between the call and the next round has the pages dropped, with a line in the log.

**`file_read` points to `file_view`.** After `NO_TEXT`, `PARSE_FAILED` (and `PARSER_UNAVAILABLE`), and for a picture (`UNSUPPORTED_TYPE` of an `image/*` file), when the viewer is bound, the answer adds one sentence: "To see its pages as pictures instead, call file_view with this handle." The read codes' own sentences are unchanged.

**Differences from the issue body.**
- **Own codes** for the view (`errors/view.ts`): `NOT_VIEWABLE`, `TOO_LARGE_TO_VIEW`, `VIEW_FAILED`, `VIEW_LIMIT_REACHED`; `PASSWORD_PROTECTED` is shared with the read. The renderer failing is ours: `UNAVAILABLE` (logged with the error's name, never its message).
- **The tool's parameter is `file`**, as `file_read`'s (a handle or an id), with `page_from` and `page_to`.
- **Office documents are not converted**: `NOT_VIEWABLE`, use `file_read`.
- **The built API is checked in CI**: `apps/api/scripts/file-view-check.js` renders the bill and the scan fixtures through `dist`'s own render thread after `npm run build`.

### 17. Formatted documents as built (#1325)

Reference: [../files.md](../files.md#writing-a-document-word-and-google-docs), the package's `document.ts`, `tools/document-create.ts`, `ports/documents.ts` and `errors/document.ts`; `apps/api/src/agent-files/document/` (`docx-writer.ts`, `image-size.ts`, `document-secrets.ts`, `render.ts`); `apps/api/src/runner/host/files/document-port.ts`; `apps/api/src/runner/host/tools/connections/docs-formatted.ts`. [decided]

**The need.** The owner's task researches a person's public LinkedIn profile and produces an executive profile: a title block with the photo, a link to the profile, headings, bold and italic runs, bullets, an experience table, and an evidence appendix (sources, capture times, screenshots). `docs_create` writes plain text only.

**One document model, two destinations.** The model is zod in the files package (`documentSchema`): `name`, `title`, `subtitle`, `title_image`, `header`, `footer`, `page_numbers`, and `blocks` of `heading`, `paragraph`, `bullets`, `table`, `image`, `caption`, `page_break`, `divider`. Text is a string or runs (`text`, `bold`, `italic`, `link`). It is strict-schema friendly (nullable, never optional; each block a union member with a one-value `type` enum) and is the tool's own parameters. `document_create` (files family) writes it into agent storage; `docs_create_formatted` (accounts family) takes the same fields without `name`, plus `connection` and `folder_id`, and creates the document in the account.

**The writer: built in, not the `docx` library.** About 370 lines over the `zip.ts` the Microsoft provider's plain writer already uses (`connections/microsoft/ooxml.ts` gives the reason: the API image gains no dependency). `docx` (npm, 9.16.2) is about 20 MB unpacked, with three dependencies (`fflate`, `nanoid`, `@types/node`) and an API we would wrap anyway; what we need is a fixed theme and eight block kinds, and every byte written is covered by our own tests. It writes real styles (`Title`, `Subtitle`, `heading 1`..`3` with outline levels, `caption`, `List Paragraph`, `Hyperlink`, `header`, `footer`, `Table Text`, `Divider`), `numbering.xml` (a numbered list restarts at 1), tables with direct formatting (a converter that ignores table styles keeps the look), pictures in `word/media` with relationships, external hyperlinks, `docProps`, and a footer with `PAGE`/`NUMPAGES` fields. A picture's size is read from its PNG or JPEG header (`image-size.ts`), so the aspect ratio is kept; nothing is decoded.

**Pictures.** A stored PNG or JPEG of the owner (the store's sniffed type decides, and the header is read again), or a masked trace screenshot of a step of THIS run (`save_screenshot` keeps one; the run id is the host's). An image on a page reaches the store through `download_url`, which downloads with the browser and the owner's cookies; no new "save image" tool was needed. An element crop was not added: a page screenshot is masked like every trace picture, and a plain image is better taken whole by its address.

**Google: convert on upload.** `docs_create_formatted` builds the `.docx` and calls `uploadFile` with a new optional field `convertTo: 'document'`: Google sends `mimeType: application/vnd.google-apps.document` in the multipart metadata and Drive converts the Word file into a Google Doc. This keeps headings, runs, links, lists, tables and pictures without the Docs API (whose `insertInlineImage` needs a public picture address). Microsoft uploads the `.docx` as it is (OneDrive's native Word document). No capability method was added, so the capability table is unchanged. Not verified against a real Google account here: the fake Drive checks the multipart body.

**Rules kept.** Every call through `executeTool`. `document_create` writes only to the run's own store: not commit-class, no gate. `docs_create_formatted` is commit-class through the connection gate and `commitCall` (intent first, never repeated after an unknown outcome), and the document is rendered and checked before the gate, so a document that cannot be written never shows a card. A document never holds Secret Material (`document-secrets.ts`: the memory and skill patterns, with addresses read for tokens only). Steps keep counts and a hash, never the text. Agent-only: no MCP tool and no REST route ([../parity.md](../parity.md)).

**Codes** (`errors/document.ts`): `DOCUMENT_HAS_SECRET`, `DOCUMENT_INVALID`, `IMAGE_NOT_SUPPORTED`, `IMAGE_TOO_LARGE`, `SCREENSHOT_NOT_FOUND`, `DOCUMENT_TOO_LARGE`.
