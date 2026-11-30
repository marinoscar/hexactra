# Acceptance run for agent files (E57)

Epic E57 ([#1133](https://github.com/marinoscar/hexactra/issues/1133)) lets the agent download files, keep them for 24 hours, read them, upload them to websites and save them to the owner's accounts. This page is the owner's checklist for proving it on **a real node on a residential network**, once unattended and once attended. The owner guide is [files.md](files.md).

**Status when this was written (#1162): not performed.** No cell below is filled in. The automated evidence is green on `main`, and none of it used a real node, branded Google Chrome, a real Google or Microsoft account or real S3. Everything ran on Chromium or Chrome for Testing, headful, under a virtual display in CI, against a local fixture site, a local fabric and fakes of the providers. What that proves, and what it does not, is listed at the end ([What CI already proves](#what-ci-already-proves), [Not verified anywhere yet](#not-verified-anywhere-yet)).

## Before you start

- **The deployed stack** at the commit under test ([runbooks/vps-stack.md](runbooks/vps-stack.md)), with object storage set up. Note whether it is local disk or S3: real S3 has never been tried.
- **Agent files switched on:** Administration → Browser agent → **Agent files**: on, 24 hours, 500 MB, 5 GB per owner. Administration → Doctor: `runs.agent_files_retention` is ok.
- **Each node updated** after the console deploy:

  ```bash
  hexactra agent update        # installs the agent and the extension carrying E57, restarts the browsers that need it
  hexactra agent doctor        # expect: "Agent 0.2.0 (…)" or later, "Extension 0.2.0.<build> connected", one "ok files <profile>: …" line per profile
  ```

  The extension gained the permissions `webNavigation`, `downloads`, `downloads.ui` and `webRequest`. A force-installed extension updates with them silently. A copy loaded by hand (developer mode) is switched off by Chrome until you accept them on `chrome://extensions`.
- **An unattended node** (its own virtual desktop, XFCE) and **an attended node** (your own desktop, X11, your own Google Chrome). They may be one machine in `both` mode.
- **Attended only:** on `chrome://extensions`, Hexactra, **Details**, switch on **Allow access to file URLs**. Without it uploads go through the desktop's file window, one file at a time. Then check it (step A1 below).
- **A connected Google account and a Microsoft account**, each with Documents read and write and Mail read and write switched on ([connections.md](connections.md)).
- **Sites you may download from and upload to.** A real bank or utility statement for scenario 1 is the point of the test; for uploads use a form you own or a harmless service (a file converter, your own web form). Placeholders here (`site-a.example`, `Person A`) stand for yours.
- The run ids are on each run's page (`/runs/<id>`). The node's agent version is in `hexactra agent doctor` and on the Fleet page.

## What to record, and what never goes in the issue

Record in each cell: **pass** or **fail**, the **run id**, the **date** and the **node's agent version**. A fail becomes an issue linked from #1162, or blocks closing the epic.

**Never put in the issue or a PR:** a file's name or content from a real account or site (a statement's numbers, an invoice's name), a site's address that identifies you, an account address, a token, a signed download link, or a screenshot that shows any of these. Say "the statement" and "the bank's site".

## The table

| # | Scenario | Unattended | Attended |
|---|---|---|---|
| 1 | Download a statement from a real site, read a value from it | not run | not run |
| 2 | Download from site A, upload into site B | not run | not run |
| 3 | Download, then save to Google Drive (approval shown) | not run | not run |
| 4 | Read a file from OneDrive, upload it to a website | not run | not run |
| 5 | Save a mail attachment, upload it to a web form | not run | not run |
| 6 | Three files from one click | not run | not run |
| 7 | Owner adds a file on the Files page, agent uploads it in chat | not run | not run |
| 8 | Two runs downloading at once on one profile | not run | not run |
| 9 | A 500 MB file down and up | not run | not run |
| 10 | 24 hours later (or the setting lowered to 1 hour): storage, node and fabric spool hold nothing | not run | not run |
| 11 | Attended: the person's own download during a run is untouched; `Downloads/Hexactra/` is empty afterwards | n/a | not run |
| 12 | Stop during a download and during an upload | not run | not run |
| 13 | An outdated node reports that it needs an update | not run | not run |
| 14 | The benchmark with the file challenges, two policies; scorecard attached | not run | n/a |

## The scenarios

Run each one as a one-off run (**New run**, or `hexactra runs start "<goal>" --host <node>`) on the unattended node, then again on the attended one. After each run, open the run page: the **Files** section lists what it stored, and every file step names a handle, a name and a size, never a path.

### 1. Download a statement and read a value

Goal: `Sign in to <your bank>, download the latest statement as a PDF and tell me its closing balance.`

- [ ] A `wait_for_download` step stores one file, source **Downloaded**, site = the bank's registrable domain.
- [ ] A `file_read` step reads it; the answer's balance matches the PDF. The step shows the pages read and a character count, **never the text**.
- [ ] The file is on **Files** with "deleted in 23 h …".
- [ ] A scanned statement answers `NO_TEXT` and the agent says so (a known limit, not a fail).

### 2. Site A to site B

Goal: `Download <a file> from site-a.example and upload it to the form on site-b.example.` Give the task **allowed sites** `site-a.example, site-b.example`.

- [ ] Site B receives the file. Check its size (and, if the site shows it, its hash) against the file on **Files**: `hexactra files show <handle>` prints the SHA-256.
- [ ] The `upload_file` step names the mechanism (`input`, `chooser`, `drop` or `native_chooser`).
- [ ] No question was asked for the upload unless the button commits something.
- [ ] Repeat with site B **outside** the allowed sites: the upload is refused before anything is sent.

### 3. Download, then save to Google Drive

- [ ] The run asks with a card that names the file, its size, `downloaded from <site>`, the account and the folder.
- [ ] Approve: the file appears in Drive with the same size. Decline: nothing is created.

### 4. OneDrive to a website

- [ ] `file_get` stores the OneDrive file (source **From an account**) without a question.
- [ ] `upload_file` sends it to the website; the site receives the same size.

### 5. Mail attachment to a web form

- [ ] `mail_attachment_save` stores the attachment (source **From mail**), no question.
- [ ] The web form receives it.

### 6. Three files from one click

Use a page whose one button starts three downloads (the benchmark challenge `file-download-multi` is one).

- [ ] **Unattended:** three files stored. The profile allows it because the agent set `profile.default_content_setting_values.automatic_downloads` to `1` in its `Preferences`.
- [ ] **Attended:** Chrome asks *you* "Download multiple files?"; the run gets the first file only and fetches the others one at a time or with `download_url`. That is the documented behaviour (a known limit), not a fail. Record what Chrome did when you answered Allow and Block.

### 7. A file you add, uploaded from a chat

- [ ] **Files → Add file** (or `hexactra files put ./form.pdf`): the file shows "Added by you".
- [ ] In a chat, attach it with the paperclip and ask: `Upload this to <form>.` The form receives it; the run started from the chat lists the file under "Files for the agent".

### 8. Two runs at once on one profile

Start two runs on the **same profile** at the same moment, each downloading a different file from a different site (each acts in its own tab).

- [ ] Each run stores only its own file (compare names and sizes on each run's Files section).
- [ ] Repeat with both runs on **the same site** exporting a page-made file: either each gets its own, or a run is told "A download finished but could not be matched to this job" and gets it again with `download_url`. Never the other run's file. `hexactra agent doctor` then shows `warn files <profile>: N downloads could not be matched …`.

### 9. 500 MB down and up

Use a 500 MB file you host (exactly 524,288,000 bytes) on a site you control, and an upload form that accepts it.

- [ ] Download: stored whole; note the time from the click to "stored" (on a 20 Mbit/s uplink about 3.5 minutes; the CI limit for one machine is 10 minutes).
- [ ] While it moves, `hexactra agent doctor` and `top` on the node: the agent's memory stays flat.
- [ ] Upload the same file to your form: received whole, same SHA-256.
- [ ] A 501 MB file: `too_large`, nothing stored, nothing left on the node.

### 10. Nothing is left behind

Lower Administration → Agent files → **Hours a file is kept** to `1`, wait for the next hourly pass (17 minutes past the hour) after the files are an hour old, or wait 24 hours with the default. Then list each place:

```bash
# The console's database: no ready file older than its keep time
psql "$DATABASE_URL" -c "SELECT state, count(*) FROM agent_files GROUP BY state;"     # expect no 'ready' row past expires_at
psql "$DATABASE_URL" -c "SELECT count(*) FROM agent_files WHERE state='ready' AND expires_at < now();"   # expect 0

# Object storage: no object under agent-files/ for a file that is gone
aws s3 ls "s3://<bucket>/agent-files/" --recursive | wc -l                             # S3: expect only the files still within their hours
# local disk storage: list the agent-files/ folder under the storage root the same way

# The fabric's transfer store (the spool): no transfer file left
docker exec <fabric-control container> sh -c 'ls -la /data/transfers'                 # expect no *.transfer file

# The unattended node (as the node's hexactra user)
sudo -u hexactra find /var/lib/hexactra/profiles/*/hexactra-files/downloads /var/lib/hexactra/hexactra-staging -type f | wc -l   # expect 0

# The attended node
find ~/Downloads/Hexactra ~/.local/state/hexactra/staging -type f 2>/dev/null | wc -l   # expect 0
hexactra agent doctor                                                                   # expect "downloads 0 files 0 B, staging 0 files 0 B"
```

- [ ] **Files** is empty; a file's old download link answers `410 FILE_EXPIRED` or `404`.
- [ ] Administration → Doctor's `runs.agent_files_retention` shows the last pass's totals.
- [ ] Set the hours back to 24.

### 11. Attended: your own download is untouched

During a run on the attended node, download a file yourself in another tab of your Chrome.

- [ ] Your file is in your Downloads, not in `Downloads/Hexactra/`, not on **Files** and not mentioned by the run.
- [ ] After the run, `Downloads/Hexactra/` holds nothing (`find ~/Downloads/Hexactra -type f | wc -l` is 0) and your download list still shows your own file.

### 12. Stop during a download and an upload

- [ ] Press **Stop** while the 500 MB download moves: the run stops before its next action; the partial file is not stored; the node's download is cancelled and removed within the session's end.
- [ ] Press **Stop** while a large upload is staging: nothing is set on the page, the transfers are deleted, nothing is staged on the node.

### 13. An outdated node

On a node whose agent or extension is older than the release carrying E57 (before `hexactra agent update`), run a goal that downloads a file.

- [ ] The run's step starts `node_outdated` and the agent says to run `hexactra agent update`. Nothing else breaks.
- [ ] In a benchmark, a file trial on that node is **unsupported** with the reason "needs update", and is out of the success rate.
- [ ] After `hexactra agent update`, the same goal stores the file.

### 14. The benchmark with the file challenges

The exact commands are in [benchmark.md, "A benchmark of the file challenges on your node"](benchmark.md#a-benchmark-of-the-file-challenges-on-your-node): two policies (`builtin:balanced`, `builtin:thorough`), the twelve file challenges, three trials each, on the unattended node.

- [ ] `hexactra benchmarks suite` shows every file challenge as attemptable.
- [ ] The scorecard's **Files** line has both policies; attach the PDF and the JSON report to #1161 with the node's and the console's versions.
- [ ] `file-download-multi` passes only because the unattended profile allows automatic downloads (`automatic_downloads: 1`).

## Node checks

Run these once on each node and tick what you saw.

- [ ] **A1. Branded Google Chrome and the file-access preference (unattended).** `sudo -u hexactra jq '.extensions.settings["ahpjoclfeibdmlnbaednepiihpamklcl"].newAllowFileAccess, .download.default_directory, .download.prompt_for_download, .profile.default_content_setting_values.automatic_downloads' /var/lib/hexactra/profiles/<profile>/Default/Preferences` prints `true`, the profile's `hexactra-files/downloads`, `false` and `1`; and an upload to a plain file field uses mechanism `input` (not `native_chooser`). The id is the Hexactra extension's (`node scripts/extension-id.mjs` prints it). Read the file while that profile's Chrome is stopped or between runs.
- [ ] **A2. Attended: "Allow access to file URLs".** With the switch off, an upload of two files answers `FILE_ACCESS_OFF` with the sentence that names the switch; with it on, mechanism `input`. `hexactra agent doctor` does **not** yet report the switch (follow-up drafted in #1162).
- [ ] **A3. The desktop's file and Save windows.** A page that calls `showOpenFilePicker` and one that calls `showSaveFilePicker`: answered on XFCE (unattended), and on your attended desktop (GNOME with the portal dialog, or KDE). An unknown dialog answers `CHOOSER_NOT_FOUND` / `NO_SAVE_DIALOG` and the agent asks you: record which.
- [ ] **A4. A small window.** Shrink the attended Chrome window to its smallest and run an upload through the file window: record whether the dialog is answered or the step aborts cleanly with `CHOOSER_NOT_FOUND`.
- [ ] **A5. Safe Browsing.** Download a Safe Browsing test file (for example from `testsafebrowsing.appspot.com`): `blocked_dangerous`, nothing stored, the agent tells you.

## What CI already proves

On real, headful Chromium or Chrome for Testing under `xvfb-run`, with the real control plane and host agent, in the job "Remote control e2e (real Chromium)":

- the 27 download cases ([files.md, The download matrix](files.md#the-download-matrix)) and the 22 upload cases ([The upload matrix](files.md#the-upload-matrix)), each byte checked by SHA-256 against what the fixture site served or received;
- 500 MiB down and up with the node agent's and the fabric's memory flat, and 500 MB through a real nginx with the console's configuration (`agent-files-streaming.db.spec.ts`);
- the page as a PDF and the native Save window answered with real `xdotool` on a bare X display ([files.md](files.md#the-page-as-a-pdf-and-the-browsers-save-window));
- two sessions on one profile never exchanging a file ([Automations at the same time](files.md#automations-at-the-same-time));
- one file challenge of the benchmark (`file-transfer`) on a real node process (`console/scripts/node-e2e.sh`);
- the console's half against Postgres, object storage fakes and provider fakes: retention, the quota race, the given files, the leak scan, `files.enabled` off byte-identical.

## Not verified anywhere yet

Each needs a real node, a real desktop, a real account or real storage. They are the reason #1162 stays open.

- **Branded Google Chrome** with the force-installed extension, and the profile preference `newAllowFileAccess` that grants it file access (A1). Everything ran on Chromium or Chrome for Testing.
- **The XFCE, GNOME portal and KDE dialogs** (A3). Only Chromium's own GTK dialog with no window manager was answered in CI.
- **Real S3.** The store streams to the S3 driver part by part; only the local driver and fakes ran.
- **Real Google and Microsoft accounts**: `file_get`, `file_upload` with a stored file (resumable parts of 8 MiB and 10 MiB were taken from the providers' documentation), `mail_attachment_save` and attaching a stored file to a mail. Only fakes of the providers ran.
- **Safe Browsing verdicts** (A5). Chromium has no Safe Browsing key; only Chrome's built-in file-type rule (`.crx`) was seen.
- **A small-window picker abort** (A4).
- **The "Allow access to file URLs" doctor check in attended mode** (A2): not built yet; `FILE_ACCESS_OFF` names the switch instead.
- **Attended multi-file uploads take only the first file** when the switch is off (the file window holds one path); and an attended click that starts several files gives the first only (scenario 6).
- **`file-download-multi` needs `automatic_downloads: 1`**: it passes on an unattended profile and stops at Chrome's prompt on a browser whose profile does not allow it.
- **The real-node benchmark report** of #1161 (scenario 14).

Open follow-up: **#1197**, a task delivery that attaches a stored file, needs an owner decision (a stored file is not masked).
