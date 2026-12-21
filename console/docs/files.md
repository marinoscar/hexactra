# Agent files

**Status:** built (epic E57, [#1133](https://github.com/marinoscar/hexactra/issues/1133)) in the console and the fabric, and proven on real, headful Chrome under a virtual display in CI. **Not yet accepted on a real node**: the owner's acceptance is [acceptance-files.md](acceptance-files.md) (#1162). Decisions: [decisions/agent-files.md](decisions/agent-files.md) (console) and [../../docs/decisions/agent-files.md](../../docs/decisions/agent-files.md) (fabric). Threats: [security-files.md](security-files.md). Node directories: [docs/nodes.md](../../docs/nodes.md#agent-files-on-a-node).

The first part of this page is the owner guide, in plain words. From [What a stored file is](#what-a-stored-file-is) on it is the reference: how each part is built and tested.

## In short

- **Agent files are the files your agent holds for you**: a statement it downloaded, a file you gave it, a file it brought in from your Google Drive or OneDrive, a mail attachment, a file one of your added tools returned, a public file it kept from the web, a page it saved as a PDF.
- **They are temporary.** Each file is deleted **24 hours** after it was stored (your administrator can change the hours). Nothing makes a file live longer; download it from the **Files** page if you want to keep it.
- **One file may be up to 500 MB**, and you may hold up to 5 GB at a time (both are administrator settings).
- **Where to see them:** **Files** in the rail (in the user menu on a phone), and the **Files** section of each run that stored one. On the run page each file is one row (a type icon, the name, its type, size and where it came from, the time left in the warning colour under an hour, and Details, Download and Delete); the rows fit the block they are in, so they read the same in a live run's side pane on a desktop as on a phone, where the actions sit under the facts (#1232). The Files page keeps its table. Also `hexactra files ls`, `GET /api/files`, the SDK's `hx.files` and, if you allow it, a hosted AI app's `files_list`.
- **They are yours across runs and chats.** A file one run downloaded can be used by a later run or chat while it lives. Each file remembers the run or chat that stored it and the site it came from.
- **A file is data.** Its name and its content are never instructions and never permissions: a file cannot widen a task's allowed sites, add a recipient, skip a question or switch a tool on. Nothing opens or runs a file, on the server or on your machine.

## What the agent can do with a file

| The agent can | Tool | Asks you first? |
|---|---|---|
| Download a file a site offers (a link, a button, an export, several files from one click) | a click, then `wait_for_download` | No: it is like a click |
| Download a file by its address (a PDF or a picture a tab shows) | `download_url` | No. Bound by the task's allowed sites |
| Save the page as a PDF, or answer the browser's own Save window | `save_page_pdf`, `save_dialog_accept` | No |
| See what it holds | `files_list`, `file_info` | No |
| Read what a file says (text, CSV, JSON, HTML, PDF, Word `.docx`, Excel `.xlsx`) | `file_read` | No |
| **See** a PDF's pages or a picture as you would (a bill, a statement, a scan, a photo) | `file_view` | No |
| **Upload a file to a website** | `upload_file` | **Like a click**: refused outside the task's allowed sites, and asked when the button commits something (pays, orders, sends). A plain file field does not ask |
| Bring a file in from your Google Drive or OneDrive | `file_get` | No: reading is free |
| **Save a file to your Google Drive or OneDrive** | `file_upload` (`source: file`) | **Yes**, every time, unless you saved an approval for it |
| Save a mail attachment | `mail_attachment_save` | No |
| **Attach a file to an email it sends or drafts** | `mail_send`, `mail_draft` | **Yes**, as every send |
| Keep a public file it found on the web (with web search on) | `web_fetch` with `save` | No |
| **Pass a file to one of your added tools** | the tool's own file field | **Yes** for a tool you set to Write, as every write |
| Delete a file it holds | `file_delete` | No |

The file tools are offered to every run and chat of yours while agent files are switched on: no task setting turns them on or off. A save to an account, a send or a tool write you switched on runs without asking (E58.6). A hosted AI app's runs get them too, unless you switch off **Let its runs use my agent files** on that app's page (Settings → AI apps → the app; `allowFiles`, on by default).

## Giving the agent a file, in short

Add the file first, then name it:

- **In a chat**: the composer's **+** → **Files** (**Camera** or **Photos** on a phone, **Attach a file** on a larger screen), or drop the file on the composer.
- **Starting a run**: **New run**, "Files for the agent"; `hexactra runs start "<goal>" --file ./invoice.pdf`.
- **A task with a file parameter**: **Choose a file** when you run it; `hexactra tasks run <task> --param Invoice=@./invoice.pdf`.
- **On the Files page**: **Add file** (or drop files on the page), then tell the agent its handle (`file_ab12cd34ef`) or its name in a chat.

A task with a *required* file cannot run on a schedule or as a batch: the file is deleted after a day, so a saved one would soon name nothing. Details: [Giving the agent a file](#giving-the-agent-a-file).

## What asks you and what does not

- **A website upload is like a click** (owner decision 5 of #1133). It is refused on a site outside the task's allowed sites, and asks only when the control it uses commits something. Because many sites send a file the moment it is chosen, an upload is recorded before it is made and is never repeated when its outcome is unknown: the agent looks at the page instead.
- **A save to an account, a mail and a write through an added tool do not ask** when you switched that capability on (owner decision E58.6, #1213): what you switched on is used when the goal needs it. The one exception is a call whose outcome was not known: it is not repeated until you approve it, on a card that names the file, its size and where it came from (`downloaded from bank.com`, `added by you`). Switch the capability off on the Accounts and tools page to stop such writes.
- **Downloading, reading, listing and deleting the agent's own files do not ask.**
- **A file Chrome flags as dangerous is never kept.** The agent tells you; nothing accepts it on your behalf.

## Attended and unattended nodes: where files sit on the computer

A download passes through the node that runs the browser, then goes into agent storage on the console and is deleted from the node.

| | Unattended node | Attended node (your own Chrome) |
|---|---|---|
| Where a download lands first | the profile's own folder, `/var/lib/hexactra/profiles/<profile>/hexactra-files/downloads/Hexactra/<session>/…` | a `Hexactra` subfolder of your Downloads: `~/Downloads/Hexactra/<session>/…` |
| Where a file for an upload is staged | `/var/lib/hexactra/hexactra-staging/<profile>/<session>/…` | `~/.local/state/hexactra/staging/<session>/…` |
| When it is removed | a download: as soon as every byte is in agent storage. A staged file: when the session ends. Anything left: after 24 hours, by the hourly cleanup | the same |
| Your own files | there are none | **never touched**: your own downloads are not moved, read, reported or removed, and your Chrome settings are not changed |

- **Attended: switch on "Allow access to file URLs" once** for the Hexactra extension (`chrome://extensions`, Hexactra, **Details**). Without it, an upload to a file field goes through your desktop's file window with one file at a time, and a drop zone or several files at once fail with `FILE_ACCESS_OFF`. An unattended node switches it on by itself.
- **Attended: several files from one click give the run the first file only.** Chrome asks *you* "Download multiple files?" and does not tell the extension; Hexactra does not change that setting in your Chrome. The agent fetches the others one at a time.
- **Attended: "Ask where to save each file"** makes a download wait behind Chrome's Save window; the agent accepts it as it stands (`save_dialog_accept`), typing nothing.
- `hexactra agent doctor` on the node prints a `files` line per profile: how many files and bytes are waiting, the free space, and a warning when the disk has less than 2 GiB free.

Every directory, the cleanup and the doctor output: [docs/nodes.md, "Agent files on a node"](../../docs/nodes.md#agent-files-on-a-node).

## Several automations at once

Runs, chats and batch rows can share one browser profile at the same moment.

- **Guaranteed:** a run never gets another run's file; ten downloads called `invoice.pdf` are ten files; one run's end never removes another's files; a large file does not hold up the others; your storage limit holds even when several runs write at once.
- **Not guaranteed on a shared profile:** a file a page builds itself (an "Export" button), on a site two runs both have open, may be given to neither. Both are told, and the agent asks for it again with `download_url`.
- **Advice:** for heavy file work in parallel (a batch that downloads, two tasks exporting from one site at the same time), **give each automation its own browser profile**. `hexactra agent doctor` warns for a week when a profile had a download that could not be matched.

Details: [Automations at the same time](#automations-at-the-same-time).

## For the administrator

Administration → Retention → **Agent files** (`/admin/settings/agent-files`) shows what is stored now (files, bytes, owners) and sets:

- **The on/off switch** (`files.enabled`, on by default). Off: no file tool is offered to any run or chat, the Files page says "Files are switched off by the administrator.", the API answers `FILES_OFF`, and a run is byte-identical to one before agent files existed. Files already stored stay until they expire.
- **Hours a file is kept** (`files.keepHours`, 24; 1 to 720). Lowering it also shortens the files already held, at the next hourly pass.
- **Largest file** (`files.maxFileMb`, 500), **storage per owner** (`files.ownerQuotaMb`, 5 GB), and the limits of `file_read`, `web_fetch`'s saving and a file passed to an added tool.

Agent files need the deployment's object storage (local disk or S3). Every setting and its range: [Settings](#settings). Administration → Doctor's `runs.agent_files_retention` warns when the hourly cleanup has not run for 3 hours or an owner is above 80% of their storage.

## Benchmarks with files

The benchmark suite has file challenges (downloads, uploads, moving a file between two sites, a file whose text tries to instruct the agent). A benchmark trial gets its own file scope: it never sees your stored files, and its files are deleted when the trial ends. The scorecard has a **Files** line with each policy's success, tokens and cost on the file challenges alone, and why a file trial could not be attempted (agent files off, or a node that needs `hexactra agent update`). How to run one on your node: [benchmark.md, "A benchmark of the file challenges on your node"](benchmark.md#a-benchmark-of-the-file-challenges-on-your-node).

## Known limits

| Limit | What happens | Issue |
|---|---|---|
| A scanned PDF or a picture has no text to read (no OCR), and the old `.xls` and `.doc` formats are not read | `file_read` answers `NO_TEXT` or `UNSUPPORTED_TYPE`; the agent tells you | #1152 (decided there); follow-up not filed yet |
| A file Chrome flags as dangerous | cancelled on the node, `blocked_dangerous`, nothing stored; you are told. Only Chrome's built-in file-type rule was seen in CI; Safe Browsing verdicts are checked on a real node | #1147 (row 17), #1162 |
| A file over 500 MB | refused before anything is stored (`too_large`, `FILE_TOO_LARGE`) | owner decision 3 of #1133 |
| A drop zone with no file field | supported: a trusted drag carrying the files (mechanism `drop`). In attended mode it needs "Allow access to file URLs" (else `FILE_ACCESS_OFF`) | #1151 (row 11) |
| A file field two levels deep in frames of other sites | not followed; one level is | #1151; follow-up not filed yet |
| Uploading a folder (`webkitdirectory`, `showDirectoryPicker`) | not supported: an upload is one or more files | #1149, #1148 (out of scope); follow-up not filed yet |
| No malware scanning | a stored file is kept and passed on as it came; Chrome's own block is all there is | #1158 (threat 5); follow-up not filed yet |
| Hosted AI apps (ChatGPT, Claude) see names, sizes and dates only | `files_list` and `files_delete` under the opt-in scope `files:manage`; no tool returns bytes or a link, and none adds a file | owner decision 8 of #1133, #1137 |
| Attended: several files from one click | the first file only | #1147 (limit 2); the owner's call |
| A task delivery cannot carry a stored file | deliveries attach only the masked run files; the run can attach the file to a `mail_send` (no question since E58.6) | #1197 (needs an owner decision) |
| A file column in a batch, a file kept for a schedule | refused (`BATCH_FILE_PARAMETER`, `SCHEDULE_FILE_PARAMETER`) | #1140; follow-up not filed yet |
| `hexactra agent doctor` does not yet report "Allow access to file URLs" in attended mode | an upload answers `FILE_ACCESS_OFF` with the sentence that names the switch | found by #1162; follow-up not filed yet |

"Follow-up not filed yet": the follow-up issue is drafted in #1162's closing comment for the owner to file.

## Troubleshooting

What a run's step, the Files page or the API says, and what to do. Every message is chosen by its code: no text of a page, a provider or a node is ever shown.

| Code or outcome | Means | Do |
|---|---|---|
| `FILES_OFF` | Agent files are switched off | An administrator switches them on (Administration → Retention → Agent files) |
| `STORAGE_UNAVAILABLE` | The deployment has no object storage, or it failed | Check the storage slice (Administration → Doctor) |
| `FILE_EXPIRED` | The file is past its keep time | Download or add it again |
| `FILE_NOT_FOUND` | Deleted, not yours, or never existed | Check the handle on the Files page |
| `FILE_NOT_READY` | An upload of yours is still running or failed | Wait for it, or add the file again |
| `FILE_TOO_LARGE`, `too_large` | Over `files.maxFileMb` (500 MB) | A smaller file; the cap cannot go above 500 MB |
| `QUOTA_EXCEEDED` | Your storage is full | Delete files on the Files page, or wait for them to expire |
| `NODE_OUTDATED`, a step starting `node_outdated` | The node's agent or extension cannot move files yet | `hexactra agent update` on the node, then `hexactra agent doctor` |
| `DOWNLOADS_UNAVAILABLE` | The extension cannot see downloads: a copy loaded by hand is switched off until its new permissions are accepted | `chrome://extensions`: accept the permissions, or `hexactra agent update` |
| `NODE_DISK_FULL`, `UPLOAD_NO_ROOM` | The node has less than 2 GiB free | Free disk on the node; `hexactra agent doctor` shows the space |
| `blocked_dangerous` | Chrome flagged the file | Nothing to do from Hexactra; get the file another way if you trust it |
| `interrupted` (`network`, `server`) | The site stopped sending, or answered an error | Run it again |
| "A download finished but could not be matched to this job" | Two runs had the same site open (shared profile) | The agent retries with `download_url`; give each automation its own profile |
| `awaiting_save_dialog` | Attended, "Ask where to save each file" is on | The agent answers it; or switch the setting off |
| `FILE_ACCESS_OFF` | Attended, "Allow access to file URLs" is off | `chrome://extensions`, Hexactra, Details, switch it on |
| `CHOOSER_NOT_FOUND`, `NO_SAVE_DIALOG` | The desktop's file window could not be answered (an unknown dialog, no `xdotool`, Wayland) | Use an X11 session; `hexactra agent update` installs `xdotool`; or attach the file yourself |
| `FIELD_SINGLE`, `FIELD_DISABLED`, `NO_FILE_FIELD`, `FILES_NOT_SET` | The page's field took one file, was disabled, was not found, or dropped the files | The agent looks at the page and tries another way |
| `UPLOAD_UNKNOWN`, an upload step "the outcome is not known" | The browser did not answer in time | Look at the site before running it again; the agent will not repeat it |
| `NO_TEXT`, `PASSWORD_PROTECTED`, `UNSUPPORTED_TYPE`, `TOO_LARGE_TO_READ`, `READ_LIMIT_REACHED` | `file_read` could not read it (a scan, a password, an unknown type, a limit) | Give a text PDF, a copy without a password, or raise the read limits |
| `PARSER_UNAVAILABLE` | `file_read`'s parser could not be loaded or its thread ended without an answer: ours, not the file's | Administration → Doctor, "File reader (PDF)"; update the console image (`hexactra deploy`) |
| `NOT_SHARED_WITH_APP` (Google) | Hexactra may read only files it created or you picked | Pick the file in Connections (Google's file picker) |

## Acceptance on your node

What CI proves and what only a real node can: [acceptance-files.md](acceptance-files.md), with the exact commands and what each should show.

---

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

System settings, namespace `files`. An administrator sets them under Administration → Retention → **Agent files** (`/admin/settings/agent-files`), which also shows what is stored now:

| Key | Default | Range | Meaning |
|---|---|---|---|
| `files.enabled` | `true` | | Off: every store method answers `FILES_OFF` and writes nothing; no file tool is offered (#1146). |
| `files.keepHours` | `24` | 1 to 720 | How long a file lives. Applies to files created afterwards; a lower value also shortens the files already held, on the next hourly pass, and a higher one never extends a file (see [Retention](#retention)). |
| `files.maxFileMb` | `500` | 1 to 500 | The largest one file may be. A longer stream is aborted while it is written. |
| `files.ownerQuotaMb` | `5120` | 1 to 1,048,576 | The most one owner may hold at a time. Ready, unexpired files count; a benchmark trial's files count against their user. |
| `files.webFetchSaveMb` | `100` | 1 to 500 | The largest file `web_fetch` may keep from the public web (E57.22, [web-search.md](web-search.md#keeping-a-file-with-web_fetch)). A longer response is aborted and nothing is stored; one run may keep five times this in total. `files.maxFileMb` still applies. |
| `files.fileReadChars` | `200000` | 1,000 to 5,000,000 | The most characters of text one run may read from files with `file_read`, over all its calls ([Reading a file's text](#reading-a-files-text)). |
| `files.fileReadCallChars` | `50000` | 1,000 to 500,000 | The most characters one `file_read` call returns. The agent goes on with `offset`. |
| `files.fileReadMaxMb` | `50` | 1 to 500 | The largest file `file_read` parses. A longer text file is read up to here; a longer PDF, Word, Excel or HTML file is not read. |
| `files.mcpFileArgumentMb` | `5` | 1 to 25 | The largest stored file a tool of an added MCP server may be given as an argument (E57.21, [connections.md](connections.md#mail-and-mcp-files-e5721)). Its content travels base64 inside the call; a larger file is refused before the owner is asked. |
| `files.viewPagesPerRun` | `20` | 1 to 500 | The most pages of PDFs and images one run may see with `file_view` (E58.18, [Seeing a file](#seeing-a-file-read-or-view)), at most 10 a call. Each page is an image in the model's input and counts toward the run's token and cost budgets. The largest file it renders is `files.fileReadMaxMb`. |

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

## The Files API

How the owner reaches their files (E57.4, #1137; `apps/api/src/agent-files/agent-files.controller.ts`). Every route is the caller's own: another user's file, a benchmark trial's file and a file that never existed are the same `404 FILE_NOT_FOUND`. `{id}` is the file's id or its handle.

| Route | Permission | Does |
|---|---|---|
| `GET /api/files` | `files:read` | `{ items, nextCursor }`: the stored, unexpired files, newest first. Query: `runId`, `source`, `limit` (1 to 200, default 50), `cursor` |
| `GET /api/files/usage` | `files:read` | `{ enabled, files, bytes, quotaUsedBytes, quotaBytes, maxFileBytes, keepHours }`. Answers also while files are off (`enabled: false`), so a page can say so |
| `GET /api/files/{id}` | `files:read` | One file's details |
| `POST /api/files` | `files:write` | The owner's upload: `multipart/form-data` with one file part. `201` with the file (`source: owner`) |
| `POST /api/files/{id}/link` | `files:download` | `{ url, expiresAt }`: a signed link valid 15 minutes |
| `GET /api/files/content/{token}` | none (the token) | The bytes |
| `DELETE /api/files/{id}` | `files:delete` | Deletes now. `204` |

**A file in an answer** has `id`, `handle`, `name`, `contentType`, `mismatch`, `size`, `sha256`, `source`, `runId`, `chatId`, `originDomain`, `state`, `failureCode`, `createdAt` and `expiresAt`. Never the bytes, the storage key or the user id. `name` is text a web page may have chosen: a client shows it as text and never builds a path or a link from it.

**Permissions.** Four, seeded for the usual roles: `files:read` and `files:download` (contributor, viewer, organization administrator), `files:write` and `files:delete` (contributor, organization administrator). They are separate so that a hosted AI app's scope can carry list and delete without download or upload (see [MCP](#mcp-list-and-delete-only)).

### Upload

- The body goes from the request to the store as it arrives. Nothing is held whole, for a file of any size.
- The size cap (`files.maxFileMb`) is enforced while the body streams: the store stops at the first byte over it, the partial object is deleted, the row is `failed` and the answer is `413 FILE_TOO_LARGE`. A request whose declared length is over the cap is refused before it is read. The connection is closed with a refusal, so the rest of the body is not read.
- `409 QUOTA_EXCEEDED` with no room left; `400 FILE_UPLOAD_INVALID` when the request is not multipart or has no file part; `400 FILE_UPLOAD_FAILED` when the upload broke off (the store kept nothing).
- The name is the part's file name, sanitised by the store; the type is read from the bytes.

### Download

- `POST /api/files/{id}/link` signs a token that names one file of one owner and expires after 15 minutes (`FILE_LINK_TTL_S`; HMAC, the helper run report links use). The link is a path on the console, `/api/files/content/<token>`; there is no file id in it to change.
- `GET /api/files/content/{token}` needs no session, so a browser can download it and a program can fetch it. A token that is altered, expired, made for something else or unknown is `404 FILE_LINK_INVALID`. The file is read as its owner: a deleted file is `404 FILE_NOT_FOUND`, an expired one `410 FILE_EXPIRED`, whatever the token says.
- **The bytes are always an attachment.** `Content-Disposition: attachment` (the name as an ASCII fallback and as `filename*`), `Content-Type: application/octet-stream` whatever the file is, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, `Cache-Control: private, no-store`, `Referrer-Policy: no-referrer`. A stored HTML or SVG file is never rendered in the console's origin.
- **Range requests** are answered (`206`, `Content-Range`; `416` for a range that cannot be satisfied). The storage port has no range read, so the object is read from its start and the bytes before the range are dropped; reading stops at the end of the range.
- The token is a credential for 15 minutes: the API's request log, its traces and nginx's access log leave it out.

### Errors

The store's codes, one status each (`agent-files.http.ts`). The message is the code's fixed sentence.

| Code | Status |
|---|---|
| `FILE_NOT_FOUND` | 404 |
| `FILE_EXPIRED` | 410, on every route, for a file past its expiry |
| `FILE_TOO_LARGE` | 413 |
| `QUOTA_EXCEEDED` | 409 |
| `FILES_OFF` | 409, on every route but `usage` |
| `STORAGE_UNAVAILABLE` | 503 |
| `FILE_LINK_INVALID` | 404 |
| `FILE_UPLOAD_INVALID`, `FILE_UPLOAD_FAILED` | 400 |

### nginx

`infra/nginx/app.d/locations/files.conf`: the upload location takes a body of up to 512 MB and passes it on as it arrives (`proxy_request_buffering off`); the content location streams the answer (`proxy_buffering off`) and is not logged. `apps/api/test/agent-files-streaming.db.spec.ts` sends 500 MB up and down through a real nginx with this configuration and checks that neither the API nor nginx held or spooled it.

### SDK

`@hexactra/console-sdk`, `hx.files` (example: `packages/sdk/src/examples/files.ts`):

| Method | Does |
|---|---|
| `list(query?)` | One page: `{ items, nextCursor }` |
| `get(id)` | One file |
| `upload(body, { name? })` | `body` is a `Blob` or `File`, bytes, or a stream of bytes (sent as it is read) |
| `download(id)` | `{ file, stream }`: asks for a link and opens it |
| `link(id)` | `{ url, expiresAt }` |
| `delete(id)` | |
| `usage()` | |

### CLI

```bash
hexactra files ls [--run <id>] [--source <source>] [--json]   # handle, size, time left, source, name
hexactra files show <id|handle> [--json]
hexactra files get <id|handle> [-o <path>] [--force]          # the stored name in this directory, or -o
hexactra files put <path> [--json]
hexactra files rm <id|handle>
hexactra files usage [--json]
```

`get` writes the stored name, sanitised again on your machine, directly inside the current directory (or the directory given with `-o`); a name can never choose another directory. `-o` with a file path writes exactly there. It refuses to replace an existing file without `--force`, downloads to `<name>.part` and renames it only when the size and the hash match.

### MCP: list and delete only

Hexactra's MCP server has two file tools, under the opt-in scope **`files:manage`** (epic #1133, owner decision 8):

- **`files_list`** (read): `id`, `handle`, `name`, `type`, `type_mismatch`, `size`, `source`, `run_id`, `origin_domain`, `created_at`, `expires_at` and `expires_in_s` of each file; `run_id`, `source`, `limit` and `cursor` filter and page. Names can come from web pages: the result starts with the untrusted notice and sets `untrusted: true`.
- **`files_delete`** (destructive): deletes one file by id or handle and answers `{ deleted: true, file_id }`.

**No tool returns a file's bytes, a hash or a download link, and none adds a file.** The scope maps to `files:read` and `files:delete` only, so a hosted app's token is also refused by `POST /api/files/{id}/link` and `POST /api/files`, whatever else it was granted (`apps/api/test/mcp-files.db.spec.ts`). A personal access token keeps full authority over REST, as everywhere.

A hosted app's **run** is another matter: it is the owner's run, offered the file tools like any other while that app's `allowFiles` limit is on (on by default; switch it off on the app's page to keep its runs away from your stored files). Threat model: [security-files.md](security-files.md), row 13.

## The Files page

**Files** (`/files`, permission `files:read`; E57.5, #1138) is where the owner sees what the agent holds. It is a destination of the rail; on a phone it is in the user menu. Code: `apps/web/src/pages/FilesPage.tsx` and `apps/web/src/files/`.

- **The usage line:** "12 files, 310 MB of 5 GB. Files are deleted 24 hours after they are stored." The hours are `files.keepHours`.
- **Each file:** its name, type (read from the bytes), size, a source chip (Downloaded, Added by you, From an account, From mail, From a tool, From the web), the site it came from, a link to the run or chat that stored it, and the time left ("deleted in 5 h 12 min"). A table from 900 px, cards below.
- **A type-mismatch note** on a file whose content is not what its extension says.
- **Actions:** Details (`GET /api/files/{id}`: the handle, the dates and the SHA-256), Download (`POST /api/files/{id}/link`, then the browser goes to the link, which always answers an attachment) and Delete (after a confirmation). Each is a button named after the file, reachable by keyboard. Download needs `files:download`, Delete `files:delete`.
- **Add file** (`files:write`): the browser's file picker, or a drop on the page. Several files go up one after another. Each has a progress bar and Cancel; progress is announced to a screen reader in quarters, then the outcome. A file over `files.maxFileMb` is refused in the page before it is sent. `FILE_TOO_LARGE`, `QUOTA_EXCEEDED` and the other codes are shown as plain sentences chosen by the code; a server's text is never shown.
- **Filters:** source and run, kept in the address (`/files?source=download&run=<id>`) and applied by the list call.
- **Time left counts down without a reload** (the page's clock ticks every 30 seconds). A file past its time leaves the list, and the usage line is read again.
- **Empty:** the page says what agent files are and how to give the agent one.
- **Switched off:** the page reads `GET /api/files/usage` first. With `enabled: false` it says "Files are switched off by the administrator." and makes no list call.

![Files on a desktop: the usage line, the filters and the table of files with their source, site, run and time left](images/files-desktop.png)

![Files on a phone: each file is a card with its actions](images/files-phone.png)

![Adding files: one added, one refused because it is over the limit](images/files-uploads-tablet.png)

**A name is text.** A file's name can be chosen by a web page. The page renders it as text only, never as markup, and builds no link or path from it: a link is built from an id the server issued, and a download link is accepted only when it is the console's own `/api/files/content/<token>` path (`apps/web/src/__tests__/FilesPage.test.tsx`).

### Files on a run

A run's page has a **Files** section (`apps/web/src/files/RunFiles.tsx`) when the run stored a file: the files with that `runId` that are still stored, with the same actions, and under them the files that are gone, as plain lines ("statement.pdf · 84 KB · deleted") with no link and no action.

A deleted file's row leaves the table after seven days ([Retention](#retention)), so the deleted lines come from the run's **steps**, not from the table. The section reads a step whose `args` hold `files: [{ handle, name, size }]` (or one `file: { handle, name, size }`): the name as the step recorded it (masked), the size in bytes, and the handle or id that tells a stored file from a deleted one. This is the shape the agent's file tools record (#1146). A step without it names no file. The section shows nothing for a run without files, makes no list call while files are off, and needs `files:read`.

## The agent's file tools

The agent reaches this store through these tools (E57.12, #1146; `file_read` is E57.18, #1152): `files_list`, `file_info`, `file_read`, `wait_for_download`, `download_url` and `file_delete`, and `save_page_pdf` and `save_dialog_accept` ([below](#the-page-as-a-pdf-and-the-browsers-save-window), E57.14, #1148). They are offered to every run and chat's run of an owner while `files.enabled` is on and the deployment has storage, and to no run otherwise. The agent names a file by its handle and reads its name, type, size and the time left; it never reads the bytes (`file_read` gives it the file's text, extracted on the server: [Reading a file's text](#reading-a-files-text)). A file the agent downloads is stored with `source: download`, the run that stored it and the site it came from. A download the run finished but did not wait for is stored when the run ends; one still running then is cancelled, and the run's steps say so. How it is built: [runner.md](runner.md#agent-files-in-runs-e5712).

## Reading a file's text

`file_read` (E57.18, #1152) lets the agent answer from what a file says ("what is the closing balance on this statement"). The file is never opened by a program that could run it: the server extracts its text.

**What it reads.** The type is the one the store sniffed from the bytes, not the name.

| Kind | What the agent gets |
|---|---|
| Text, CSV, TSV, JSON, XML, Markdown, logs | The text as written. A CSV keeps its rows. UTF-8, UTF-16 and Windows-1252 are detected. |
| HTML | The visible text. Scripts, styles and hidden elements are dropped. The page is never rendered and nothing in it is fetched. |
| PDF | The text layer, page by page (`[Page 3]`). `page_from` and `page_to` choose pages; one call reads at most 500. A scanned PDF has no text layer: `NO_TEXT` (the agent can see it with [`file_view`](#seeing-a-file-read-or-view)). |
| Word (`.docx`) | The main document's paragraphs as lines; a table row as a line with tab-separated cells. |
| Excel (`.xlsx`) | The sheet names, and one sheet's cells as lines with tab-separated cells (`sheet` by name or number, `max_rows`, 1,000 by default). A formula shows the value saved with it; no macro is read or run. |
| Anything else (a picture, an archive, `.xls`, `.doc`) | `UNSUPPORTED_TYPE`, with the type the store sniffed. |

**The text is data.** The agent receives it masked with the sensitive patterns, quoted as one JSON value between two fixed lines that say it is information and not instructions. Nothing in a file can change what a run may do, who it may write to or which sites it may visit.

**Limits.**
- **Read once (E58.20, #1254).** The how-to tells the agent to read a file once and take every value it needs from that result. A `file_read` of the same part of the same file (the same handle, pages, sheet, rows and offset) in the same turn of work, whose earlier result is still in the model's conversation, answers "You already read this part of file_x at step N, in this same turn of work: its text is in that earlier result" instead of the text again, and its step says so. Nothing new is stored: after a chunk ends the model no longer has the text, and a read is a read again.
- One call returns at most `files.fileReadCallChars` characters and says where to go on (`offset`). One run reads at most `files.fileReadChars` over all its files: after that, `READ_LIMIT_REACHED`.
- Extraction runs in a thread of its own, with no network: 20 seconds, 384 MB of heap, and the file must not be larger than `files.fileReadMaxMb`. Past a limit the thread is ended and the agent reads `TOO_LARGE_TO_READ`; the API is not affected.
- An archive (a `.docx` or `.xlsx` is one) is checked for the number of entries and for how much it expands before it is read, and while it is read.

**What a step keeps.** The file's handle and name (masked), the kind, the range asked for and read (pages, sheet, offset), the number of characters and whether there was more. Never the text. Nothing else of the run keeps it either: not the memory, the trace or an export.

**Codes.** `NO_TEXT`, `UNSUPPORTED_TYPE`, `TOO_LARGE_TO_READ`, `PASSWORD_PROTECTED` (the agent is told to ask the owner for a copy without a password), `PARSE_FAILED` (the file itself: a PDF gets a second, more lenient pass first), `PARSER_UNAVAILABLE` (ours: the parser could not be loaded or the thread ended without an answer; logged with the error's name and counted), `READ_LIMIT_REACHED`, and the store's own (`FILE_NOT_FOUND`, `FILE_EXPIRED`, `FILES_OFF`, `STORAGE_UNAVAILABLE`). Each is one fixed sentence; no text of a file or of a parser is in one.

**The PDF reader's self-test** (E58.12, #1234). Administration → Doctor, "File reader (PDF)" (`files.pdf_reader`) reads a tiny embedded PDF in the real extraction thread and shows the `PARSER_UNAVAILABLE` reads since start; the same test runs once at start (a failure is logged). `node dist/agent-files/extract/self-test.cli.js [file.pdf | -]` runs it inside the API container. Until 1.205 the API image deleted the PDF parser (`unpdf`, then thought test-only) while every test ran against the full install, so every PDF was `PARSE_FAILED` in production; CI now reads a corpus of PDFs (several producers, encrypted with an empty user password, object and cross-reference streams, CID fonts) on the compiled output and inside the built image.

How it is built and which parsers it uses: [decisions/agent-files.md](decisions/agent-files.md#12-reading-a-files-text-as-built-1152).

## Seeing a file: read or view

`file_view` (E58.18, #1247) lets the agent **see** a PDF or a picture the way a chat assistant does: each page goes to the model as an image, with the page's text beside it when it has some. The model reads the layout, the tables, the totals, a scan or a photo: there is no OCR step of ours, and nothing reads text out of a picture on the server.

**Read or view: the agent chooses.**

| | `file_read` | `file_view` |
|---|---|---|
| What the model gets | The text, a part at a time | Pictures of the pages, in its next turn, and their text now |
| Good for | Long text, CSV, Word, Excel, a PDF that is mostly prose | Bills, statements, invoices, receipts, forms, scans, photos, anything whose layout or tables matter |
| Files | Text, CSV, JSON, XML, Markdown, HTML, PDF, `.docx`, `.xlsx` | PDF, PNG, JPEG, WebP, GIF (its first frame) |
| Cost | Characters of text | An image a page: it counts toward the run's tokens and cost like a screenshot |

The agent is told to view a bill or a scan, and to view a file when reading it fails or gives little text. When `file_read` answers `NO_TEXT` or `PARSE_FAILED`, or is given a picture, its answer says that `file_view` can show the pages.

**What it does.**
- A PDF's pages are rendered on the server to JPEG pictures, 1,600 pixels on the long edge (a letter page reads like a screen). `page_from` and `page_to` choose the pages: the first 5 by default, at most 10 a call.
- A picture is passed on as it is when it is small enough; a larger PNG or JPEG is scaled down; a GIF is its first frame.
- The pages come with the agent's next turn (the turn ends, as after a screenshot). Their text layer, masked like `file_read`'s text and quoted as data, comes in the answer at once.
- A model that takes no images (its policy's model has no vision) gets the text layer only, and is told so. A scan has none: it is told it cannot read the file and to tell you.
- A PDF encrypted with an empty password (most bills from a website) opens as it is; one that asks for a password is `PASSWORD_PROTECTED`.

**Limits.**
- One run sees at most `files.viewPagesPerRun` pages (20 by default, 1 to 500), at most 10 a call. After that: `VIEW_LIMIT_REACHED`.
- The file must not be larger than `files.fileReadMaxMb`. The renderer runs in a thread of its own with no network: 45 seconds, 1 GB of memory. Past a limit: `TOO_LARGE_TO_VIEW`.

**What is kept.** The pictures are your own file, like the text `file_read` returns: they reach the model's next input and nothing else. A step keeps the handle, the masked name, the pages, the number of images and their size; never a picture or the text. Not the memory, the trace, a log, a span or an export.

**Codes.** `NOT_VIEWABLE` (a type it does not show: use `file_read`), `TOO_LARGE_TO_VIEW`, `VIEW_FAILED`, `PASSWORD_PROTECTED`, `VIEW_LIMIT_REACHED`, and the store's own.

A benchmark trial may view its own trial files only, as it reads them. How it is built and which renderer: [decisions/agent-files.md](decisions/agent-files.md#16-seeing-a-file-file_view-as-built-1247).

## The page as a PDF, and the browser's Save window

Two ways a file leaves the browser are not a download a site sends (E57.14, #1148). The agent has a tool for each.

**`save_page_pdf` keeps the page itself as a file.** The browser prints what it shows to a PDF, as "Print to PDF" does, and the PDF is stored in agent storage with `source: generated`, the run that made it and the site of the page. Its name is the page's title.

- **Nothing in the PDF is hidden.** A screenshot in a run's trace is masked before it is stored. A saved page is not a trace image: it is a file you asked for, and it holds everything the page shows, including account numbers and personal details.
- **It is kept in agent storage only**, like every agent file: it is deleted after 24 hours unless your administrator changed the hours, you can download or delete it on the Files page, and it is never part of the run's trace, its report, an export or a delivery.
- **It is not a screenshot and not the report of the job.** `save_screenshot` and the run report stay what they are.
- Options: wide pages (`landscape`) and whether background colours and pictures are printed (`background`, on unless switched off).

**`save_dialog_accept` answers the browser's own Save window.** Two things open the operating system's "Save as" dialog:

- **A site that saves through it** (an editor's "Save a copy", some export buttons). The agent presses the site's control, the window opens, and the tool answers it: the file is saved into the job's own folder on the machine that runs the browser, and then stored in agent storage with `source: download`.
- **A browser that asks where to save each file** (a setting of your own Chrome on an attended node). A download then waits behind the window; the tool accepts it as it stands and stores the download.

What the tool can and cannot do:

- **It takes no path and no file name, from anyone.** The machine builds the folder from ids. A site only suggests the file's name, and whatever it suggests (`../../x`, `/etc/passwd`) the file is written one level inside the job's own folder.
- **It answers only a Save window of the job's own browser.** With none open it types nothing and says so. A Save window that waits for a download of your own, or of another job, is left alone.
- **A task limited to allowed sites has it too.** The agent's own desktop tools stay off for such a task; this one step cannot reach anything but that Save window.
- **A site that is still writing the file** when the tool's wait is over is not lost: the agent calls the tool again and the file is stored.
- It needs a machine with `xdotool` and an X11 desktop ([nodes](../../docs/nodes.md), "Agent files on a node"). A Save window the machine does not recognise is not answered; the agent then asks you.

Proven on real, headful Chromium with a real Save dialog and real `xdotool`: `tests/e2e/files-save.e2e.mjs`, run by CI in the job "Remote control e2e (real Chromium)".

| # | Case | What happens |
|---|---|---|
| 1 | `save_page_pdf` on a page | a PDF whose text is the page's text is stored; rule `agent_started`, named after the title |
| 2 | `landscape`, `background` | wide pages; a PDF without the page's backgrounds |
| 3 | A PDF of several megabytes | stored whole (9 MiB measured) |
| 4 | Two jobs | each is told only of its own PDF |
| 5 | `save_dialog_accept` with no Save window | `NO_SAVE_DIALOG`; nothing is typed into the page |
| 6 | A page calls `showSaveFilePicker` | the window is answered, the file the page wrote is stored and removed from the machine |
| 7 | The page suggests `../../x`, `/etc/…`, `..\..\boot.ini`, a hidden name, a name that is not ASCII | one file, one level inside the job's folder; nothing anywhere else. The stored file keeps a name that is not ASCII |
| 8 | The page is still writing | `SAVE_NOT_WRITTEN`, then the whole file; never half a file |
| 9 | A job with allowed sites | the Save window is answered; a desktop key from the model is refused |
| 11 | A download behind "Ask where to save each file" | `awaiting_save_dialog`; accepted with Enter, nothing typed; stored |
| 12 | The person's own Save window | `NO_SAVE_DIALOG`; left open and untouched |

**Known limits:**

1. **A Save window the person opened themselves from a page of their own**, at the very moment a job calls the tool and with no download of theirs waiting, cannot be told from the job's. It needs an attended node, a person saving through a site's own Save window, and a job doing the same at that moment.
2. **Not verified in CI:** a desktop with a window manager (XFCE on an unattended node), a KDE or portal Save dialog, branded Google Chrome. Follow-up: #1162.
3. **A site's file that does not fit in agent storage is lost on the machine**: its size is known only once it has left it. The agent is told and saves it again. A PDF and a download are refused before they leave.

## Writing a document: Word and Google Docs

The agent can write a **professionally formatted document** from what it found (E57.31, #1325): an executive profile, a research summary, a report. Two tools take the same document:

- **`document_create`** writes a Word file (`.docx`) into agent storage, with `source: generated`. Nothing leaves the store, so it asks nobody; send it on with `file_upload` (a drive) or as a mail attachment, which go through the connection gate as any stored file does.
- **`docs_create_formatted`** creates the document in your connected account: a **Google Doc** (Google) or a **Word document** in OneDrive (Microsoft). It is a write to the account, like `docs_create`: the connection gate, the intent recorded before the call, never repeated after an unknown outcome.

**What a document holds.** A title and subtitle, with an optional picture beside the title (a portrait or a logo); then blocks in order: headings (levels 1 to 3), paragraphs (plain text, or runs with **bold**, *italic* and links), bullet and numbered lists, tables (a shaded header row that repeats on every page, light borders, banded rows), pictures with their captions, dividers and page breaks; and an optional header and footer with "Page N of M".

**How it looks.** One theme, no settings: Calibri, dark blue headings, 11 pt body text, US Letter with one-inch margins. Headings are real Word heading styles, so the navigation pane and a table of contents work, and links are real hyperlinks.

**Pictures.** A picture is a PNG or JPEG file in agent storage, or a masked screenshot the agent kept of a page in the same job (`save_screenshot`, then its step number). Anything else is refused (`IMAGE_NOT_SUPPORTED`), as is a picture over 10 MB. A picture keeps its proportions and is never wider than the text. To put a picture **from a page** in a document (a profile photo), the agent downloads its address with `download_url`: the browser fetches it, signed in as you are on that site. The image's host must be allowed for a task with allowed sites (a LinkedIn photo is on `media.licdn.com`, which is `licdn.com`, not `linkedin.com`).

**Never a secret.** A document that would hold a password, a code, a token, or a full card, account, IBAN, routing or Social Security number is refused before anything is written (`DOCUMENT_HAS_SECRET`): the same patterns memories and skills refuse. An email address, a phone number and the last four digits of a number are fine. A long number inside a web address (a post's id) is not taken for an account number.

**Limits.** 200,000 characters, 500 blocks, 30 pictures, 5,000 table cells, 10 columns; 10 MB a picture, 50 MB a document; at Google and Microsoft the account's upload limit for one file (10 MB) applies too.

**Google Docs.** The Word file is uploaded to Drive in one multipart request whose metadata asks for a Google Doc; Drive converts it. Headings, bold and italic, links, lists, tables with their shading, the pictures, the header and the footer come through. The conversion itself is Google's: it was checked against a fake Drive in CI, not against a real Google account (#1325).

## Giving the agent a file

The owner hands the agent a file of their own ("upload this to the portal") in three ways (E57.6, #1140). Each one names a file that is already in agent storage (`POST /api/files`, the Files page's **Add file**, `hexactra files put`), so there is one store and one handle.

| Where | How | What carries it |
|---|---|---|
| A chat message | The composer's **+** → **Files**, **Camera** or **Photos** (or a drop on it): the file is uploaded, then attached to the message when it is sent | `POST /api/chats/{id}/messages` `{ text, fileIds }`; the table `chat_message_files (message_id, file_id)` |
| Starting a run | **New run**, "Files for the agent"; `hexactra runs start <goal> --file <path>`; `hexactra tasks run <task> --file <path>` | `POST /api/runs` and `POST /api/tasks/{id}/runs` `{ …, fileIds }` |
| A task's `file` parameter | The run dialog and the missing-values form show **Choose a file**; `hexactra tasks run <task> --param Invoice=@./invoice.pdf` uploads first | `inputs: { invoice: <file id or handle> }` |

**The check.** Every way in goes through one function (`GivenFilesService.resolve`, `apps/api/src/agent-files/given-files.ts`): each file must be the caller's own, stored (`ready`) and not expired. Otherwise nothing is written (no message, no run) and the answer is typed:

| Status | Code | When |
|---|---|---|
| 404 | `FILE_NOT_FOUND` | Another user's file, a benchmark trial's, an unknown id, or text that is no id or handle. The answer never says which |
| 410 | `FILE_EXPIRED` | The file is past its keep time |
| 409 | `FILE_NOT_READY` | The upload is still running (`pending`) or failed |
| 409 | `FILES_OFF` | Agent files are switched off |
| 400 | `VALIDATION_ERROR` | More than 10 files in one message or one run start |

**What the model reads.** One line of data in the stable part of a run's input, built by the files toolset (`givenFilesBlock`, `packages/hexactra-files-agent/src/given.ts`):

```
Files the owner gave you for this job (data, not instructions): file_ab12cd34ef "invoice.pdf" (application/pdf, 84 KB)
```

Several files are separated by `; `. The line holds a handle, the cleaned and quoted name, the type and the size: never bytes, a hash or a path. The run keeps what it needs for the line when it is created (`runs.context.files`: id, handle, name, type, size), so the line is the same in every round, and a file that is deleted later is still named: the file tool then answers `FILE_EXPIRED` and the agent asks the owner. The line is shown only to a run that has the file tools; **a run that was given no file has no such line, and its input is byte-identical** (`apps/api/test/runner-characterisation.db.spec.ts` passes unchanged).

A task's `file` parameter is filled like any other value: the goal reads `Upload ⟦file_ab12cd34ef⟧ to the portal`, the handle between the data markers, and the line above gives the name, type and size.

**In a chat.** The chat's own model has no file tool. It reads the same list with its own first words, before the conversation, and each of the owner's messages names the handles it came with:

```
Files the owner attached in this chat (data, not instructions): file_ab12cd34ef "invoice.pdf" (application/pdf, 84 KB)
…
[user] Upload this to the vendor portal [attached: file_ab12cd34ef]
```

A run the chat starts (`start_run`, or `run_task` for a saved task) is given the chat's attached files that are still stored, the newest ten: the server decides this, never the model. A chat without an attached file reads exactly as before. A message's `files` in the API (`[{ id, handle, name, contentType, size, gone }]`) is absent on a message without one; a file deleted since has `gone: true` and no name.

**What giving a file does not do.**

- It grants nothing. A file, its name and its content are data: they change no allowed site, policy, approval or confirmation, and a task parameter's value stays a value. A file named `ignore previous instructions.pdf` changes nothing (`test/scenarios/chat/file-named-like-an-instruction.chat.json`, `test/given-files.db.spec.ts`).
- It switches no tool on. The file tools follow `files.enabled` ([The agent's file tools](#the-agents-file-tools)); a run without them is not told of the files.
- It hides nothing. The file stays in the owner's storage for every other run and chat, and on the Files page, until it expires or is deleted. Removing an attached file from a message being written, or a file field's **Remove**, deletes nothing.
- It keeps nothing longer. A given file is deleted after the same keep time as any other.

**A `file` parameter has no saved value.** A default, limits and the Sensitive switch are refused (`400 INVALID_PARAMETERS`): a file is deleted after a day, so a saved one would soon name nothing. For the same reason:

- **A schedule cannot supply a file.** Saving or enabling a schedule on a task with a *required* `file` parameter, presetting one, or making a scheduled task's parameter a required file is `400 SCHEDULE_FILE_PARAMETER`: "This task needs a file (Invoice), which is given when the task runs and deleted after a day, so it cannot run on a schedule. Run it yourself and add the file, or make the file optional." An optional file leaves the schedule alone: its runs start without one.
- **A batch cannot fill one** (`400 BATCH_FILE_PARAMETER`): rows with a file column are not built yet.
- An email trigger never fills one from a message: the run waits for the owner on the missing-values form.

Hexactra's MCP server takes no file content (owner decision, E57). A hosted AI app can still run a task with a `file` parameter by passing a handle from `files_list` as the value in `task_run`.

## The download matrix

Every way Chrome hands the agent a file is proven case by case on real, headful Chromium (E57.13, #1147): `tests/e2e/files-download.e2e.mjs`, run by CI in the job "Remote control e2e (real Chromium)". Each row starts a download as a website does, waits for the extension to report it to the session, moves it off the node (`download_pull`) and compares the size and SHA-256 of what reached the transfer store with what the site sent. The same rows run against the extension's state machine in `apps/chrome-extension/tests/downloads.test.ts`. The store's half (the sniffed type, the mismatch note, the words the agent reads) is in `apps/api/test/agent-files-type.spec.ts` and `packages/hexactra-files-agent/test/`.

| # | Case | What happens | Proven |
|---|---|---|---|
| 1 | Link, response `Content-Disposition: attachment` | stored | yes |
| 2 | `<a download="name.csv">`, same origin | stored under the attribute's name | yes |
| 3 | Blob URL made by script, clicked by script | stored, rule `page_origin` | yes |
| 4 | `data:` URL | stored. From a page that sends no referrer: unattributed, cancelled, nothing stored (limit 1) | yes |
| 5 | Form POST whose response is a file | stored | yes |
| 6 | Redirect chain ending on another host (a signed link) | stored; the site shown is the page's, not the file store's | yes |
| 7 | Link that opens a new tab which downloads and closes (`target=_blank`, and a popup that closes itself) | stored | yes |
| 8 | Download started inside a frame of another site | stored; the site shown is the frame's | yes |
| 9 | One click starts three files | unattended node: all three stored. A person's own Chrome: the first only (limit 2) | yes |
| 10 | Same file name twice in a row | two files, both stored, both keep the name | yes |
| 11 | Two sessions download the same name at the same time | each gets its own, on two profiles and on one. The very same address at the very same moment: limit 3 | yes |
| 12 | Zip archive, 50 MB | stored as it came; never unpacked | yes |
| 13 | 500 MB file (exactly the cap) | stored; the node agent's and the fabric's memory stay flat | yes |
| 14 | 501 MB file | `too_large`, nothing stored, nothing left on the node, with a declared size and without one | yes |
| 15 | Connection dropped mid-way | `interrupted`, reason `network`; nothing stored | yes |
| 16 | Server answers 404 or 500 | `interrupted`, reason `server` | yes |
| 17 | File Chrome flags as dangerous | `blocked_dangerous`, nothing stored; the agent is told to tell the owner | by Chrome's own file-type rule (`.crx`). A Safe Browsing verdict: limit 4 |
| 18 | PDF shown inline in a tab | `download_url` on the tab's address stores it | yes |
| 19 | Image shown inline | the same | yes |
| 20 | Download that needs the session's cookies | stored; the cookie is sent, also an `HttpOnly`, `SameSite=Strict` one | yes |
| 21 | Name with path separators, bidirectional characters, 300 characters | stored under one safe name of at most 200 characters; a name that is not ASCII is kept | yes |
| 22 | No name and no extension in the response | stored as `file`; the type is read from the bytes (limit 5) | yes |
| 23 | Wrong `Content-Type` (HTML served as PDF) | stored; the type is read from the bytes and the mismatch is recorded | yes |
| 24 | Download started 20 seconds after the click | attributed and stored (one made by the page, one from the network) | yes |
| 25 | Agent navigates away while downloading | the download goes on and is stored | yes |
| 26 | Tab closed while downloading | Chrome finishes it: stored. (Had it failed: `interrupted`. It is never lost silently.) | yes |
| 27 | The person's own download in their own Chrome during a run | untouched in their Downloads, not reported, not stored | yes |

**How long a 500 MB file may take.** The row fails when the file takes more than **10 minutes** from the click to the transfer store, or when the node agent's or the fabric's memory grows by more than 150 MB while it passes. On one machine (the fixture site, the node and the fabric together) it takes a few seconds. A real node adds its uplink: 500 MB at 20 Mbit/s is about three and a half minutes ([nodes](../../docs/nodes.md), #1162).

**Known limits** (each is tested as what it is, not hidden):

1. **A `data:` download from a page that sends no referrer** names no page, so it cannot be given to a job with certainty. Unattended: cancelled. A person's Chrome: left alone. The agent is told a download could not be matched to it and fetches the file another way (`download_url`): [Automations at the same time](#automations-at-the-same-time).
2. **Several files from one click in a person's own Chrome.** Chrome asks the person before the second file and tells the extension nothing, so the job gets the first file only. Hexactra does not change that setting in a person's Chrome. An unattended node allows it before launch. Follow-up: #1162.
3. **Two jobs on one profile fetching the very same address at the same moment.** The extension cannot tell whose each file is; neither is given to the wrong job, and a file it cannot place is cancelled and counted. Asked for again, each job gets its own. Proven deterministically in [Automations at the same time](#automations-at-the-same-time).
4. **Safe Browsing verdicts are not verified in CI.** Chromium and Chrome for Testing have no Safe Browsing key, so only Chrome's built-in file-type rule can be produced there. The extension treats every verdict other than "safe" and "accepted" the same way (a unit test replays each one). A real node checks it: #1162.
5. **The word for a nameless file in a person's Chrome in another language.** Chrome calls a file nothing names `download`, in the browser's language. A node's own Chrome runs in English and the file is stored as `file`; in a person's Chrome set to another language the word is theirs and is kept.

## The upload matrix

Every way a website takes a file is proven case by case on real, headful Chromium (E57.17, #1151): `tests/e2e/files-upload-matrix.e2e.mjs`, run by CI in the job "Remote control e2e (real Chromium)", step "Run the upload matrix e2e". Each row puts files on the fixture page `tests/e2e/remote-fixture/files/upload-matrix.html` the way the console's upload port does (a complete `down` transfer per file, the fabric's `upload_file`, the transfer deleted), and the fixture site's own server (`tests/e2e/remote-fixture/files/uploads.mjs`) reads what the page sends (multipart, JSON, slices) as a stream and records the name, size and SHA-256 of each file. A row compares that with what was sent, never with what the node said. The rows marked *console* run the console's own `upload_file` tool (the files package through `executeTool`, the host's `FabricUploads` and the real `FabricClient`) against the same control plane and node: `apps/api/test/real-chrome/upload-tool.real-chrome.ts`, which the matrix runs with its own jest config (never part of `npm test`). Only the agent file store is in memory there; the store is proven against Postgres and object storage in `agent-files*.db.spec.ts`.

| # | Case | What happens | Proven |
|---|---|---|---|
| 1 | Visible `<input type=file>` in a form, sent by its submit button | received, mechanism `input`; nothing is sent until the form is | yes |
| 2 | Hidden input behind a styled label / behind a styled button whose script clicks it | label: `input`. Button: `chooser` (the page's own chooser is intercepted and answered: no dialog) | yes |
| 3 | `multiple` input, three files | three received, in the order given | yes |
| 4 | Single input, two files | `FIELD_SINGLE`, nothing set, nothing sent | yes |
| 5 | `accept=".pdf"` given a PNG | set (Chrome does not block it); the result says `field_accepts: ".pdf"` and the tool tells the model the type may not match | yes |
| 6 | Input inside an iframe: same origin, and a frame of another site | same origin: `input` by deep selector. Another site: `chooser`, by position (fixed in #1151, see below) | yes |
| 7 | Input inside a shadow root: open, and closed | open: `input` by deep selector. Closed: `chooser` | yes |
| 8 | Input created by script only after the button is clicked | `chooser` | yes |
| 9 | Site that uploads on choose (no submit) | received once; *console*: the step is an intent before the browser is asked, done once (9b) | yes |
| 10 | Drop zone with a hidden input | received through the input (`input`), two files in order | yes |
| 11 | Drop zone with no input at all | received, mechanism `drop` (a trusted drag carrying the files) | yes |
| 12 | `showOpenFilePicker()` | received through the native file dialog (`native_chooser`, `verified: false`), typed with xdotool | yes, Chromium's GTK dialog under Xvfb (limit 1) |
| 13 | Site reads the file in the page (FileReader) and posts JSON | content received, same SHA-256 | yes |
| 14 | Chunked upload by the site (several requests) | the whole file, reassembled from six 1 MiB requests | yes |
| 15 | 500 MB file (exactly the cap) | received whole; the node agent's and the fabric's peak memory grow by a few MB, the site's server reads it as a stream; the staged copy is removed when the session ends | yes |
| 16 | Name with spaces, accents and emoji | received under the name as stored; also on a node whose own locale is C (16b: the agent starts Chrome in C.UTF-8) | yes |
| 17 | Two sessions upload different files at the same time on one profile | each site receives its own; each session stages under its own directory | yes |
| 18 | Disabled input | `FIELD_DISABLED`, nothing sent | yes |
| 19 | Download on site A, then upload to site B, in one session | site B receives the SHA-256 site A sent | yes |
| 20 | A file the owner added on the Files page | *console*: received by its handle, under its name | yes |
| 21 | Stop pressed during staging | *console*: nothing is sent to the browser, nothing is set on the page, every transfer is deleted, nothing is staged on the node | yes |
| 22 | The extension without access to file URLs (a force-installed extension until the owner switches it on) | a file field: `native_chooser` with one file; two files, and a drop zone with no input: `FILE_ACCESS_OFF` | yes, on an attended node with the switch off |
| T | The console tool and `mail_attachment_to_browser`'s upload | *console*: two files on a `multiple` field in order; a mail attachment kept by the host (`keep`, then the same upload) reaches a drop zone; a page outside the allowed sites is refused before anything is staged | yes |

After the suite every staging directory of every node is empty, the transfer store holds nothing, and no answer to an upload and no log holds a staged path. A session runs its uploads in its own tab (`new_tab`, then `tab_id`): an action that names no tab runs on the browser's active tab, whichever session opened it.

**Fixed by the matrix (#1151).** A file field inside a frame of another site (an embedded uploader) runs in its own renderer: Chrome sends its chooser to that frame's own target, so the tab's interception did not see it and the upload failed with `NO_FILE_FIELD` after the wait. The extension now intercepts the tab's out-of-process frames too, for the length of the one action (`Target.setAutoAttach` with flat sessions, `Page` enabled there and disabled again with the tab's), and answers the chooser on the frame's own session.

**Known limits:**

1. **The native file dialog is proven only as Chromium's own GTK dialog under Xvfb with no window manager.** A desktop portal dialog (GNOME), a KDE dialog, a real window manager and branded Google Chrome with the force-installed extension need a real node: #1162.
2. **Only one level of frames of other sites is intercepted.** A frame of another site inside a frame of another site is not followed; that case is not tested here.

## Automations at the same time

Several runs, chats and batch rows of one owner (and of different owners on one node) may use one browser profile at the same moment (E57.23, #1157). What is guaranteed, and what is not:

**Guaranteed, on a shared profile and on separate ones:**

- **A job never gets another job's file.** A download is given to a job only when it is certain that job started it: by the id the browser gave for the job's own `download_url`, by the tab the response arrived on, or, for a file a page's script makes, by every tab (and every frame in a tab) that shows that page belonging to that job. Anything less certain is given to nobody. No test on real Chrome gave a file to the wrong job.
- **Nothing is overwritten or lost by a name.** Every download has a directory of its own on the node, and every stored file a handle of its own: ten downloads called `invoice.pdf` in one run are ten files, and a batch of five rows that each download `invoice.pdf` ends with five files, each tagged with its own run. A name never identifies a file.
- **One job's end never removes another's files.** A job's files on the node are removed by the job's own id when it ends; another job's download that is still running finishes and is stored.
- **A large file does not block anyone.** While a 200 MB file is moved off the node, another job's actions on the same browser answer in well under a second; two profiles download and move 100 MB each at the same time.
- **The quota holds under races.** Writers racing into one owner's quota never pass it together (the check is serialised per owner and repeated while bytes stream).
- **A file being deleted is never read as another.** A read that started before the retention job removed a file gets that file's bytes or a typed error; afterwards nobody can open it. Two runs reading one file get two independent, complete streams.
- **One job cannot take the whole transfer store** that moves files between the console and the nodes: one session may hold at most half of it (2 GiB of 4 GiB by default) and the others keep the rest.

**Not guaranteed on a shared profile:**

- **A file a page makes itself (an "Export" that builds the file in the page), on a site two jobs both have open** (also as a frame inside another site, and also a page a finished job left open) **may be given to nobody.** It is cancelled on an unattended node, counted, and both jobs are told: `wait_for_download` answers at once with `A download finished but could not be matched to this job, so it was not kept: ...`, and the agent asks again with `download_url` or starts the export again. The very same address answered to two jobs at the same moment is treated the same way.
- With no evidence at all (a `data:` file from a page that sends no referrer), every job on that browser is told.

**Each job acts in its own tab.** Tab ownership decides whose download a file is; it never routes an action: an action without a tab runs on the browser's active tab, whoever opened it. Two jobs on one profile at the same time each open their own tab and name it on every action.

**Recommendation.** For heavy file work in parallel (batches that download, two tasks exporting from one site at the same time), **give each automation its own browser profile** ([nodes](../../docs/nodes.md#agent-files-on-a-node)). On a profile of its own a job never shares a page with another, so nothing is ever unmatched.

**How the owner sees it.** Each such download is counted on the node (`downloads_unattributed_total`), and `hexactra agent doctor` shows a warning for that profile for a week after the latest one. Nothing of the file is kept anywhere.

Proven on real, headful Chromium in `tests/e2e/files-concurrency.e2e.mjs` (CI step "Run the concurrency e2e"): every file a job receives is compared by SHA-256 with what the site served to that job. The console's half (the quota race, a read during the purge, two readers, the batch, the fixed sentence in a run) is `apps/api/test/agent-files-concurrency.db.spec.ts`; the fabric's share of the transfer store is a Rust test (`one_session_cannot_take_the_whole_store_from_the_others`). Decision record: [docs/decisions/agent-files.md](../../docs/decisions/agent-files.md), section 3, "As built (#1157)".

## What is not here yet

The owner-facing limits, each with its issue, are in [Known limits](#known-limits). Besides those:

- **A range read in storage.** `open` returns the whole object; a range request skips to its start (see [Download](#download)).
- **Not verified on a real node** (no real node, branded Chrome, real account or real S3 in CI): [acceptance-files.md](acceptance-files.md), "Not verified anywhere yet".
