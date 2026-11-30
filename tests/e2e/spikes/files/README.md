# Spike: how files leave and enter Chrome (E57.1, #1134)

A harness that asks real, headful Chrome the questions epic E57 (#1133, agent files) rests on. It is **not** a test suite and is **not** wired into CI: it answers questions once, and the answers are written down in the two decision records:

- [docs/decisions/agent-files.md](../../../../docs/decisions/agent-files.md) (fabric side)
- [console/docs/decisions/agent-files.md](../../../../console/docs/decisions/agent-files.md) (console side)

## Run it

```bash
xvfb-run -a node tests/e2e/spikes/files/run.mjs                      # every phase, about 10 minutes
xvfb-run -a node tests/e2e/spikes/files/run.mjs --phase=downloads    # one phase (or several, comma separated)
LC_ALL=C.UTF-8 xvfb-run -a node tests/e2e/spikes/files/run.mjs --phase=downloads,uploads --out=out.json
node tests/e2e/spikes/files/transport.mjs                            # question 13, no browser
```

- Chrome is `CHROMIUM_PATH`, or `/usr/bin/google-chrome`. It must honour `--load-extension` (Chromium or Chrome for Testing; branded Google Chrome does not).
- **Never headless.** The harness refuses to start without a display and passes no headless flag. On a machine without a desktop, use `xvfb-run -a`.
- Phases: `downloads`, `prefs`, `prompt`, `extras`, `uploads`, `uploads_no_file_access`, `uploads_force_installed`.
- `uploads_force_installed` needs root: it adds a policy file to Chrome's machine-wide policy directory inside a private mount namespace (`unshare -m`), so no other Chrome on the machine sees it.
- The native dialog steps need `python-xlib` (`pip install --target /opt/pyxlib python-xlib`, or have it on `PYTHONPATH`). Without it those rows say `unavailable`.
- `HEXACTRA_SPIKE_KEEP=1` keeps the working directory (profiles, downloaded files).

## How it works

| File | What it is |
|---|---|
| `run.mjs` | Starts the fixture site (two origins, an in-process `http.createServer`), stages a copy of the extension with a `config.json`, launches Chrome with the host agent's flags (`crates/hexactra-agent/src/launcher.rs`) and waits for the extension's report |
| `extension/` | A spike-only MV3 extension. The whole experiment runs in its service worker, so Chrome has **no remote debugging port and no automation flag**: what it reports is what the product's extension would see. Clicks are trusted (`Input.dispatchMouseEvent` through `chrome.debugger`), with no CDP domain enabled unless a row says so |
| `fixtures/` | `dl.html` (every download shape), `up.html` (every upload shape), `popup.html`, `frame.html` |
| `xhelper.py` | Lists X windows and sends synthetic keys (XTEST) to a native dialog. A stand-in for `xdotool`, which this container cannot install |
| `transport.mjs` | Four processes moving 500 MiB in parts; measures time and peak memory per hop |
| `results/` | The JSON the runs below produced |

## Results

**Chrome:** Google Chrome for Testing 158.0.8127.36, Linux x86_64, `xvfb-run -a` (no window manager), 2026-11-29. "Works" means the harness saw it; the raw values are in `results/`.

| Run | Command | Output |
|---|---|---|
| A | `xvfb-run -a node tests/e2e/spikes/files/run.mjs` (locale unset, which is how the agent's systemd unit runs today) | `results/chrome-158-locale-c.json` |
| B | `LC_ALL=C.UTF-8 xvfb-run -a node tests/e2e/spikes/files/run.mjs --phase=downloads,uploads` | `results/chrome-158-locale-utf8.json` |
| T | `node tests/e2e/spikes/files/transport.mjs` | `results/transport-500mib.json` |

### Downloads

| # | Question | Result | Detail (run, phase) |
|---|---|---|---|
| 1 | Do `onCreated`, `onChanged`, `onDeterminingFilename` fire for every download shape? | **Works** | All three fired for: attachment link, `<a download>`, blob URL, `data:` URL, form POST, redirect chain to another host, `target=_blank` link (Chrome closes the tab), `window.open` popup that closes itself, cross-origin iframe, a blob made 6 s after the click, a non-ASCII name, and pages that send no referrer (A, `downloads.q1`) |
| 2 | Does a relative `filename` with `uniquify` place the file where we say? | **Works** | Every file landed at `<download directory>/Hexactra/sessA/<download id>/<name>`; Chrome made the directories (A, `downloads.q2_filesUnderDownloadRoot`) |
| 2 | With "Ask where to save each file" on? | **Works with condition** | A native "Save File" dialog opens for every download, also for `download({ saveAs: false, filename })` and with a suggestion. The item is `in_progress` with `filename: ""`. Pressing Enter in the dialog saves at the suggested path (A, `prompt`) |
| 2 | Attended mode? | **Not verified here** | No person's desktop in this container. The mechanism is the same Chrome API; the directory is the person's own download directory |
| 3 | Does `webRequest.onHeadersReceived` give a `tabId` that matches `DownloadItem.url` / `finalUrl`? | **Works** for network downloads | Right tab in every network case; `<a download>` has request type `other`; a redirect chain matches `url` on the first hop and `finalUrl` on the last; a popup reports its own tab, whose `openerTabId` is the clicked tab; an iframe reports the top tab with a `frameId`. Order: headers, then `onCreated`, then `onDeterminingFilename` (A, `downloads.q1.*.webRequestHeaders`, `.order`) |
| 3 | What do `referrer` and a `blob:` URL give for script-made downloads? | **Works with condition** | No request is observed. A `blob:` URL contains the page's origin, also when the page sends no referrer. A `data:` URL has only `referrer` (the origin, no path), which is empty when the page sends none: nothing to attribute it by (A, `blob`, `data_url`, `*_page_sends_no_referrer`) |
| 3 | Is `Page.downloadWillBegin` reachable without `Page.enable`? | **Does not work** | With the debugger attached and nothing enabled, no CDP event arrived in any case. With `Page.enable`: `Page.downloadWillBegin` and `Page.downloadProgress` arrive. `Browser.setDownloadBehavior`: `wasn't found` (A, `downloads.q3`) |
| 4 | The "download multiple files" prompt | **Works with condition** | Default: one click, three files, **one** `DownloadItem`; the other two raise no event while Chrome asks. With `profile.default_content_setting_values.automatic_downloads: 1` in `Preferences` before launch: three items. With `chrome.contentSettings.automaticDownloads.set({ setting: 'allow' })` from the extension: three items (A, `downloads.q4`, `prefs.multiWithPreference`) |
| 5 | Dangerous files | **Works with condition** | Of `exe sh deb desktop jar swf crx dll apk msi`, only `.crx` is flagged: `danger: "file"`, `in_progress`, and stays so. `acceptDanger` from the service worker resolves, then the item is interrupted `USER_CANCELED` and erased: it cannot accept. Safe Browsing verdicts: **not verified here** (Chrome for Testing has no key) (A, `downloads.q5`) |
| 6 | Does `chrome.downloads.download({ url })` save inline files with the profile's cookies? | **Works** | PDF, PNG and text saved; the server saw `sid` (default `Lax`), a `SameSite=Strict` cookie and an `HttpOnly` cookie (A, `downloads.q6`) |
| 7 | Are download preferences written before launch kept? | **Works** | `default_directory` and `prompt_for_download` kept on a new profile and when merged into an existing `Preferences` (47 other top-level keys kept); Chrome adds `directory_upgrade: true`. The sign-in check only reads the file (`crates/hexactra-agent/src/signin.rs`); `gaia_cookie` was still there (A, `downloads.q7_*`, `prefs.q7_*`) |
| 8 | `removeFile`, `erase`, hide the bubble | **Works** | The file is gone from disk, the history entry is gone; `setUiOptions({ enabled: false })` is accepted with `downloads.ui`. Whether the bubble is hidden was not looked at (A, `downloads.q8`, `q8_ui`) |
| - | A non-ASCII name | **Works with condition** | `año 報告 📄.csv` is kept in `C.UTF-8` (B) and saved as `download` in the C locale (A) |
| - | `Page.printToPDF` (asked by #1148) | **Works** | Returns a PDF with no domain enabled; saved through `download` on a `data:` URL it is routed like any download (A, `extras`) |

### Uploads

| # | Question | Result | Detail |
|---|---|---|---|
| 9 | `DOM.setFileInputFiles` through `chrome.debugger` | **Works only with file access** | Unpacked extension (file access on): visible input, hidden input, three files on a `multiple` input in order, 64 MiB in 0.2 s; the page's `change` is trusted; no domain enabled. File access off: `Not allowed` (A, `uploads`, `uploads_no_file_access`) |
| 9 | A force-installed extension | **Does not work as is** | `isAllowedFileSchemeAccess()` is false; `Not allowed` (A, `uploads_force_installed.force_installed`) |
| 9 | Can policy grant it? | **Does not work** | `ExtensionSettings` with `file_url_navigation_allowed: true`: still false (A, `…_file_url_navigation_allowed`) |
| 9 | Can the profile's `Preferences` grant it? | **Works** | `extensions.settings.<id>.newAllowFileAccess: true`, written before the first launch or after the install: file access on, uploads work. Chrome for Testing only; branded Chrome **not verified here** (A, `…_pref_written_*`) |
| 9 | Can a person grant it? | **Works** (seen, not clicked) | The details page of the force-installed extension shows an "Allow access to file URLs" switch (a screenshot is taken with `--shots=<dir>`) |
| 9 | Two files on a single-file input | **Works with condition** | Chrome sets the first and reports no error (A, `uploads.q9_two_files_on_single_input`) |
| 9 | Non-ASCII file names | **Works with condition** | In `C.UTF-8`: accents, CJK and an emoji arrive (B). In the C locale Chrome silently drops those files: no error, no `change` (A, `uploads.q9_name_*`) |
| - | A file chooser opened from script (an input never in the document) | **Works with condition** | `Page.setInterceptFileChooserDialog` gives `Page.fileChooserOpened { backendNodeId }` and `DOM.setFileInputFiles { backendNodeId }` sets the file, with no dialog, **only with `Page.enable`**. Without it the native dialog opens and no event arrives. Also needs file access (A, `uploads.chooser_intercept_*`) |
| - | A drop zone with no input | **Works only with file access** | `Input.dispatchDragEvent` with `data.files`: two files, in order, trusted `drop`, no domain enabled (A, `uploads.drop_trusted_drag`) |
| - | Can a page tell a CDP domain is enabled? | **No answer** | The classic `Runtime.enable` probe did not fire on Chrome 158 with nothing enabled, with `Page.enable`, or with `Runtime.enable` (A, `uploads.domain_probe`) |
| 10 | The native GTK chooser driven by synthetic X input | **Works with condition** | The dialog is a top-level window of type `_NET_WM_WINDOW_TYPE_DIALOG`, with Chrome's process id and transient for the browser window. Ctrl+L, the path, Enter: the page received the file (a name with a space). Done with XTEST through `python-xlib`, no window manager, focus set on the dialog. **Not verified here:** `xdotool` itself, a window manager, a non-ASCII path, a person's desktop (B, `uploads.q10_native_chooser_for_input`) |
| 10 | Allowed for a session with allowed sites? | **Decided from code** | `DESKTOP_REFUSED` (`crates/hexactra-agent/src/pool.rs:68-72`) stays for the model's tools; the conditions for the agent's own dialog step are in the fabric record, section 8 |
| 11 | In-page `DataTransfer` on an input and a drop zone | **Works, not adopted** | `input.files = dt.files` and a synthetic `drop` both deliver, for 1 MB, 100 MB and 500 MB (2.3 to 2.7 s on loopback, bytes fetched by the isolated-world script from another origin with CORS). The events are untrusted (`isTrusted: false`). Works without file access (A, `uploads*.q11_*`) |
| 12 | `showOpenFilePicker`, `showSaveFilePicker` | **Only the native dialog works** | Without interception: a native dialog; typing the path resolves the picker and the page reads or writes the file. With interception: `AbortError … Intercepted by Page.setInterceptFileChooserDialog()` and an event with no `backendNodeId` (A and B, `uploads.q12_*`) |

### Transport

| # | Question | Result | Detail |
|---|---|---|---|
| 13 | 500 MiB from a node to console storage: part size, time, memory per hop | **Works with condition** | 1, 8 and 32 MiB parts: 1.2 to 1.6 s up and 0.9 to 1.0 s down on loopback, sha256 equal, peak resident memory 82 to 90 MB in every process whatever the part size. The proxy is a Node stand-in: **nginx, the Rust control plane and a real uplink are not verified here** (`apt-get install nginx` finds no package) (T) |
| 13 | Which design? | **Decided: (a)** | A disk-spooled transfer store in the control plane, 8 MiB parts. Reasons in the fabric record, section 9 |

### Where Chrome's own file picker takes a file from (#1174)

`picker-dirs.mjs` (run on headful Chrome for Testing 158, one browser per case; the native dialog is typed with `xdotool`):

```bash
LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/spikes/files/picker-dirs.mjs
```

| A file under | `showOpenFilePicker` |
|---|---|
| The browser's profile directory | **Refused** ("can't open files in this folder because it contains system files"; the page's promise stays pending) |
| `~/.cache`, also with `XDG_CACHE_HOME` elsewhere; the directory `XDG_CACHE_HOME` names | **Refused** |
| `~/.config`; `~/.local/share`, also with `XDG_DATA_HOME` elsewhere | **Refused** |
| A directory `XDG_CONFIG_HOME` or `XDG_DATA_HOME` names elsewhere | Taken |
| `~/.local/state`, `XDG_STATE_HOME` elsewhere, `~/.local/<other>`, a hidden folder in `~`, `~` itself, a folder in Downloads, outside the home | Taken |
| Beside the profiles directory (`<profiles dir>/../hexactra-staging/<profile>`) | Taken, unless the profiles directory is itself under `~/.local/share` |

- The node's staging layout follows from this: fabric record, section 10, "Amended by #1174".
- Seen on the way: in a 900x600 window `showOpenFilePicker` rejected with `AbortError` at once and no dialog opened; in a 1280x1000 window it opened. Not looked into further.

### Where Chrome's Save picker writes a file (#1148)

`save-picker-dirs.mjs` (run on headful Chrome for Testing 158, one browser per case; a page calls `showSaveFilePicker`, the native dialog is typed with `xdotool`: Ctrl+A, the full path, Return; the page writes the file and the script reads it from disk):

```bash
LC_ALL=C.UTF-8 CHROMIUM_PATH=/path/to/chrome xvfb-run -a node tests/e2e/spikes/files/save-picker-dirs.mjs
```

| A path under | `showSaveFilePicker` |
|---|---|
| The browser's profile directory (where an unattended node's download root is) | **Refused**: the page's promise stays pending and nothing is written |
| `~/.cache`, `~/.config`, `~/.local/share` | **Refused** |
| `~/.local/state` | Written |
| A folder in Downloads | Written |
| Beside the profiles directory (`<profiles dir>/../hexactra-staging/<profile>`) | Written, also under a name the page did not suggest, with another extension, and under a name with accents and CJK characters |

- The Save picker applies the same rule as the Open picker, so a natively saved file lands in the node's staging directory: fabric record, section 10, "Amended by #1148".
- A name with accents and CJK characters was written correctly here and in most runs of `tests/e2e/files-save.e2e.mjs`; in one run `xdotool` dropped a CJK character. The node agent therefore types only plain ASCII names (fabric record, section 8).
- Seen on the way: the dialog's name field holds the page's suggested name with path separators already replaced (`../../x` shows as `_.._x`, `/etc/passwd` as `_etc_passwd`); after Ctrl+A the name is the X PRIMARY selection, owned by GTK's own hidden window (the same X client as the dialog, a child of the root).

## What this container could not show

- Branded Google Chrome (what a node runs). Everything is Chrome for Testing.
- `xdotool`, `openbox`, `nginx`: `apt-get install -y xdotool openbox nginx` answers "Unable to locate package" for each.
- Attended mode: there is no person's desktop.
- Safe Browsing.

Each of these is named in the decision records with the issue that must check it (#1141, #1148, #1149, #1162).
