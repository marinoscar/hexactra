# Hexactra Chrome extension

The MV3 extension that drives the browser for Hexactra. It works standalone (side-panel chat with your own model provider) and, on a node, as the agent's hands in Chrome (docs/nodes.md).

## How it acts (full powers, VISION §27)

`src/remote.ts` executes the fabric's actions; the wire shapes are in [docs/remote-control-api.md](../../docs/remote-control-api.md#actions).
- **DOM actions** (`type`, `text`, `elements`, ...) run as page functions through `chrome.scripting`.
- **`click` by selector is a real mouse click** (E52.1, #1016): a page function scrolls the element into view and finds a point on it with the page's own hit test (the centre, else a point a quarter in from a corner), then the click is a trusted `Input.dispatchMouseEvent` there. Only when no point reaches the element (covered, zero size, off screen) or the debugger cannot attach does it fall back to the script click (synthetic events and `el.click()`), and the result says so: `{ method: 'pointer', x, y, disabled }` or `{ method: 'synthetic', why, disabled }`. Many web apps ignore script events (`isTrusted === false`), so the script click alone could report success and do nothing.
- **`press` is a real key press** (E52.12, #1030): it focuses its target (the selector's element, or the focused element) and sends the key with `Input.dispatchKeyEvent`, so a composer that sends only on a real Enter sends, and a real Enter in a form field submits the form by itself. Without the debugger it falls back to the script key events (`pagePress`) and returns `{ method: 'synthetic' }` instead of `{ method: 'keys' }`. **`type` with `submit: true`** types the text and checks the tab's origin again. A field in a form then submits its form with `requestSubmit()` (`{ submitted: 'form' }`, E52.13: it does not depend on the window's keyboard focus); a composer outside a form gets the same trusted Enter (`{ submitted: 'keys' }`), or without the debugger a script Enter (`{ submitted: 'synthetic' }`).
- **Trusted input and JavaScript** go through `chrome.debugger` (`src/cdp.ts`, permission `debugger`):
  - `click_at`, `mouse`, `drag`, `scroll_at`, `type_keys`, `key` dispatch `Input.*` events that pages see as `isTrusted`; `type` and `type_keys` take an optional `expect_origin` and type nothing (error `origin_mismatch: ...`) when the tab's top-level origin is not that one at the moment of typing (E37.10);
  - `evaluate` runs `Runtime.evaluate` in REPL mode, whatever the page's CSP.
- **Screenshots** are captured with `Page.captureScreenshot` (`captureVisibleTab` as a fallback) and scaled to CSS pixels, so image coordinates are `click_at` coordinates. With `marks`, interactive elements are boxed and numbered for the model, then the overlay is removed. With `mask` (#539, `src/mask.ts`), passwords, one-time codes, card and account numbers and the other patterns of `packages/contracts/sensitive-patterns.json` (copied into `dist/` by the build) are covered with opaque boxes before the capture and uncovered after; a page that cannot be masked fails with `mask_unavailable` and no image. Text in images, canvases and videos is not masked (no OCR; a canvas over half the viewport is covered whole). See docs/remote-control-api.md, "Masked screenshots".
- **Stealth:** no CDP domain is `enable`d, and the host agent starts Chrome with `--silent-debugger-extension-api`, so there is no debugging bar. The one exception is the `chooser` mechanism of an upload (below): `Page` is enabled on one tab for one action.
- `navigate` and `new_tab` open any URL but `javascript:`.

## Uploads (E57.15, #1149)

`src/upload.ts` puts files the host agent staged on the node into a page's file field. The fabric's `upload_file` action is run by the host agent, which sends this extension `upload_set` with the staged paths (and `upload_check` after a native dialog). Bytes never pass through the extension: Chrome reads the files from disk. The decision record is [docs/decisions/agent-files.md](../../docs/decisions/agent-files.md), section 7.

- **File access is read for every upload** (`chrome.extension.isAllowedFileSchemeAccess()`): an unpacked extension has it, a force-installed one only when the agent wrote the preference (unattended) or the person switched on "Allow access to file URLs" (attended).
- **`input`:** the target is, or controls, an `<input type=file>`: itself, its label's control, a file input it wraps or names (`for`, `aria-controls`), the single file input of its form or of its shadow root. A deep selector (`host >>> inner`) and a point are followed into open shadow roots and same-origin frames. `Runtime.evaluate` returns the element's object id and `DOM.setFileInputFiles` sets the paths. No click, no CDP domain.
- **`chooser`:** nothing resolves: `Page.enable`, `Page.setInterceptFileChooserDialog`, a trusted click, and the chooser the page opens is answered on the node Chrome names (`Page.fileChooserOpened`). Interception and the domain go off in a `finally`.
- **`drop`:** the click opened no chooser: `Input.dispatchDragEvent` `dragEnter` and `dragOver`, and `drop` only when the page's `dragover` was default-prevented (Chrome opens a dropped file in the tab when a page does not take it); otherwise `NO_FILE_FIELD`.
- **`native_chooser`:** no file access, or the page called `showOpenFilePicker`: a trusted click opens the native dialog and the extension answers `{ native_chooser: true }`; the host agent types the staged path. One file per upload.
- **Checked before anything is set:** `FIELD_DISABLED`, and `FIELD_SINGLE` (Chrome sets the first of two files on a single input and reports no error).
- **Read back after every set** (`FILES_NOT_SET`): a capture listener records the field's files at its `input` and `change` events, because many sites empty the field in their own handler.
- A staged path is never in a result or an error.

## Sessions and tabs (E57.8, #1142)

The host agent names the fabric session of every action in its bridge frame (`session_id`), and `src/session-tabs.ts` remembers which session owns which tab. It is used to attribute a download to one session or to none (#1144); it never decides which tab an action runs on, and it authorises nothing.

- **A session owns** the tab each of its actions resolved to, and the tab its `new_tab` created.
- **One owner per tab.** A second session acting on an owned tab still runs, and does not take the tab.
- **A tab a page opens** (a popup, a `target=_blank` link) belongs to the session of the tab whose page opened it. That tab is `chrome.webNavigation.onCreatedNavigationTarget`'s `sourceTabId` (permission `webNavigation`). `chrome.tabs.onCreated`'s `openerTabId` is not used: Chrome sets it to the tab that is active, also for a tab the person opens.
- **A closed tab** leaves `tabsOf` at once and keeps answering `sessionOf` for 60 s (`CLOSED_TAB_GRACE_MS`): Chrome closes a `target=_blank` tab the moment it becomes a download. `forget(tabId)` drops it sooner.
- **`{ "type": "session_closed", "session_id" }`** from the agent drops everything the session owned. The session is remembered as ended for 10 minutes, so a late result cannot own a tab for it.
- **The map lives in `chrome.storage.session`** (key `hexactra_session_tabs`): it survives a service worker restart and goes with the browser, as tab ids do. At most 2,000 tabs.
- **Queries** (all async): `sessionOf(tabId)`, `tabsOf(sessionId)`, `sessionsWithTabOnOrigin(origin)`.
- **Version skew.** A frame without `session_id` (an older agent), or with one that is not `[A-Za-z0-9_-]{1,128}`, runs as before and records nothing. An older extension ignores the field and the `session_closed` frame.
- The standalone assistant names no session, so without a bridge the map stays empty and nothing is stored.

## Build

```bash
pnpm --filter @hexactra/chrome-extension build    # → dist/
pnpm --filter @hexactra/chrome-extension test
```

For development, load `dist/` with **Load unpacked** (chrome://extensions, Developer mode). Google Chrome 137+ ignores `--load-extension`, so nodes install it by policy instead (below).

## Extension id

The id is `ahpjoclfeibdmlnbaednepiihpamklcl`. It is derived from the public key in `manifest/manifest.json` (`"key"`), so an unpacked build and the signed CRX have the same id. The native host accepts only this id (`crates/hexactra-core/src/bridge.rs`, `EXTENSION_ID`).

- `node scripts/extension-id.mjs` prints the id the manifest key gives.
- `node scripts/extension-id.mjs --check` (CI, `contracts` job) fails on any other id, or any other manifest key, in a tracked file.

## Signed CRX and update manifest

Nodes run Google Chrome, which installs an off-store extension only through enterprise policy (`ExtensionSettings`, `force_installed`) from a signed CRX listed in an update manifest. The **Agent release** workflow (`.github/workflows/agent-release.yml`) builds both on every push to `main`:

| Asset (release `agent-latest`) | What it is |
|---|---|
| `hexactra-extension.crx` | The extension as CRX3, signed with the key below. The manifest's `key` is stripped; the CRX carries it. |
| `updates.xml` | Chrome's update manifest: the id, the version and the CRX's URL |

- **Version.** `<agent version>.<workflow run number>`, so every build is higher and Chrome updates installed copies on its own.
- **Order.** The CRX is uploaded before `updates.xml`.
- **Check after publishing.** `scripts/verify-extension-release.mjs` downloads both the way Chrome does. It verifies the signature and checks that the id and version match.
- **Tooling.** `scripts/crx3.mjs` (packing and verifying, `node:crypto` only), `scripts/pack-crx3.mjs` (CLI), tests in `scripts/crx3.test.mjs`.

The policy points at `https://github.com/marinoscar/hexactra/releases/download/agent-latest/updates.xml`. A test on Chromium 153 confirmed that a policy install accepts a CRX served as `application/octet-stream`, which is how GitHub serves release assets.

## Signing key

The CRX is signed with an RSA-2048 key in the repository secret **`EXTENSION_CRX_KEY`** (the PEM, `-----BEGIN PRIVATE KEY-----` …). Its public half is the manifest `key`.

- Without the secret, `main` still publishes the agent bundle, but no CRX or `updates.xml` (a workflow warning says so), so nodes cannot force-install the extension.
- A pull request without access to the secret signs with a throwaway key, only to test the packaging.
- The key is written to a 0600 file in `$RUNNER_TEMP` and deleted after packing.

**Rotating the key changes the extension id.** Rotating means:
1. Generate a new key: `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out key.pem`.
2. Set its public half as the manifest `key`: `openssl pkey -in key.pem -pubout -outform DER | base64 -w0`.
3. Replace every id literal: `node scripts/extension-id.mjs --pem key.pem` prints the new id, and `--check` lists the literals that still need it.
4. Update the secret.

Installed nodes pick up the new id after `hexactra agent update`.
