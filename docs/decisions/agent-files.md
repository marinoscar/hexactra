# Decision: agent files on the fabric side: how files leave and enter Chrome, attribution, byte transport

**Status:** accepted (E57.1, #1134, epic E57 #1133), 2026-11-29. **Scope:** the Chrome extension, the host agent, the control plane and nginx. The console's half is in [console/docs/decisions/agent-files.md](../../console/docs/decisions/agent-files.md). This record is binding for the E57 children; a child that finds it wrong corrects it in its own PR and says so.

Every statement says how it was established:

- **[spike]**: observed on real, headful Chrome by the harness in [`tests/e2e/spikes/files/`](../../tests/e2e/spikes/files/README.md): Google Chrome for Testing 158.0.8127.36, Linux x86_64, under `xvfb-run -a`, launched the way the host agent launches it (no remote debugging port, `--silent-debugger-extension-api`). The README has one row per question and the command.
- **[code]**: read in this repository at the commit this record was merged on.
- **[docs]**: from Chrome's, nginx's or a provider's public documentation as the author knew it; not tried here.
- **[decided]**: a choice this record makes.
- **not verified here**: this container could not show it; the reason is given, and a later issue is named that must.

What this container could not do: run branded Google Chrome (only Chrome for Testing is installed), run `xdotool`, `openbox` or `nginx` (`apt-get install` finds no such packages), sit at a person's desktop (attended mode), or reach Safe Browsing (Chrome for Testing has no key). Synthetic X input was sent with the XTEST extension through `python-xlib` instead of `xdotool`, with no window manager.

## The problem

The agent cannot move a file. Three things the epic's design rested on were inferences: that `DOM.setFileInputFiles` works for our force-installed extension, that a download can be given to one session without enabling a CDP domain, and that a profile's download preferences can be written before launch. The spike tested each, and found three facts that change the children's contracts:

1. **A force-installed extension has no file access.** Without it, `DOM.setFileInputFiles` and a file drag both answer `Not allowed`. [spike]
2. **Chrome's "download multiple files" prompt is invisible to the extension.** The blocked downloads raise no event. [spike]
3. **In the C locale, Chrome silently drops a file whose name is not ASCII** from `DOM.setFileInputFiles`. The agent's systemd unit sets no locale (`console/apps/cli/src/agent/unattended.ts`, `agentUnit`). [spike] [code]

## The decision

### 1. Downloads are captured by `chrome.downloads` events

- `onCreated`, `onDeterminingFilename` and `onChanged` all fire for every shape tried: a `Content-Disposition: attachment` link, `<a download>`, a blob URL, a `data:` URL, a form POST response, a redirect chain ending on another host, a `target=_blank` link whose tab Chrome closes, a `window.open` popup that downloads and closes itself, a cross-origin iframe, a blob made 6 seconds after the click, and a non-ASCII name. [spike]
- For a download from the network the order is: response headers seen by `webRequest`, then `onCreated`, then `onDeterminingFilename`. Attribution is therefore known before the file is named. [spike]
- The extension never carries bytes. Chrome writes the file; the host agent reads it from disk. [decided]

### 2. Routing: one directory per download

- In `onDeterminingFilename` the extension suggests the relative path **`Hexactra/<session id>/<download id>/<sanitised name>`** with `conflictAction: 'uniquify'`. Chrome creates the directories and writes the file there, under the profile's download directory. [spike]
- The folder name is exactly `Hexactra` (capital H) in both modes: it is what a person sees in their Downloads folder in attended mode (owner decision 7), and Linux paths are case-sensitive, so there is one spelling. [decided] This replaces the lowercase `hexactra/` in #1144 and #1148.
- `<download id>` is Chrome's `DownloadItem.id`; `<session id>` is the fabric session id from the bridge frame (#1142). Neither is model text.
- A listener on `onDeterminingFilename` must always answer. For a download that is not attributed it calls `suggest()` with no argument, which leaves Chrome's own choice untouched. [docs]
- A download started by the extension's own `chrome.downloads.download` goes through the same listener and is routed the same way. [spike]
- **"Ask where to save each file" on** (`download.prompt_for_download: true`): Chrome opens a native "Save File" dialog for every download, also for `chrome.downloads.download({ saveAs: false, filename })` and also when the listener suggested a path. While it is open the item is `in_progress` with an empty `filename` and all bytes received. Accepting the dialog as it stands (Enter) saves the file at the suggested `Hexactra/<session>/<id>/<name>`. [spike]
  - Unattended mode never sees this: the host agent writes `prompt_for_download: false` (section 6). [decided]
  - Attended mode: the person's setting is not changed. The extension reports the outcome `awaiting_save_dialog`, and the agent accepts the dialog with `save_dialog_accept` (#1148): for a download's dialog it presses Enter and types nothing. [decided]

### 3. The attribution ladder

`DownloadItem` has no tab id. The first rule that gives a certain answer wins, and the rule is recorded with the download. [decided]

| # | Rule | Evidence it uses | Result |
|---|---|---|---|
| 1 | `agent_started` | The item's `byExtensionId` is our extension and its id is one our own `chrome.downloads.download` call returned for a session | [spike] `byExtensionId` is set on those items and on no other |
| 2 | `request_tab` | An observed `chrome.webRequest.onHeadersReceived` whose `url` equals the item's `url` or `finalUrl`, with a `tabId` that a session owns (#1142) | [spike] The tab id was right in every network case: attachment, `<a download>` (request type `other`), form POST, both hops of the redirect chain, both popups (the popup's own tab id, whose opener is the session's tab), and the iframe (the top tab's id, with a `frameId`) |
| 3 | `page_origin` | For a `blob:` URL, the origin inside it; for a `data:` URL, the item's `referrer`. That origin must be the page origin of tabs owned by **exactly one** session | [spike] A `blob:` URL always carries its origin, also from a page that sends no referrer. A `data:` URL has only the referrer, which is the page's origin with no path, and is empty when the page sends none |
| - | none | | unattributed |

- Rule 2 details:
  - the extension observes requests with a non-blocking listener, filtered to the request types a download was seen to use: `main_frame`, `sub_frame`, `other`. No `responseHeaders` and no blocking; [spike] [decided]
  - a popup tab inherits its opener's session. The opener is `chrome.webNavigation.onCreatedNavigationTarget`'s `sourceTabId`, not `chrome.tabs.onCreated`'s `openerTabId`. **Amended by #1142:** the spike saw `openerTabId` name the opener for a `target=_blank` link and for `window.open`, but only with the opener in front. When the page that opens the tab is in a background tab, Chrome sets `openerTabId` to the tab that is active (seen on real headful Chromium in `tests/e2e/remote-control.e2e.mjs`: session A's background tab opened a tab, and `openerTabId` named session B's tab), and it also sets it for a tab the person opens themselves. `sourceTabId` named the right tab in both shapes. Chrome closes a `target=_blank` tab as soon as it becomes a download, so the extension keeps a closed tab's session for 60 s (`CLOSED_TAB_GRACE_MS`), or until #1144 calls `forget`; [spike] [decided]
  - when responses for the same URL are pending on tabs of two different sessions, neither download is attributed. Timing only breaks a tie inside one session. [decided]
