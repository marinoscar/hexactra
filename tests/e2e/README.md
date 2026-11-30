# E2E Tests for Managed AI Across Remote Session and Connection Failure

This directory contains E2E tests demonstrating managed AI browser automation across remote sessions and connection failures.

## Overview

The tests verify that Hexactra can:
1. Use a persisted Chrome profile across sessions
2. Recover from client disconnections
3. Handle model outages with retry logic
4. Handle host outages and restore state
5. Retain non-secret audit evidence

## Prerequisites

- Node.js 22+
- Google Chrome or Chromium
- OpenAI-compatible model endpoint (optional, for AI-driven tests)

## Running Tests

### Run all E2E tests:

```bash
node tests/e2e/test-e2e.js
```

### Run demo:

```bash
node tests/e2e/demo-e2e.js
```

### With environment variables:

```bash
# Use a specific model endpoint
MODEL_ENDPOINT=http://localhost:11434/v1 \
MODEL_NAME=llama3 \
node tests/e2e/test-e2e.js

# Use a custom Chrome profile path
CHROME_PROFILE_PATH=/tmp/my-chrome-profile \
node tests/e2e/demo-e2e.js
```

## Test Cases

### 1. Chrome Profile Persistence

Verifies that Chrome can be started with a persisted profile and the profile directory is not deleted on shutdown.

### 2. Session State Persistence

Verifies that session state is preserved across simulated disconnections and can be restored.

### 3. Audit Evidence Retention

Verifies that non-secret audit evidence is retained and no secrets are included in logs/events.

### 4. Connection Failure Recovery

Verifies that the system can recover from client disconnections and resume execution.

### 5. Model Outage Handling

Verifies that model request failures are handled with retry logic.

### 6. Host Outage Handling

Verifies that session state can be restored after a host outage.

## Architecture

```
┌─────────────────┐
│   Test Script   │
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│  Chrome Driver  │
│ (Persisted      │
│  Profile)       │
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│   Agent Run     │
│   (SQLite)      │
└────────┬────────┘
         │
         ▼
┌─────────────────┐
│  Planning Loop  │
└─────────────────┘
```

## Audit Evidence

Non-secret evidence is retained in `/tmp/hexactra-audit-evidence.json`:

```json
{
    "sessionId": "test-session-123",
    "goal": "Test goal",
    "status": "completed",
    "steps": [
        { "step": 1, "action": "navigate", "success": true },
        { "step": 2, "action": "verify", "success": true }
    ],
    "timestamp": "2026-10-16T..."
}
```

## Connection Failure Simulation

The tests simulate connection failures by:
1. Saving session state to disk
2. Simulating client disconnection
3. Verifying state persists
4. Simulating reconnection
5. Verifying state can be restored

## Security Considerations

- No secrets (passwords, tokens, API keys) are included in audit evidence
- Chrome profile is stored in a temporary directory
- Test results are written to `/tmp` for easy cleanup

## Download pull (E57.11, #1145)

`remote-control.e2e.mjs` proves `download_pull` on real, headful Chromium in both modes. In the person's own Chrome (attach mode, step "downloads"): a finished download is pulled, the transfer's bytes have the fixture's sha256, the file, its directory and Chrome's history entry are gone, another session cannot pull it, and the person's own download is untouched. In launch mode (step "agent files"): a blob export and a 20 MiB file (three parts of 8 MiB) are pulled and compared by sha256, and nothing Chrome downloaded is left in the profile's download directory.

## Uploads (E57.15, #1149)

`files-upload.e2e.mjs` proves the fabric `upload_file` action on real, headful Chromium, through the whole chain (control plane, host agent, native host, extension, a page whose server records every file it receives by name, size and sha256): each mechanism (`input`, `chooser`, `drop`, `native_chooser` with `xdotool` on an attended and on an unattended node, #1174), a node that stages where Chrome's picker refuses, target resolution, `FIELD_SINGLE`, a wrong hash, another session's transfer, an old node, and what is left on the node. It runs in CI after the remote-control e2e.

```bash
LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/files-upload.e2e.mjs
```

`files-download.e2e.mjs` is the download matrix (E57.13, #1147): every way Chrome downloads a file (a link, `<a download>`, a blob, a `data:` URL, a form POST, a redirect to another host, a new tab that closes, a frame, three files from one click, 50 MB and 500 MB files, a dropped connection, a server error, a file Chrome flags, a PDF and an image shown inline, a cookie, hostile names, no name, a wrong type, a late start, navigating away, a closed tab, and a person's own download) ends as the right file in the transfer store, by size and sha256, or as the right typed failure. Most rows run on an unattended node, the rows about a person's own Chrome on an attended one. A failing row is printed and the next still runs; the run ends with a table of every row. A row a machine cannot produce is printed as "not verified here" and is never counted as passed. It runs in CI after the upload e2e. The result per row and the known limits are in [console/docs/files.md](../../console/docs/files.md#the-download-matrix).

```bash
LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/files-download.e2e.mjs
HEXACTRA_E2E_ROWS=6,13 LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/files-download.e2e.mjs   # some rows (development only)
```

`files-save.e2e.mjs` covers the two ways a file leaves Chrome that are not a download event (E57.14, #1148): the page as a PDF (`print_pdf`: the PDF's text is the page's text, read with `pdftotext`; landscape and backgrounds; a 9 MiB PDF; another session is told nothing), and the operating system's Save dialog (`save_dialog_accept`, `save_pull`). The dialogs are real GTK dialogs of the Chromium under test, and the keys are the node agent's own `xdotool` calls: a page's `showSaveFilePicker` dialog is answered and the file the page wrote is pulled; hostile suggested names (`../../x`, an absolute path) land one level inside the session's own directory and nowhere else; a page still writing answers `SAVE_NOT_WRITTEN` first; with no dialog on screen the answer is `NO_SAVE_DIALOG` and nothing is typed into the page; a session with allowed sites is still served while its `desktop_key` is refused. On an attended node whose Chromium asks where to save each file, a download waits as `awaiting_save_dialog`, is accepted with Enter and stored; a Save dialog of the person's own download is left open. It needs `xdotool` and `pdftotext`/`pdfinfo` (poppler-utils).

```bash
LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/files-save.e2e.mjs
```

`files-upload-matrix.e2e.mjs` is the upload matrix (E57.17, #1151): every way a website takes a file (a form's file field, a hidden input behind a label or a button, `multiple`, two files on a single field, `accept`, frames of the same and of another site, open and closed shadow roots, an input made on click, a site that sends on choose, drop zones with and without an input, `showOpenFilePicker`, a page that reads the file itself, a sliced upload, 500 MB, names that are not ASCII, two sessions at once on one profile, a disabled field, download on one site and upload to another, and the extension without access to file URLs) reaches the fixture site's server with the same name, size and sha256, or ends as the right typed failure. Its console rows (9b, 20, 21, T) run the console's `upload_file` tool against the same stack (`console/apps/api/test/real-chrome/`); they need the console installed with its packages built and `HEXACTRA_E2E_CONSOLE=1`, which CI sets. The result per row and the known limits are in [console/docs/files.md](../../console/docs/files.md#the-upload-matrix).

```bash
(cd console && npm ci && npm run build:packages)   # Node 24, for the console rows
HEXACTRA_E2E_CONSOLE=1 LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/files-upload-matrix.e2e.mjs
node --test tests/e2e/lib/files-harness.test.mjs   # the harness's own checks, no browser
```

`files-concurrency.e2e.mjs` is automations at the same time (E57.23, #1157): two sessions on one profile and on two, downloading the same name from two sites and from one page origin at the same moment, the very same address answered to both at once, a file a page or a frame of another site makes, a page left open by a session that ended, 100 MB on two profiles in parallel, a 200 MB pull beside another session's actions, a download beside an upload, a session ending while another downloads, and ten files of one name. Every file a session receives is checked by sha256 against what the site served to THAT session (each session's page carries its name, and the site serves bytes by the request's Referer). Each session acts in a tab of its own (`new_tab`, then `tab_id` on every action): an action without `tab_id` runs on the browser's active tab, whoever opened it. It runs in CI after the upload matrix. The guarantees and the limits are in [console/docs/files.md](../../console/docs/files.md#automations-at-the-same-time).

```bash
LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/files-concurrency.e2e.mjs
```

The matrix's parts are made to be reused by the other agent-files e2e tests:

- `tests/e2e/lib/files-harness.mjs`: `createHarness()` starts the control plane, an unattended node (`startUnattendedNode`) and an attended one (`startAttendedNode`, with `inServiceWorker` and `personOpens`), and gives `act`, `run`, `evaluate`, `poll`, `nextDownload(s)`, `pull`, `assertStored`, `assertNotStored`, `row` and `finish`.
- `tests/e2e/remote-fixture/files/fixture.mjs`: `createFilesFixture()` serves the pages of that directory under `/files/` and one handler per kind of download under `/dl/`, on two host names, and `expected(key)` gives the size and sha256 of what a handler sent.

## Spikes

`tests/e2e/spikes/` holds harnesses that answer a question once on real, headful Chrome. They are not tests and are not run in CI.

- [`spikes/files/`](spikes/files/README.md): how files leave and enter Chrome (E57.1, #1134). Run with `xvfb-run -a node tests/e2e/spikes/files/run.mjs`.