- Rule 3's known hole: a `data:` URL download from a page that sends no referrer, and any script-made download on an origin two sessions both have open, are unattributed. [spike] [decided]
- An unattributed download is never reported to a session, never routed and never ingested. Unattended: cancelled and erased. Attended: left entirely alone. (#1144, unchanged.)
- `Page.downloadWillBegin` is **not** reachable without `Page.enable`: with the debugger attached and no domain enabled, no CDP event of any kind arrived during any download. With `Page.enable` on the tab it arrives, with `Page.downloadProgress`. `Browser.setDownloadBehavior` does not exist for an extension's tab target (`'Browser.setDownloadBehavior' wasn't found`). [spike]
- Downloads enable no CDP domain. [decided] `Page.enable` on the session's tabs would attribute script-made downloads exactly; it is recorded as the option #1157 weighs first if the ladder proves too weak on a shared profile, before a profile-level download lease.

- **As built (#1144).** [`apps/chrome-extension/src/downloads.ts`](../../apps/chrome-extension/src/downloads.ts); the contract is [`remote-control-api.md`, Downloads](../remote-control-api.md#downloads). What it adds to, or changes in, the lines above: [code] [decided]
  - **Rule 2 is stricter than "a tab a session owns".** Every response seen for the item's `url` or `finalUrl` in the last 15 s is looked at, on owned tabs and on tabs nobody owns. The download is attributed only when all of them are on tabs of one session. A response for the same address on a tab nobody owns (in attended mode, the person's) makes it unattributed, like one on another session's tab. One request's redirect hops share a `requestId` and are used up together.
  - **Rule 3 in attended mode** also requires that no tab nobody owns is on that page origin: the person may have the same site open, and a page-made file there may be theirs. In unattended mode such a tab is ignored (nobody else uses that Chrome).
  - **Rule 3 is for `blob:` and `data:` only.** A network download with no seen response is unattributed; its referrer is never evidence.
  - **Rule 1 is decided by the id alone.** On real Chromium `onCreated` arrives before `chrome.downloads.download` has returned the id, and the item it carries has no `byExtensionId` yet (a later `search` shows it). So the extension waits for its calls in flight and looks the id up among the ids they returned; `byExtensionId`, read back with `search`, is only used to leave another extension's download unattributed. This corrects the table above, which names `byExtensionId` as rule 1's evidence.
  - **The mode and the cap come in the bridge frame**: `browser_mode` (`unattended` when the agent launches Chrome, `attended` when it attaches) and `max_file_bytes` (`TRANSFER_FILE_MAX_BYTES`, 500 MiB). Until a frame has named the mode, an unattributed download is left alone.
  - **`download_url` and redirects.** The address is checked against the session's allowed sites before the call. A redirect off them is stopped when the item is created (`interrupted`, reason `blocked`), but the request to the redirect target has been sent by then, with that site's cookies. The `declarativeNetRequest` rule of #508 blocks `main_frame` requests only.
  - **`awaiting_save_dialog`** is reported when a routed item still has no file name 1.5 s after the path was suggested. Seen on real Chrome only as the item shape the spike recorded; the state itself is covered by the unit test, and #1148 proves it with a real dialog.
  - **A stopped download leaves nothing in Chrome's list**: `too_large`, `blocked_dangerous`, `cancelled` and a blocked redirect are cancelled and erased; the registry keeps the outcome until `download_release` or the end of the session.
  - **Session end** (`session_closed`): the extension cancels the session's downloads, removes their files and erases their entries; the host agent removes the session's directory as well (#1143).
  - **`downloads_unattributed_total`** is kept by the extension (in `chrome.storage.session`) and reported by `downloads_poll` as `unattributed_total`; the host agent may export it as a metric (#1145).
  - **Measured on real headful Chromium** (`tests/e2e/remote-control.e2e.mjs`): an attachment link pressed with a trusted click (`request_tab`), a blob made on a click (`page_origin`), `download_url` of an HTML page (`agent_started`), a 600 MiB response cancelled with no partial file, a person's own download left in place (attended), and a blob on an origin two sessions have open cancelled and counted (unattended).

- **As built (#1147): the download matrix.** Every row of the issue's table runs on real, headful Chromium in [`tests/e2e/files-download.e2e.mjs`](../../tests/e2e/files-download.e2e.mjs) (fixture site: [`tests/e2e/remote-fixture/files/`](../../tests/e2e/remote-fixture/files/)), and again against the extension's state machine in `apps/chrome-extension/tests/downloads.test.ts` ("the download matrix"). The owner-facing table with a result per row is in the console's [files.md](../../console/docs/files.md#the-download-matrix). What the matrix changed or measured: [code] [decided]
  - **`origin_domain` is the site the file was downloaded from, not the host of the last redirect.** For `request_tab` it is the host of the request's `initiator` as `webRequest` names it (the page, or the frame, that asked), taken from the first hop of the chain. A link on `portal.example` that ends on a signed address of a file store is `portal.example`'s download. With no initiator (an address opened directly), it is the host of the item's `url`, the address asked for before any redirect. `agent_started` keeps the host the bytes came from; `page_origin` the page. Before #1147 it was the host of `finalUrl`.
  - **A download nothing names is called `file`.** With no `Content-Disposition`, no `download` attribute and no last segment in the address, Chrome proposes `download` (with an extension when the content type gives one). The extension then routes it as the rule file's default name, `file` (or `file.<ext>`). An address whose last segment is itself `download` keeps Chrome's name. Chrome's word is localised: in a person's Chrome in another language it is theirs and is kept (attended mode only; a node's own Chrome runs in `C.UTF-8`).
  - **Chrome sanitises before the extension is asked.** A `Content-Disposition` name of `../../../etc/cron.d/..\..\passwd.txt` reaches `onDeterminingFilename` as `_.._.._etc_cron.d_.._.._passwd.txt`, and U+202E in a name arrives as `_`. The extension's own rules still run on what it is given, and the host agent still refuses a path that is not `Hexactra/<session>/<download id>/<one component>`.
  - **Measured:** `NETWORK_FAILED` for a reset connection, `SERVER_BAD_CONTENT` for 404 and `SERVER_FAILED` for 500 (also for `<a download>`, which never navigates to the error page); a download goes on after its page navigates away and after its tab is closed; a download started 20 s after the click is attributed (blob: `page_origin`, network: `request_tab`); 500 MiB went from the click to the transfer store in seconds on loopback with the node agent's and the control plane's memory flat (under 150 MiB of growth is asserted); 500 MiB + 1 declared is stopped at the first response, and an undeclared size when the bytes pass the cap, with no partial file left.
  - **Two sessions, the very same address, the same moment** (rule 2's stated hole): when both responses are pending together, both downloads are unattributed and cancelled; asked for again one at a time, each session gets its own. The e2e accepts either timing and fails on a file given to the wrong session or lost silently. For #1157.
  - **A `click` on a tab that is not in front** takes about 5 s before it lands (seen in the matrix's set-up, both for a tab that was never in front and for one that lost the front). The matrix calls `activate_tab` first. Filed apart; not a download defect.

- **As built (#1157): automations at the same time.** Proven on real, headful Chromium in [`tests/e2e/files-concurrency.e2e.mjs`](../../tests/e2e/files-concurrency.e2e.mjs): every file a session receives is checked by sha256 against what the site served to that session (each session's page carries its own name, and the site serves bytes that depend on the request's Referer, so even the very same address gives each session other bytes). [code] [decided]
  - **Rule 3 gave files to the wrong session on real Chrome**, in two shapes, when it compared only tabs' top-level pages: (a) a `blob:` file made inside a frame of another site went to the session that had that site open as its page (session B's page embeds a tool from `localhost`; session A has `localhost` as its page; the tool's export was A's); (b) a page left open by a session that ended made a file later (a timer), and it went to the session now on that origin. **Fixed:** rule 3 now looks at every tab, owned or not, and counts a tab as showing the origin when its page, **any of its frames** (`webNavigation.getAllFrames`), or either of them **in the last 15 s** (`webNavigation.onCommitted`, in memory) was on it, and a tab whose frames cannot be read counts as showing it. A tab that has closed is not counted: counting a session's tab closed in the last 15 s made the remote-control e2e's ordinary "close the other tabs, then export" unattributed; what that leaves (a popup of another session that makes a file and closes itself at once, on an origin this session has open, with Chrome's `onCreated` arriving after the tab is gone) is **not verified here**. The file is the one session's only when every such tab is that session's; **a tab nobody owns counts as somebody else in both modes** (attended: maybe the person's; unattended: a page a session that ended left open, whose scripts still run). Both shapes are now unattributed when two parties show the origin, and attributed to the session whose tab holds the frame when it is the only one.
  - **Rule 2 was never wrong** in any run: five rounds of `report.pdf` from two sites at the same moment, and five of two addresses on one page origin, were each attributed to their own session (`request_tab`). The very same address answered to both sessions at once was made deterministic (the site holds each request until both sessions asked, then answers both): both downloads were unattributed, cancelled and counted in every round (3 of 3), none given to either session. The #1147 matrix could not produce this (its two evaluations were never truly simultaneous).
  - **A page that makes a file and leaves for another site at once** (`location.replace` right after the click): 5 of 5 unattributed, none given to the session left on the first origin; the 15 s memory of a tab's origins keeps it so when Chrome commits the new page before the download is created.
  - **No download lease, no `Page.downloadWillBegin`.** With the fix, no test gave a file to the wrong session: the ladder only ever answers "nobody" when it cannot be certain. A lease (one downloading session per profile) would serialise every session's downloads for a gain the evidence does not show, and `Page.enable` on every session tab would add a CDP domain to every tab for the same answer. Both stay recorded as the next steps if a misattribution is ever seen. [decided]
  - **An unattributed download is told to the sessions it may have been**: `downloads_poll` gained `unmatched` (per session, counted from its start; a count, never a name): the sessions the evidence pointed at (rule 2's responses, rule 3's tabs), or, with no evidence at all on an unattended node, every session with a tab (nobody else uses that Chrome); in attended mode a download with no evidence is the person's and nobody is told. The console tells the agent `A download finished but could not be matched to this job, ...` at once and it asks again with `download_url` ([console files.md, "Automations at the same time"](../../console/docs/files.md#automations-at-the-same-time)). A download another extension started tells nobody.
  - **`downloads_unattributed_total` reaches the owner**: the host agent counts it from every `downloads_poll` answer (the console's polls as well as a pull's), keeps a per-profile total in `<profile>/hexactra-files/unattributed.json` (a count and a time; the janitor never removes it), and `hexactra-agent files` prints `warn files <profile>: N downloads could not be matched to one session and were not kept (...)` for a week after the latest one, which `hexactra agent doctor` shows.
  - **One session cannot take the whole transfer store**: a session's live transfers may hold at most half the store (`TransferConfig::session_share`, 2 GiB of the 4 GiB by default, never less than one transfer of the largest size); past it `transfer_budget_exceeded` (507), while other sessions still have theirs.
  - **Also measured:** two profiles downloading 100 MB each at once, then pulling both at once: the pulls overlapped, and each session's other actions answered in under 100 ms meanwhile; on one profile, another session's actions answered in under 200 ms (bound 5 s) while a 200 MB file was pulled; a download and an upload of two sessions on one profile both arrived intact; a session that ended took its own files and left another session's running download alone; ten downloads of one name in one session were ten files in ten directories.

### 4. Many files from one click

- With a profile's default setting, a click that starts three downloads produces **one** `DownloadItem`. The other two wait behind Chrome's permission prompt and raise no `chrome.downloads` event, so the extension cannot report that Chrome is asking. [spike]
- **`needs_permission` is removed from the outcome list**: it cannot be observed. [decided]
- Unattended: the host agent writes `profile.default_content_setting_values.automatic_downloads: 1` into the profile's `Preferences` before launch. With it, all three files are created and routed. [spike] [decided]
- Attended: nothing is changed in the person's Chrome. A click that starts several files yields the first one; the files family how-to tells the agent to fetch the others one at a time or with `download_url`. Downloads started through `chrome.downloads.download` are not held by that prompt (the fourteen the harness starts all went through). This is a documented limit of attended mode (#1147 case 9, #1162). [spike] [decided]
- Not adopted: `chrome.contentSettings.automaticDownloads.set({ setting: 'allow' })` from the extension does lift the prompt for an origin [spike], but it needs the `contentSettings` permission ("Change and grant access to features such as geolocation, microphone, camera, cookies, etc., for all your websites") and changes how the person's Chrome behaves.

### 5. Dangerous files, inline files, removing a file

- Of ten types served as an attachment (`exe`, `sh`, `deb`, `desktop`, `jar`, `swf`, `crx`, `dll`, `apk`, `msi`), only **`.crx`** was flagged: `danger: 'file'`, state `in_progress`, and it stays so. The others completed as `safe`, by click and by API alike. [spike] Chrome for Testing has no Safe Browsing key, so the verdicts that come from Safe Browsing (`url`, `content`, `uncommon`, `host`, `unwanted`) are **not verified here**; #1147 case 17 uses `.crx` as its fixture type.
- `chrome.downloads.acceptDanger` called from the service worker did not accept the file: the call resolved, and the item was then interrupted with `USER_CANCELED` and erased. Chrome documents that it needs a visible context and shows the person a dialog. [spike] [docs] The extension never calls it. Any item whose `danger` is neither `safe` nor `accepted` is cancelled, erased and reported `blocked_dangerous`. [decided]
- `chrome.downloads.download({ url })` saves a PDF, a PNG and a text file that Chrome would show inline. The request carried the profile's cookies for that site, including `SameSite=Strict` and `HttpOnly` ones, and no referrer. [spike] Because it sends the owner's cookies to any address, `download_url` is bound by the session's allowed sites (#1144).
- `chrome.downloads.removeFile(id)` deletes the file; `chrome.downloads.erase({ id })` removes the history entry. [spike]
- `chrome.downloads.setUiOptions({ enabled: false })` is accepted with the `downloads.ui` permission. [spike] (That the bubble is hidden was not looked at.) It applies to the whole browser, so it is called in unattended mode only. [decided]
- A download with a non-ASCII name (`año 報告 📄.csv`) keeps its name on disk when Chrome runs in a UTF-8 locale. In the C locale Chrome saves it as `download`: the name is lost. [spike]

### 6. Preferences written before launch (unattended only)

The host agent merges these keys into `<profile dir>/Default/Preferences` while that profile's Chrome is not running, keeping every other key, with a temporary file and a rename (#1143): [decided]

| Key | Value | Established |
|---|---|---|
| `download.default_directory` | `<profile dir>/hexactra-files/downloads` | [spike] kept by Chrome, on a new profile and merged into an existing one (47 other top-level keys kept); Chrome adds `download.directory_upgrade: true`; a download the extension does not route lands in it |
| `download.prompt_for_download` | `false` | [spike] kept |
| `profile.default_content_setting_values.automatic_downloads` | `1` | [spike] kept; three files from one click all arrive |
| `extensions.settings.<extension id>.newAllowFileAccess` | `true` | [spike] gives the force-installed extension file access, written before the extension's first install and written after it. **Not verified on branded Google Chrome**: #1162 checks it on a real node |

- No conflict with the sign-in check (`crates/hexactra-agent/src/signin.rs:107-155`): it only reads `account_info` and `gaia_cookie` from the same file, and already answers `unknown` for a file it cannot parse. [code] The merge keeps both keys. [spike]
- Chrome rewrites `Preferences` while it runs and when it exits, so a write while the profile's Chrome is running is lost; the agent writes only before launch. [docs]
- **Attended mode writes no preference at all** (owner decision 7).
- The host agent launches Chrome with a UTF-8 locale (`LC_ALL=C.UTF-8` when the environment has none). [decided] Reason: fact 3 above, and a downloaded file's non-ASCII name is lost in the C locale (section 5).

### 7. Uploads: file access first, then four mechanisms

**File access.** `DOM.setFileInputFiles` and `Input.dispatchDragEvent` with files work only when the extension has "Allow access to file URLs": [spike]

| Extension | `isAllowedFileSchemeAccess()` | `DOM.setFileInputFiles` | file drag |
|---|---|---|---|
| Unpacked (`--load-extension`, tests and CI) | true | works | works |
| Unpacked, switch off | false | `Not allowed` | `Not allowed` |
| Force-installed by policy (a real node) | false | `Not allowed` | `Not allowed` |
| Force-installed, policy `file_url_navigation_allowed: true` | false | `Not allowed` | `Not allowed` |
| Force-installed, `newAllowFileAccess: true` in `Preferences` | true | works | works |

- No `ExtensionSettings` key grants it (`console/apps/cli/src/agent/googleChrome.ts:31-43` is unchanged). [spike] [docs]
- Unattended: the host agent writes the preference (section 6). [decided]
- Attended: nothing is written. The extension's details page offers the switch for a force-installed extension [spike]; `hexactra agent doctor` and the owner guide tell the person to turn it on (#1162). Until then the agent uses mechanism 4. [decided]
- The extension reads `chrome.extension.isAllowedFileSchemeAccess()` for each upload and never assumes it. [decided]

**Mechanism order** (the result always names the one used): [decided]

| # | `mechanism` | When | How | Established |
|---|---|---|---|---|
| 1 | `input` | File access on; the target is, or controls, an `<input type=file>` | `Runtime.evaluate` returns the element's object id; `DOM.setFileInputFiles { objectId, files }`. No CDP domain, no `DOM.getDocument` | [spike] visible input, hidden input, `multiple` with three files in order, 64 MiB set in 0.2 s; the page's `change` event is trusted |
| 2 | `chooser` | File access on; no input can be resolved (a script makes an input that is never in the document) | `Page.enable`, `Page.setInterceptFileChooserDialog { enabled: true }`, a trusted click, wait for `Page.fileChooserOpened { backendNodeId, mode }`, `DOM.setFileInputFiles { backendNodeId, files }`, then interception off and `Page.disable` | [spike] works; no native dialog opens. Without `Page.enable` the interception does nothing and the native dialog opens |
| 3 | `drop` | File access on; the click opened no chooser (a drop zone with no input) | `Input.dispatchDragEvent` `dragEnter`, `dragOver`, `drop` at the target with `data: { items: [], files, dragOperationsMask: 1 }`. No CDP domain | [spike] two files arrived, in order, with their names; the page's `drop` event is trusted |
| 4 | `native_chooser` | File access off, or the page called `showOpenFilePicker` | A trusted click opens the native dialog; the host agent types the staged path into it | [spike] with XTEST; see section 8 |

- **Mechanism 2 is the one place a CDP domain is enabled.** The rule in `apps/chrome-extension/src/cdp.ts:8-10` ("no CDP domain is ever enabled") stays for everything else. `Page.enable` is held on one tab for one `upload_file` action and disabled in a `finally`. [decided] Why: the alternative for a script-made input is the native dialog, which needs the desktop, the node's one keyboard, and in attended mode the person's. What is known about detection: the stealth rule exists because of `Runtime.enable`; the classic probe for it (a getter read when DevTools serialises a console argument) did not fire on Chrome 158 with nothing enabled, with `Page.enable`, or with `Runtime.enable` [spike], so it proves nothing either way. #1149 updates the comment in `cdp.ts`. If the owner rejects this exception, mechanism 2 is dropped and those sites use mechanism 4.
- With interception on, a page that calls `showOpenFilePicker` or `showSaveFilePicker` gets `AbortError: ... Intercepted by Page.setInterceptFileChooserDialog()` and the event arrives with no `backendNodeId`. [spike] The extension then turns interception off and goes to mechanism 4. That error text is readable by the page once; it is the cost of trying mechanism 2 first.
- Chrome sets only the first file when two are given to a single-file input, and reports no error. [spike] The extension checks `multiple` first and answers `FIELD_SINGLE`.
- After mechanisms 1 to 3 the extension reads the field's `files` back (count and names). A mismatch is `FILES_NOT_SET`. [decided] Reason: fact 3 above (in the C locale a non-ASCII name is dropped with no error; in `C.UTF-8` accents, CJK and an emoji all arrive [spike]).
- With file access off and no dialog after the click, the answer is `FILE_ACCESS_OFF`, so the owner learns what to switch on. [decided]
- **Not built: an in-page `DataTransfer`.** It works mechanically: a script in the extension's isolated world fetched 1 MB, 100 MB and 500 MB (2.4 s on loopback), built a `File`, assigned `input.files` and dispatched `drop`; the page received every byte. [spike] It is rejected because the events are untrusted (`isTrusted: false`, which a page can read), and the bytes must either pass through the extension (forbidden by the epic) or be fetched by the page from a server on the node (cross-origin, and on a public site subject to Chrome's local network access permission: not verified here). The trusted drag of mechanism 3 covers the same pages with real files. [decided]

**As built (#1149).** What the implementation found on real headful Chrome for Testing 158 (`tests/e2e/files-upload.e2e.mjs`) and decided, including two corrections to the lines above: [spike] [decided]

- **A staged file is not deleted when the extension reports the result.** Chrome does not copy a picked file: the page reads it from the staged path when its site sends it (at once for a page that uploads on `change`, at submit for a form). With the directory deleted as the action returned, the second of two files was already gone when the page read it. So: a failed upload (nothing was set) deletes its staging directory at once; files the page took stay until the session ends (#1143's session-end sweep), and the janitor removes anything older than its keep time. This replaces "when the extension reports the result, delete the upload's staging directory" in #1149.
- **Target resolution** runs in the page's main world (`Runtime.evaluate`), so a closed shadow root and a cross-origin frame do not resolve to an input; such a target goes to mechanism 2 (the click and the chooser the page opens).
- **Read-back** (`FILES_NOT_SET`) uses the names the page heard: a capture listener records the field's files at its `input` and `change` events, because many sites empty the field in their own `change` handler. Mechanism 2 reads the input Chrome names through `DOM.resolveNode`; mechanism 3 counts the files the page's `drop` event carried.
- **Mechanism 3 never drops on a page that does not accept the drag.** The extension dispatches `dragEnter` and `dragOver`, and only when the page's `dragover` was default-prevented does it dispatch `drop`; otherwise `dragCancel` and `NO_FILE_FIELD`. Chrome opens a dropped file in the tab when the page does not take it.
- **Mechanism 4 takes one file per upload** (the dialog's location field takes one path). More than one answers `FILE_ACCESS_OFF` (file access off) or `FIELD_SINGLE` (a picker page) before any click.
- **Chrome's own file picker refuses the staging directories.** `showOpenFilePicker` answers "can't open files in this folder because it contains system files" for a file inside the browser's profile directory **and** inside its cache directory (`XDG_CACHE_HOME`), and the page gets nothing. An unattended node stages inside the profile and an attended one in the cache (section 10), so on both a picker page cannot be given a file today. The agent reads the Chrome process's `--user-data-dir` and cache directory, and answers `CHOOSER_NOT_FOUND` with a sentence that says so, after closing the dialog; it never types a path that cannot work. A file field's own dialog (`<input type=file>`, file access off) has no such rule. With a Chrome whose cache is elsewhere the picker was answered and the page read the exact bytes. **Fixed by #1174:** staging moved outside the profile, the cache and the two other places the picker refuses (section 10, "Amended by #1174"); a picker page on an unattended node now receives the staged file through `native_chooser`, and the refusal remains as a guard.
- **`xdotool` is verified** for the native dialog under a bare virtual display (no window manager): the agent finds the dialog by `_NET_WM_WINDOW_TYPE_DIALOG`, `_NET_WM_PID` (the browser process, found as the parent of the native messaging host from the bridge socket's peer credentials) and `WM_TRANSIENT_FOR`, read from the X server directly (`x11rb`; no `xprop` on the node), focuses it (`windowactivate` with a window manager, `windowfocus` without), and sends Ctrl+L, the path and Return only while that dialog holds the focus. A name with a space arrived. Still not verified: XFCE's window manager on a real node, a non-ASCII path typed by `xdotool`, portal and KDE dialogs (#1162).
- **Version skew for a new host-run action**: an agent names what it runs on its poll (`caps=upload_file`); the control plane fails the operation `unsupported` at once for an agent that did not, because an older agent cannot deserialize the action. [decided]
- The profile's `busy` lock is not held while the files are fetched, and the action's `timeout_ms` may be up to 30 minutes.

**As built (#1151): the upload matrix.** Every row of the issue's table runs on real, headful Chromium in [`tests/e2e/files-upload-matrix.e2e.mjs`](../../tests/e2e/files-upload-matrix.e2e.mjs) (fixture page and the upload site's server: [`tests/e2e/remote-fixture/files/`](../../tests/e2e/remote-fixture/files/)); the console's `upload_file` tool runs against the same stack from it. The owner-facing table with a result per row is in the console's [files.md](../../console/docs/files.md#the-upload-matrix). What the matrix changed or measured: [code] [decided]

- **Mechanism 2 reaches frames of other sites.** A file field in a frame of another site (an out-of-process frame) asks for its chooser on the frame's own target: the tab's `Page.setInterceptFileChooserDialog` did not see it, and the upload ended `NO_FILE_FIELD`. For the length of a mechanism-2 action the extension now switches on `Target.setAutoAttach` (flat sessions, no wait for the debugger) on the tab, enables `Page` and the interception in each frame it reports, answers the chooser on the session it came from (`DOM.resolveNode`, `DOM.setFileInputFiles` and the read-back on that session), and in the `finally` switches all of it off and detaches the frames. One level of frames is followed. This widens the one CDP-domain exception of section 7 to the tab's out-of-process frames, for the same one action.
- **Measured:** a 500 MiB upload passes the fabric and the node agent with their peak memory a few MiB higher (the site's server reads it as a stream); "Allow access to file URLs" switched off in a person's Chrome makes a file field `native_chooser` (one file) and a drop zone without an input `FILE_ACCESS_OFF`; two sessions on one profile, each in its own tab, upload at the same moment and each site gets its own file.
- **A session acts in its own tab.** An action that names no `tab_id` runs on the browser's active tab, whichever session opened it (section 3: ownership attributes, it never chooses a tab). Two sessions of one profile that act at once each name their tab.
- **The CI flake of #1189** (`ENOENT … staging/<session>/<upload>` in `files-upload.e2e.mjs`) was the test's own directory walk: it listed a session's staging directory while the node removed it at the session's end, as designed. The e2e walks (`find` in `tests/e2e/lib/files-harness.mjs`) read a directory that goes away as empty; `tests/e2e/lib/files-harness.test.mjs` races the removal deterministically. The harness also gives each node its own configuration directory (its host id) and socket directory: two agents sharing them registered as one host.

### 8. The native file dialog (mechanism 4, and #1148)

- `showOpenFilePicker` and `showSaveFilePicker` can only be answered through the native dialog. [spike]
- What the dialog is on X11: a separate top-level window with `_NET_WM_WINDOW_TYPE_DIALOG`, `_NET_WM_PID` set to the Chrome browser process, and `WM_TRANSIENT_FOR` set to the browser window. Its titles seen: "Open File", "Save File", "Select a file this site can read", "Warning: this site can see edits you make". Titles depend on the language and the API, so nothing matches on a title. [spike]
- Typing a path with synthetic X input worked for: an `<input type=file>` opened by a trusted click (a name with a space), `showOpenFilePicker` (the page read the exact bytes), `showSaveFilePicker` (the file was written at the typed path). Open dialog: Ctrl+L, the path, Enter. Save dialog: Ctrl+A in the name field, the full path, Enter. [spike]
- **Not verified here**, each for #1148 and #1149 on a real node:
  - `xdotool` itself (the spike used XTEST through `python-xlib`);
  - focus under the unattended desktop's window manager (XFCE, `sessionUnit` in `unattended.ts` [code]; the spike had none and set the input focus on the dialog itself);
  - typing a non-ASCII path;
  - a person's desktop, where Chrome may show a portal or KDE dialog with other keys.
- **Conditions for a session with allowed sites.** The model's desktop tools stay refused (`DESKTOP_REFUSED`, `crates/hexactra-agent/src/pool.rs:68-72` [code]). The host agent's own dialog step is allowed, because it can act only on that session's Chrome: [decided]
  1. the window is a dialog (`_NET_WM_WINDOW_TYPE_DIALOG`), its `_NET_WM_PID` is the process of the profile's Chrome, and its `WM_TRANSIENT_FOR` is a window of that process; otherwise `CHOOSER_NOT_FOUND` (uploads) or `NO_SAVE_DIALOG` (#1148) and nothing is typed;
  2. the path is built by the agent from ids inside the session's staging or download directory; the model supplies none;
  3. keys go to that window through `xdotool` with an argument vector, under the node's desktop mutex;
  4. if a dialog is still open when the action ends, it is closed with Escape.
- A dialog whose keys the agent does not know answers `CHOOSER_NOT_FOUND`; the agent then asks the owner.
- **As built (#1148): the Save dialog.** [`crates/hexactra-desktop-input/src/file_dialog.rs`](../../crates/hexactra-desktop-input/src/file_dialog.rs), [`crates/hexactra-agent/src/save_dialog.rs`](../../crates/hexactra-agent/src/save_dialog.rs); the contract is [`remote-control-api.md`, The native Save dialog](../remote-control-api.md#the-native-save-dialog). Measured on headful Chrome for Testing with `xdotool` on a bare virtual display (`tests/e2e/files-save.e2e.mjs`, `tests/e2e/spikes/files/save-picker-dirs.mjs`). What it adds to, or changes in, the lines above: [spike] [code] [decided]
  - **`xdotool` itself answers both dialogs**: Ctrl+A, the path as one argument after `--`, Return for a page's dialog; Return alone for a download's. A path with a space was typed correctly every time.
  - **A name that is not plain ASCII is not typed.** `xdotool` types a character the keyboard has no key for through a key it remaps on the fly; a name with accents and CJK characters was typed correctly in most runs, and in one a CJK character was dropped (`履歴書` arrived as `履書`). So the agent types `file` with the name's ASCII extension (`typed_name`) and remembers the name the dialog proposed: `save_dialog_accept` and `save_pull` report the file under its own name, and only its name on the node's disk differs. The directory part of the path is still typed as it is: a node whose staging directory has a non-ASCII path can lose a character, and then the dialog does not close and the action answers `NO_SAVE_DIALOG` (#1162).
  - **Which of the two dialogs is on screen is decided from the extension's word, not from the window.** The agent asks the extension (`save_dialog_state`, an action only the agent sends) for the session's downloads that have every byte and no file name yet, and for how many downloads in that shape are not the session's. One of the session's: Enter. One that is not the session's (the person's own, another session's): `NO_SAVE_DIALOG`, and the dialog is left alone, because the agent cannot tell whose it is. Neither: the dialog is a page's.
  - **Exactly one dialog.** With two dialogs of the same Chrome on screen the agent answers neither (`NO_SAVE_DIALOG`). The upload step takes the newest, because its own click just opened it; here no click of the agent's precedes the step.
  - **The name the dialog proposes is read from the X PRIMARY selection** after Ctrl+A in the name field, and only when its owner is a window of the toolkit that drew this dialog (the same X client and the same process: on real Chrome the owner is GTK's own hidden window, a child of the root, not a child of the dialog). The clipboard is not used, and a selection a page or another program owns is never read. No readable name: the file is called `file`.
  - **Chrome defuses a hostile suggested name before the dialog shows it**: `../../x` arrives as `_.._x`, `/etc/passwd` as `_etc_passwd`. The agent sanitises what it read all the same (the last path component, no control characters, no leading `.` or `~`, at most 200 bytes so that Chrome's `.crswap` suffix still fits), and checks that the path is one component below the directory it made.
  - **A download's dialog that does not close is left open**, not closed with Escape (condition 4 above): Escape would cancel the download. A page's dialog that does not close is closed with Escape and its directory removed.
  - **Two actions, not one.** `save_dialog_accept` answers the dialog and returns at once; the page then writes the file in its own time, so a second action, `save_pull`, moves it off the node. It answers `SAVE_NOT_WRITTEN` while there is no file, an empty file (the picker creates the file empty) or Chrome's `<name>.crswap` beside it (Chrome writes there and renames when the page closes its writer). It reuses the stream, the resume and the result of `download_pull`.
  - **The file pulled is whatever single regular file the directory holds**, opened without following a link: the agent does not rely on the dialog having taken every key. It is reported under the name the dialog proposed (sanitised), kept in the agent's memory beside the save id. Two entries, or a link, is `PATH_REFUSED`.
  - **Codes:** `NO_SAVE_DIALOG` as decided, and three more: `SAVE_NOT_WRITTEN`, `SAVE_NOT_FOUND` (`save_pull`) and `NODE_DISK_FULL` (`saveErrorCodes` in `packages/contracts/download-codes.json`).
  - **Version skew** is two capabilities: `print_pdf`, and `save_dialog` for `save_dialog_accept` and `save_pull`.
  - **Not answered, and not detectable:** a Save dialog a person opened themselves from a page of their own (attended mode) at the very moment a run calls the action, with no download of theirs waiting. The agent would type its own path into it and the person's file would be taken for the run's. The model calls the action only after it started a save, so the window is a single call wide; #1158 records it as a residual risk.
  - **Not verified here:** XFCE's window manager (the dialog is given the focus with `windowactivate` when a window manager that supports it runs, `windowfocus` otherwise, as for the Open dialog), a portal or KDE dialog, branded Google Chrome: #1162.
- **As built (#1202): a busy dialog drops an Enter.** The attended `showOpenFilePicker` step of `tests/e2e/files-upload.e2e.mjs` failed now and then in CI with `CHOOSER_NOT_FOUND: … not one this agent knows how to answer`: the dialog had not closed 6 s after Enter. Reproduced here by starving the Chromium browser process (stopped for 0 to 200 ms, then run for 50 to 150 ms, in a loop) while a fresh attended node answered the picker: 5 of 100 runs failed, in about 10 s, as in CI. In every failure the X server listed exactly one dialog, the agent's own; the focus was in it; its location field held the whole staged path (read back through the dialog's own PRIMARY selection); and a second Enter closed it in about a second. So the agent found its own dialog and typed the right path, and GTK dropped the Enter that reached it while it was still busy with the keys before it. The window check was not the cause. [spike] [code]
  - **Enter is pressed again** (`press_enter_until_closed` in `file_dialog.rs`): an Enter that has not closed the dialog after 2 s (`ENTER_AGAIN_AFTER`) is pressed again, only while the dialog is still open and still holds the focus, at most 3 times (`ENTER_TRIES`); the last one waits the usual 6 s. The focus check before each press keeps the key out of every other window (an error dialog of the chooser, the page). It is used for the Open dialog, the page's Save dialog and a download's Save dialog. A second Enter for a dialog that was already answering is harmless: the dialog answers once and is destroyed. After the change: 0 of 40 and then 0 of 30 runs failed under the same starvation (the 30 also with four CPU-bound processes running), with the second Enter needed in 4 and 1 of them.
  - **A Save dialog's name is read only from this Ctrl+A.** The agent leaves the X PRIMARY selection with no owner just before Ctrl+A, and afterwards looks again for up to 1.5 s until the dialog owns it: a busy dialog takes the selection late, and a selection the same toolkit made for an earlier dialog is never read as this dialog's name.
  - **The window check is unchanged**, now a pure function with a test (`is_file_dialog_of` over `WindowFacts`): the dialog type, the PID, transient-for a window of the same PID, and viewable are each required; no title is read.

### 9. Byte transport: a disk-spooled transfer store in the control plane, 8 MiB parts

**Option (a) is confirmed**: the design in #1141. [decided]

| | (a) transfer store in the control plane | (b) the node uploads to a console route with a signed ticket |
|---|---|---|
| Node credential | The host credential it already has, on host routes | A new kind of credential, checked by the console API |
| Published surface | Two more host routes in the existing allowlist (`console/infra/nginx/app.d/locations/fabric-agents.conf` publishes only the host protocol [code]) | A new public console route with a 500 MB body, in both directions |
| Authorization | The fabric already knows which session is on which host | The console would have to learn it, or trust the ticket alone |
| Cost | Bytes are written twice (spool, then storage) and cross two hops; the second is on the private network | One hop |

(b) adds a trust edge between a node and the console API that does not exist today; (a) reuses one that does. The existing in-memory artifact store (15 minutes, 256 MiB, `crates/hexactra-control/src/runtime/artifacts.rs:16-18` [code]) is left as it is.

- **Part size: 8 MiB** (8,388,608 bytes); parts are numbered from 0; every part but the last is exactly that size, so a part's offset is `n × 8 MiB` and a repeated part lands on the same bytes. [decided]
- Limits as in #1141: `transfer_max_bytes` = 500 MiB + one part, `transfer_ttl` 60 minutes.
- nginx, for the two host transfer routes: `client_max_body_size 9m`, `proxy_request_buffering off`, `proxy_buffering off`, `proxy_http_version 1.1`. Without `proxy_request_buffering off` nginx writes each part to a temporary file before passing it on. [docs]
- **As built (#1141).** [`remote-control-api.md`, Transfers](../remote-control-api.md#transfers) is the contract; what it adds to the lines above: [code]
  - The node opens its own `up` transfer: `POST /v1/hosts/{host_id}/sessions/{session_id}/transfers` (#1145 needs it; the issue's route list had no host create). With the state (`GET`) and abort (`DELETE`) of `/v1/hosts/{host_id}/transfers/{id}`, the allowlist publishes five host paths, not two, all in one nginx location with the settings above.
  - A client names the owner it acts for (`owner_id` in the create body, then as a query parameter); it must be the session's owner. A transfer of another owner or another host answers `404`.
  - `transfer_total_bytes` (4 GiB) counts declared sizes of live transfers; a consumer deletes a transfer as soon as it has stored the bytes.
  - Measured on the Rust control plane (`crates/hexactra-control/tests/transfers_large.rs`, real HTTP on loopback): 500 MiB up and 500 MiB down with equal sha256, resident memory growth 12 MiB. Through a real nginx 1.24 with the committed location (upstream pointed at loopback): equal sha256 both ways and on a resumed `Range` read, nginx at 7.6 MB resident, no temporary file, a 10 MB part refused with `413`. Not verified: a real uplink.
- Why 8 MiB: under the 30 MB the host routes already accept [code]; a lost part costs about 7 seconds on a 10 Mbit/s home uplink [docs: arithmetic]; 63 requests for 500 MiB; a multiple of the 256 KiB a Google resumable upload needs (the console record gives the connection sizes).
- Measured with [`transport.mjs`](../../tests/e2e/spikes/files/transport.mjs): 500 MiB, four processes on loopback (node, a streaming proxy, a spooling fabric, a console reader), sha256 equal at both ends: [spike]

  | Part | Parts | Node to spool | Spool to storage | Peak resident memory per process |
  |---|---|---|---|---|
  | 1 MiB | 500 | 1.6 s | 0.9 s | 82 to 90 MB |
  | 8 MiB | 63 | 1.2 s | 1.0 s | 87 to 89 MB |
  | 32 MiB | 16 | 1.2 s | 1.0 s | 86 to 89 MB |

  These are the figures in `tests/e2e/spikes/files/results/transport-500mib.json`; a second run differed by about 0.1 s.

  Memory is flat and independent of the part size (a bare Node process rests near 50 MB). **Not verified here:** the nginx hop itself (the proxy is a Node stand-in), the Rust control plane, and a real uplink. #1141's own 500 MiB test and #1162 cover them.

- **As built (#1145).** `download_pull` ([`crates/hexactra-agent/src/download_pull.rs`](../../crates/hexactra-agent/src/download_pull.rs); the contract is [`remote-control-api.md`, Pulling a download off the node](../remote-control-api.md#pulling-a-download-off-the-node)). What it adds to, or changes in, the issue's lines: [code] [decided]
  - The agent runs it behind the capability `download_pull` (`caps=` on the host poll, as `upload_file` does): an older agent is never handed it and the operation fails `unsupported` at once.
  - The path must be exactly `<download root>/<session>/<directory>/<name>`: three components, the first the session. A shallower or deeper path is `PATH_REFUSED` too. After `complete` the agent deletes the file and that directory, then sends `download_release`.
  - **Resume.** After `TRANSFER_FAILED` the agent remembers the open transfer (in memory, per session and download). The next pull reads the store's `received_parts` and sends only the others; every byte is still read and hashed, so a file that changed between the attempts fails the store's sha256 check, and the pull after that starts over. A transfer the store aborted or expired is started over at once. A `complete` whose answer was lost is found complete on the next pull and nothing is sent twice.
  - **`NODE_DISK_FULL`** is what a download that Chrome interrupted with reason `disk` answers: the node's disk refused the file, so there is nothing to pull. A pull itself needs no disk.
  - **`FILE_CHANGED`** also covers a file whose size is not the one the extension reported; the half-sent transfer is aborted.
  - **`DOWNLOAD_NOT_FOUND`** also covers a download whose file is gone from the node (the janitor, or a person in attended mode).
  - **Session end.** The agent aborts the `up` transfers its pulls left open (`DELETE /v1/hosts/{host_id}/transfers/{id}`); a pull still running finds its transfer gone and stops with `TRANSFER_FAILED`. The store does not do this itself (#1141).
  - **Locking.** In launch mode the profile's `busy` lock is taken for the two extension frames only (`downloads_poll`, `download_release`); in attach mode the pull runs as a task of its own beside the agent's action loop. One pull of a download at a time: a second waits for the first.
  - The result's `name` is the file's name on disk (one path component), not the extension's word; `mime_hint` is kept only when it is a plain `type/subtype`, `origin_domain` only when it is a host.
  - The agent exports `node_download_bytes_total`, `node_download_pull_failures_total{code}` and `downloads_unattributed_total` (the extension's counter, added up per profile as a pull reads it).
  - Measured (`crates/hexactra-agent/tests/download_pull_large.rs`): a 500 MiB file pulled with the process's peak resident memory growing by about 10 MiB. On real headful Chrome (`tests/e2e/remote-control.e2e.mjs`): a 20 MiB download leaves the node in three parts with the fixture's sha256, in both modes the file, its directory and Chrome's history entry are gone afterwards, and the person's own download is untouched.

### 10. Node directory layout

| Mode | Chrome's download directory | A routed download | Upload staging |
|---|---|---|---|
| Unattended | `<profile dir>/hexactra-files/downloads` (the preference, section 6) | `<profile dir>/hexactra-files/downloads/Hexactra/<session>/<download id>/<name>` | `<profiles dir>/../hexactra-staging/<profile>/<session>/<upload id>/<name>` (amended by #1174, below) |
| Attended | The person's own (read from `Preferences`, never written) | `<the person's Downloads>/Hexactra/<session>/<download id>/<name>` | `${XDG_STATE_HOME:-~/.local/state}/hexactra/staging/<session>/<upload id>/<name>` (amended by #1174, below) |

- A file saved through a native Save dialog (#1148): ~~`<download directory>/Hexactra/<session>/native-<id>/<name>`~~ **`<upload staging>/<session>/native-<id>/<name>`, in both modes** (amended by #1148, below).
- **Amended by #1148: a natively saved file lands in the staging directory.** [spike] [decided] Chrome's Save picker (`showSaveFilePicker`) refuses the same directories as its Open picker (#1174's table): typed with `xdotool` into the real dialog (`tests/e2e/spikes/files/save-picker-dirs.mjs`, Chrome for Testing), a path under the browser's profile directory, `$HOME/.cache`, `$HOME/.config` or `$HOME/.local/share` leaves the page's promise pending and writes nothing, while `$HOME/.local/state`, a folder in Downloads and a directory beside the profiles are written. An unattended profile's download root is inside the profile, so the path #1143 built there could never be saved to.
  - `FileRoots::native_save_dir(session, id)` is now `<staging root>/<session>/native-<id>`: beside the profiles on an unattended node (`/var/lib/hexactra/hexactra-staging/<profile>/<session>/native-<id>/<name>`), in the state directory on an attended one. One place in both modes, although a person's Downloads folder would have taken the file: one confined root, one rule.
  - Nothing else moves. The session's end already removes its staging directory, the janitor already cleans it by age, the disk floor is already checked on its file system, and the installer already creates it.
  - The guard of #1174 (`picker_refuses`) is applied to the save path too: on a node whose staging directory is one the picker refuses, the dialog is closed and the action answers `NO_SAVE_DIALOG` with a sentence that says why.
- **Attended staging moved from `$XDG_RUNTIME_DIR` (#1143) to the cache directory, then to the state directory (#1174).** [decided] The runtime directory is usually a memory-backed file system with a small quota [docs]; ten staged files of 500 MB do not belong in memory. The cache directory is one Chrome's own file picker refuses (below).
- **Amended by #1174: staging is outside everything Chrome's own file picker refuses.** [spike] [decided] As first built (#1143) an unattended node staged in `<profile dir>/hexactra-files/staging` and an attended one in `${XDG_CACHE_HOME:-~/.cache}/hexactra/staging`; #1149 found that `showOpenFilePicker` refuses both. What Chrome for Testing 158 refuses, measured on headful Chrome with the picker's native dialog typed by `xdotool` (`tests/e2e/spikes/files/picker-dirs.mjs`; "refused" is the bubble "can't open files in this folder because it contains system files", and the page's promise stays pending):

  | A file under | Picker |
  |---|---|
  | the browser's profile directory (`--user-data-dir`) | refused |
  | `$HOME/.cache`, also when `XDG_CACHE_HOME` names another directory | refused |
  | the directory `XDG_CACHE_HOME` names | refused |
  | `$HOME/.config` | refused |
  | `$HOME/.local/share`, also when `XDG_DATA_HOME` names another directory | refused |
  | a directory `XDG_CONFIG_HOME` or `XDG_DATA_HOME` names outside `$HOME/.config` and `$HOME/.local/share` | taken |
  | `$HOME/.local/state`, a directory `XDG_STATE_HOME` names, `$HOME/.local/<other>`, `$HOME/<any other folder>` | taken |
  | a folder inside the Downloads folder | taken |
  | a directory beside the profiles directory (`<profiles dir>/../hexactra-staging/<profile>`) | taken |

  So:
  - **Unattended: beside the profiles directory, one directory per profile**: `<profiles dir>/../hexactra-staging/<profile>` (`/var/lib/hexactra/hexactra-staging/default` on an installed node). On the same disk as the profiles, and found without reading the environment.
  - **When that place is itself refused** (the profiles directory is under `~/.local/share`, the cache or `~/.config`: the default of an agent started without `--profiles-dir` is `~/.local/share/hexactra/profiles`), **or the profile directory has no such neighbour: the state directory**, `${XDG_STATE_HOME:-~/.local/state}/hexactra/profile-staging/<profile>`. The agent decides this from its own `HOME` and `XDG_CACHE_HOME`, which are the ones the Chrome it launches gets.
  - **Attended: the state directory**, `${XDG_STATE_HOME:-~/.local/state}/hexactra/staging`. Not the person's Downloads (their own folder, and a staged copy is not a download), not the data directory (`~/.local/share` is refused), not the runtime directory (memory).
  - Everything else is as #1143 built it: directories 0700, files 0600, the same confinement (`create_staged`, `remove_upload`), the session-end sweep, the janitor and the disk floor (checked on the staging directory's own file system, which in the state-directory case may differ from the downloads').
  - **The old roots** are never written or created again. The janitor still cleans them by the same age rule, a session's end still removes its directory there, and the janitor removes the old directory itself once it is empty (and, attended, the `hexactra` directory the agent made in the cache). This is not limited to one keep period: after one, the directory is empty and gone, and an extra `stat` per pass costs nothing.
  - **A deleted profile's staging directory** no longer goes with the profile: the janitor cleans a staging directory with no profile by the same age rule and removes it when empty.
  - **The guard stays** (`picker_refuses` in `crates/hexactra-desktop-input/src/file_dialog.rs`, used by `crates/hexactra-agent/src/upload.rs`): before typing, the agent reads the browser process's `--user-data-dir`, `HOME` and `XDG_CACHE_HOME`; a staged path the picker would refuse answers `CHOOSER_NOT_FOUND` after closing the dialog. It now knows all five refused places, and it no longer refuses every unattended node. It still matters for a node set up some other way: `XDG_STATE_HOME` inside the cache, a Chrome started with another home.
  - The launcher no longer creates a staging directory inside a profile; the node's files create staging at agent start and before a file is staged. The installer (`profileFilesDirs`) creates `/var/lib/hexactra/hexactra-staging/default`, and an uninstall that keeps the profiles deletes `hexactra-staging`.
  - **Not verified here:** branded Google Chrome and a Chrome installed as a snap or a flatpak (its own home and its own view of the file system): #1162. The guard reads the real process, so a difference there answers `CHOOSER_NOT_FOUND`, not a hung picker.
- Chrome creates the routed directories itself and writes files with mode 0644 [spike]; the roots are created 0700 by the agent, and staging files 0600 (#1143, #1149).
- The agent confines every path, including the one the extension reports, to these roots (#1143, unchanged).
- **As built in #1143** (`crates/hexactra-agent/src/files/`, [docs/nodes.md](../nodes.md), "Agent files on a node"): [decided]
  - the confined download root is `<Chrome's download directory>/Hexactra` in both modes; the root's own last component must be a real directory, so a `Hexactra` that is a link is refused;
  - the janitor's clock is a file's inode change time, not its modification time: whoever writes a file can set the modification time to any date, and the change time is the kernel's;
  - in unattended mode the janitor also cleans files that land directly in `hexactra-files/downloads` (a download the extension did not route);
  - attended mode finds the person's download directory in the `Preferences` of the profile Chrome used last (`Local State`, `profile.last_used`), in Google Chrome's user data directory, else Chromium's; `HEXACTRA_DOWNLOADS_DIR` names it when that guess is wrong;
  - the UTF-8 locale is set when the effective locale (`LC_ALL`, else `LC_CTYPE`, else `LANG`) is unset, `C` or `POSIX`; a locale the owner set is kept;
  - a `Preferences` file that is not a JSON object is left as it is (the agent never replaces what it cannot read), and the launch goes on without the download settings.

### 11. Manifest permissions

Added to `apps/chrome-extension/manifest/manifest.json` by #1144: [decided]

| Permission | For | Established |
|---|---|---|
| `downloads` | The events, `download`, `cancel`, `removeFile`, `erase` | [spike] |
| `downloads.ui` | `setUiOptions`, unattended only | [spike] |
| `webRequest` | Rule 2 of the ladder, observational | [spike] |

- **Added by #1142:** `webNavigation`, for `onCreatedNavigationTarget` only (section 3: `openerTabId` is not the opener when the opening tab is in the background). It reads no page content. Its install warning is the "read your browsing history" one that `tabs` already shows, so no new warning is expected; this was not checked on a sideloaded upgrade.
- **Not added:** `contentSettings` (section 4), `downloads.open`, `downloads.shelf`.
- Uploads need no new permission: `debugger` is already there. [code]
- Chrome shows "Manage your downloads" for `downloads`. [spike]

### 12. Outcome codes (closed lists)

Shared in `packages/contracts` (#1144). A code is never page or provider text. [decided]

| List | Codes |
|---|---|
| Download outcome | `in_progress`, `awaiting_save_dialog`, `complete`, `interrupted`, `blocked_dangerous`, `too_large`, `cancelled` |
| `interrupted` reason | `network`, `server`, `disk`, `user`, `blocked`, `other` |
| Attribution rule | `agent_started`, `request_tab`, `page_origin` (an unattributed download has no rule and is reported to nobody) |
| Upload mechanism | `input`, `chooser`, `drop`, `native_chooser` |
| `download_pull` failure | `DOWNLOAD_NOT_FOUND`, `DOWNLOAD_NOT_COMPLETE`, `PATH_REFUSED`, `FILE_TOO_LARGE`, `FILE_CHANGED`, `TRANSFER_FAILED`, `NODE_DISK_FULL` |
| `upload_file` failure | `NO_FILE_FIELD`, `FIELD_SINGLE`, `FIELD_DISABLED`, `FILES_NOT_SET`, `FILE_ACCESS_OFF`, `CHOOSER_NOT_FOUND`, `TRANSFER_FAILED`, `FILE_CORRUPT`, `NODE_DISK_FULL` |
| `save_dialog_accept` and `save_pull` failure | `NO_SAVE_DIALOG`, `SAVE_NOT_FOUND`, `SAVE_NOT_WRITTEN`, `NODE_DISK_FULL` (the last three added by #1148); `save_pull` also `PATH_REFUSED`, `FILE_TOO_LARGE`, `FILE_CHANGED`, `TRANSFER_FAILED` |
| Any new action on an old node | `unsupported` |

- **`download_pull` failures (#1145)** are `pullErrorCodes` in the same file; `hexactra-core` compares its list (`downloads::pull_codes`) with it.
- **Download action failures (#1144):** `DOWNLOAD_NOT_FOUND` (also for another session's download), `DOWNLOAD_SESSION_REQUIRED`, `DOWNLOAD_FAILED`, `DOWNLOADS_UNAVAILABLE`, and the existing `navigation_blocked` for a `download_url` outside the allowed sites. The lists are in `packages/contracts/download-codes.json`; the extension's and `hexactra-core`'s tests compare their own lists with it.
- Changes against the issue bodies: `needs_permission` removed (section 4); `awaiting_save_dialog` added (section 2); `native_chooser` added and `chooser` now means the intercepted one (section 7); `FILES_NOT_SET` and `FILE_ACCESS_OFF` added (section 7).
- `interrupted` reason from Chrome's `DownloadItem.error` [docs]: `NETWORK_*` is `network`; `SERVER_*` is `server`; `FILE_NO_SPACE`, `FILE_TOO_LARGE`, `FILE_NAME_TOO_LONG`, `FILE_ACCESS_DENIED`, `FILE_TRANSIENT_ERROR`, `FILE_FAILED` are `disk`; `USER_CANCELED`, `USER_SHUTDOWN` are `user`; `FILE_BLOCKED`, `FILE_VIRUS_INFECTED`, `FILE_SECURITY_CHECK_FAILED` are `blocked`; anything else is `other`.
- `cancelled` is a cancel the agent asked for (`download_cancel`, session end, an unattributed download in unattended mode); `interrupted` with `user` is one it did not.

### 13. Smaller confirmations

- `Page.printToPDF` (#1148) is a plain command: it returned a PDF with no domain enabled and raised no CDP event. The extension then saved it with `chrome.downloads.download` on a `data:` URL; the file was routed like any download and is attributed by rule 1. The listener's suggestion replaces the `filename` given to `download`, so the listener names an `agent_started` file itself. The PDF's bytes pass through the extension's memory on that path, never through a control message. [spike]
- **As built (#1148): `print_pdf`.** [`apps/chrome-extension/src/print-pdf.ts`](../../apps/chrome-extension/src/print-pdf.ts); the contract is [`remote-control-api.md`, Saving the page as a PDF](../remote-control-api.md#saving-the-page-as-a-pdf). [code] [spike] [decided]
  - The extension names the file itself: the page's title as one short component with `.pdf`, then the file-name rules of every download. `startDownload` takes the name and the page's host, because a `data:` address gives neither; the entry is `agent_started` with `origin_domain` set to the page's host.
  - Options are `landscape` and `background` only, as the issue has them.
  - A PDF of 9.3 MiB was saved whole on real Chromium: the 2 MiB limit of an address applies to navigation, not to `chrome.downloads.download`. The session's file cap applies as to any download (`too_large`).
  - It is a picture of the page, and unlike a trace screenshot it is not masked. The control plane therefore refuses it wherever it refuses a screenshot for a secret's sake: while a handoff is pending (the default rule) and while a secret a provider released is being typed (`RemoteAction::pictures_page`).
  - The console stores it with the source `generated` ([console record](../../console/docs/decisions/agent-files.md), section 13).
- A secret handoff: `download_pull` keeps the default gating of non-typing actions (#1145); the spike found no reason to open it. [decided]

## Not built / follow-ups

- **Branded Google Chrome.** Everything here ran on Chrome for Testing. The preference that grants file access, the danger verdicts and the dialogs are checked on a real node in #1162.
- **`xdotool` on the real desktops.** #1148 and #1149 prove the native dialog step with `xdotool` on a bare virtual display (no window manager); XFCE is for #1162; attended desktops are covered as far as #1162 can reach, and an unknown dialog answers `CHOOSER_NOT_FOUND`.
- **Real nginx and a real uplink** for 500 MiB: #1141 and #1162.
- **Safe Browsing verdicts**: only the built-in file-type rule was seen. #1147 case 17.
- **Attended multi-file clicks**: the first file only. Lifting the prompt from the extension is possible (section 4) and is the owner's call.
- **Exact attribution of script-made downloads on a shared origin** with `Page.enable`: for #1157 to decide, before a download lease.
- **In-page `DataTransfer`**: not built (section 7).
- **`showDirectoryPicker`, "Save page as"**: out of scope (#1148).

## Safety, as built (#1158)

E57.24 wrote the threat model ([console/docs/security-files.md](../../console/docs/security-files.md), twenty threats, each with what stops it, what does not and the tests) and pinned the fabric's half of the epic's design rules with tests that scan the code and are proved to fire. [decided] [code]

- **No model text becomes a node path:** `crates/hexactra-agent/tests/files_rules.rs` reads `files/roots.rs` and fails when a path builder (a `pub fn` returning a `PathBuf`) takes anything but a `Uuid` or a `u64`; it also stages hostile names and opens hostile reported paths (another session's, outside the root, climbing out, a link) through the public API.
- **No bytes and no path in a file action:** `crates/hexactra-core/tests/file_actions.rs` walks every file action the console sends (`downloads_poll`, `download_url`, `download_cancel`, `download_release`, `download_pull`, `upload_file`) and the pull result as JSON; no field can carry bytes or a node path, a `path` or `bytes` a caller adds to a file is dropped, and an upload target with one is refused.
- **The extension opens nothing and reads no file:** `apps/chrome-extension/tests/no-file-bytes.test.ts` fails on `chrome.downloads.open`, `show`, `showDefaultFolder` or `acceptDanger` anywhere, and on a `FileReader`, a `file:` fetch or a blob read in the download and upload code.
- Found, not changed: the node path of a finished download (`DownloadView.path`) travels from the extension through the agent to the console in a `downloads_poll` result. The console drops it before anything stores or shows it (`downloadView`, `apps/api/test/files-host.spec.ts`). Removing it from the wire would change the extension's contract with the agent, which confines the path itself; left as it is and stated in the threat model (row 8).
