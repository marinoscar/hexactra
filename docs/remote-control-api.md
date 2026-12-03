# Remote control API (`/v1`)

The `/v1` API lets a person or an AI agent drive a browser on a host machine from anywhere. It is served by the `hexactra-control` binary. Epic: #173.

```text
client (CLI, MCP, SDK) ──HTTP──▶ hexactra-control ◀──long-poll── host agent ──native messaging──▶ Chrome extension ──▶ page
```

## Run the server

```bash
cargo build --release -p hexactra-control
./target/release/hexactra-control serve            # listens on 127.0.0.1:8787
```

| Setting | Flag | Environment | Default |
|---|---|---|---|
| Listen address | `--bind` | `HEXACTRA_BIND` | `127.0.0.1:8787` |
| Allow a non-loopback address | `--allow-remote-bind` | `HEXACTRA_ALLOW_REMOTE_BIND` | off |
| Token file | `--token-file` | `HEXACTRA_TOKEN_FILE` | `$XDG_CONFIG_HOME/hexactra/api-token` |
| Token value (overrides the file) | — | `HEXACTRA_API_TOKEN` | — |

On first start, if no token is configured, the server generates a 64-hex-character token and writes it to the default token file with mode `0600`. The token itself is never logged. `hexactra-control token-path` prints where that file is.

The server refuses to listen on a non-loopback address unless `--allow-remote-bind` is passed. Reach it remotely through an SSH tunnel or a private network such as Tailscale or WireGuard; do not expose it to the internet.

## Authentication and credentials

Every route except `GET /v1/health`, the handoff answer page and `POST /v1/hosts/enroll` requires `Authorization: Bearer <token>`. Tokens are scoped:

| Kind | Looks like | May call |
|---|---|---|
| operator | the configured token (`api-token` file or `HEXACTRA_API_TOKEN`) | everything, including service-token management |
| service | `hxs_…` | client routes (hosts list, sessions, actions, operations, handoffs, webhooks) and host enrollment/revocation |
| host | `hxh_…` | only its own host routes: register, poll, report results, go offline |
| enrollment | `hxe_…` | only `POST /v1/hosts/enroll`, once, before it expires |

Tokens are stored as SHA-256 digests only and shown once when created. A wrong token returns `401`; a valid token on a route outside its scope returns `403`.

**Enrolling a host** (recommended over sharing the operator token):

```bash
# operator or service token
curl -X POST $URL/v1/admin/hosts/enrollments -H "Authorization: Bearer $TOKEN" \
     -H 'content-type: application/json' -d '{"name":"vps","ttl_s":3600}'
# → { "enrollment": {...}, "enrollment_token": "hxe_…" }

# on the host
hexactra-agent daemon --url $URL --enrollment-token hxe_… [--browser …]
```

The agent exchanges the enrollment token once, saves its host credential to `$XDG_CONFIG_HOME/hexactra/host-credential.json` (mode `0600`) and uses it from then on. `DELETE /v1/admin/hosts/{id}` revokes a host: its credential stops working and its sessions end. On shutdown an agent calls `POST /v1/hosts/{id}/offline`, so no new sessions are routed to it.

| Method and path | Token | Purpose |
|---|---|---|
| `POST /v1/admin/hosts/enrollments` | operator, service | Create an enrollment `{ "name"?, "ttl_s"? }` (default 1 h, at most 7 days) |
| `GET /v1/admin/hosts/enrollments` | operator, service | Pending enrollments (no tokens) |
| `POST /v1/hosts/enroll` | none (enrollment token in body) | `{ "enrollment_token", "name"?, "version"? }` → `{ host_id, host_token }` |
| `DELETE /v1/admin/hosts/{id}` | operator, service | Revoke and remove a host |
| `POST /v1/admin/service-tokens` | operator | Create `{ "name" }` → `{ service_token, token }` |
| `GET /v1/admin/service-tokens` | operator | List (no tokens) |
| `DELETE /v1/admin/service-tokens/{id}` | operator | Revoke |

The operator token still works on host routes, so existing single-token setups keep working.

## The `hexactra-fabric` CLI

The Rust CLI for the fabric is `hexactra-fabric`, which drives sessions directly and administers the fabric. The user-facing `hexactra` CLI is the console's (`console/`).

| Command | Does |
|---|---|
| `hexactra-fabric admin service-token-create NAME` | Mint an `hxs_` service token, e.g. for the console (needs the operator token; printed once) |
| `hexactra-fabric admin service-token-list`, `service-token-revoke ID` | List (never the tokens) and revoke |
| `hexactra-fabric admin enroll [--name N] [--ttl-minutes M]` | Single-use `hxe_` enrollment plus the `hexactra-agent daemon …` command |
| `hexactra-fabric admin revoke-host ID` | Revoke a host's credential and remove it |

## Endpoints

The full reference is [`api/openapi.yaml`](../api/openapi.yaml) (OpenAPI 3.1).
- **Generated from the server code:** `cargo run -q -p hexactra-control -- openapi > api/openapi.yaml`.
- **Kept in sync by CI:** `crates/hexactra-control/tests/openapi_contract.rs` fails when the committed file is stale, or when a mounted route is missing from it.

| Method and path | Who | Purpose |
|---|---|---|
| `GET /v1/health` | anyone | Liveness and version |
| `GET /v1/hosts` | client | Hosts, with `online`, `browser_connected`, `on_demand` (launches its browser when needed) and `viewer_url`. *Planned* (#336): `mode` (`unattended`, `attended`, `container`) and `desktop` (true when the host can share its desktop); `viewer_url` is then deprecated |
| `POST /v1/sessions` | client | Create a session; body `{ "host_id"?, "label"?, "profile"?, "create_profile"?, "allowed_domains"? }`. `profile` defaults to `default`. `allowed_domains` confines the session to those sites ([Allowed sites](#allowed-sites)); an invalid entry is `400`. Without `host_id` the control plane picks the most recently seen host that has a connected browser or launches one on demand. `503 no_host_available` if none |
| `GET /v1/sessions`, `GET /v1/sessions/{id}` | client | List or read sessions |
| `DELETE /v1/sessions/{id}` | client | End a session; queued operations become `cancelled` |
| `POST /v1/sessions/{id}/actions` | client | Run one action. Body `{ "action": {...}, "timeout_ms"? }`. Waits for a terminal state and returns the operation. `?async=true` returns `202` at once |
| `GET /v1/operations/{id}?wait_ms=` | client | Read an operation, optionally waiting for it to finish |
| `GET /v1/artifacts/{id}` | client | Bytes of a screenshot, by the handle in its result |
| `POST /v1/sessions/{id}/transfers` | client | Create a [transfer](#transfers) for the session: `{ "direction": "up" \| "down", "size", "sha256"?, "owner_id"? }` → `201` with the transfer (`transfer_id`, `part_size`, `parts`, …) |
| `PUT /v1/transfers/{id}/parts/{n}?owner_id=` | client | Send part `n` of a `down` transfer: the raw bytes as the body |
| `POST /v1/transfers/{id}/complete?owner_id=` | client | Finish a `down` transfer; body `{ "sha256"? }` |
| `GET /v1/transfers/{id}?owner_id=` | client | A transfer's state |
| `GET /v1/transfers/{id}/content?owner_id=` | client | The bytes of a complete `up` transfer, streamed; `Range` resumes |
| `DELETE /v1/transfers/{id}?owner_id=` | client | Delete a transfer and its bytes |
| `POST /v1/hosts/{id}/sessions/{sid}/transfers` | host | The node opens an `up` transfer for a session on it: `{ "size", "sha256"? }` |
| `PUT /v1/hosts/{id}/transfers/{tid}/parts/{n}` | host | Send part `n` of an `up` transfer |
| `POST /v1/hosts/{id}/transfers/{tid}/complete` | host | Finish an `up` transfer; body `{ "sha256"? }` |
| `GET /v1/hosts/{id}/transfers/{tid}` | host | A transfer's state (size, sha256, parts received) |
| `GET /v1/hosts/{id}/transfers/{tid}/content` | host | The bytes of a complete `down` transfer, streamed; `Range` resumes |
| `DELETE /v1/hosts/{id}/transfers/{tid}` | host | The node gives up an `up` transfer: it becomes `aborted` |
| `POST /v1/hosts/register` | host | Register; body `{ "name", "version", "host_id"?, "viewer_url"? }`. *Planned* (#336, #338): `mode`, `desktop`, `desktop_protocol` (`rfb` or `kasmvnc`) |
| `GET /v1/hosts/{id}/next?wait_ms=&browser_connected=&on_demand=&profiles=&running=&commands=&session_events=&caps=` | host | Long-poll (max 30 s) for the next operation, or with `commands=true` a host command (`{ "command": {...} }`, sent first), or with `session_events=true` a notice that a session ended (`{ "session_closed": { "session_id", "profile" } }`, [Session events](#session-events)); `204` when none. `caps` names the newer actions the agent runs, comma-separated (`upload_file`, `download_pull`): see [Version skew](#version-skew) |
| `POST /v1/hosts/{id}/operations/{op}/result` | host | Report `{ "ok", "result"?, "error"?, "navigation_blocked"?, "downloads_started"? }`. Only the host the operation was dispatched to may report, once |
| `POST /v1/hosts/{id}/commands` | client | Run a [host command](#host-commands); body `{ "command": {...}, "timeout_ms"? }`. Waits for the result; `?async=true` returns `202` |
| `GET /v1/hosts/{id}/commands`, `GET /v1/host-commands/{cmd}?wait_ms=` | client | Recent commands for a host (newest first), or one command |
| `POST /v1/hosts/{id}/commands/{cmd}/result` | host | Report a command's result, like an operation's |

An action that fails in the browser returns `200` with `state: "failed"` and an `error`. Request problems return `400` (invalid action), `404`, `409` (session ended, duplicate result) or `422` (malformed JSON or an unknown action type).

## Event stream

`GET /v1/events` (operator or service token) is a [server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html) stream of what happens in the fabric. It lets the console and other clients follow along without polling.

```text
id: 42
event: operation.succeeded
data: {"seq":42,"type":"operation.succeeded","at":"…","data":{"op_id":"…","session_id":"…","host_id":"…","kind":"navigate","state":"succeeded","error":null}}
```

| Type | When |
|---|---|
| `host.registered`, `host.online`, `host.offline`, `host.removed`, `host.browser` | Host lifecycle; `host.browser` fires when the extension connects or disconnects |
| `session.created`, `session.ended` | Session lifecycle |
| `session.download_started` | A download attributed to the session began ([downloads](#downloads)): `{ session_id, operation_id, download_id, total_bytes }`. Never the file's name or address |
| `session.navigation_blocked` | The browser blocked a top-level navigation outside the session's [allowed sites](#allowed-sites): `{ session_id, operation_id, host, at }` |
| `operation.queued`, `operation.dispatched`, `operation.succeeded`, `operation.failed`, `operation.timed_out`, `operation.cancelled` | Each action |
| `handoff.created`, `handoff.resolved`, `handoff.cancelled`, `handoff.expired` | Human handoffs |
| `secrets.lookup`, `secrets.release`, `secrets.provider_registered`, `secrets.provider_removed` | A [secrets provider](#secrets-from-a-provider-e37) was asked, a value was released (or refused) and typed, a provider was registered or removed. Never a value or a token |
| `handoff.secret_used`, `handoff.secret_claimed` | A `secret` answer was consumed by a `type_secret` action (with its `op_id`) or by the deprecated claim route. Never the value |
| `handoff.secret_returned` | A `type_secret` typed nothing (no field matched) and its value went back to the handoff for one more try (#1178). Never the value |
| `host.command.queued`, `.dispatched`, `.succeeded`, `.failed`, `.timed_out`; `host.draining` | [Host commands](#host-commands) |
| `reset` | You missed events. Re-read state and continue from the new position |

- **Resume after a disconnect** with the `Last-Event-ID` header, or with `?after=<seq>`. The last 2,000 events are kept for replay. A client further behind, or one resuming with a sequence number from before a control-plane restart, gets `reset` first.
- **Filter** with `?types=operation.*,handoff.*`, using the same matching rules as webhooks.
- **Payloads are content-free:** ids, action kinds, states and error messages. They never include typed text, selectors, action URLs, screenshots, handoff prompts, answers or tokens. Read details through the regular endpoints.
- A keep-alive comment is sent every 15 seconds.

## Profiles

A host can keep several named browser profiles, each with its own cookies and sign-ins. Names are 1–32 characters of lowercase letters, digits, `-` and `_`.

- **Hosts report their profiles.** Each poll lists the profiles the host has (`profiles`) and which are running (`running`). `GET /v1/hosts` shows them. A host that reports nothing has only `default`.
- **Sessions pick a profile.** Without `host_id`, the control plane picks an online host that has the profile, preferring one where it is already running.
- **Unknown profiles are refused** with `404 profile_not_found`. Pass `create_profile: true` to let an on-demand host create it, so a typo never silently creates a new, signed-out profile. Attach-mode hosts cannot create profiles.
- **Operations and handoffs carry the session's `profile`.**

## Allowed sites

A session created with `allowed_domains` may only load top-level pages on those sites (#508). The browser enforces the list itself, so a page cannot leave by redirecting, by script or with `window.open`.

- **Matching.** A listed domain covers itself and its subdomains, case-insensitively: `example.com` allows `www.example.com`, not `badexample.com`. An IP literal is allowed only when it is listed. Write `example.com`, not `*.example.com` (refused). A scheme, path, port or trailing dot is stripped. At most 100 entries. An empty or absent list allows every site.
- **What is blocked.** Every top-level navigation to another host, whoever starts it. Subresources (images, scripts, API calls of an allowed page) are not blocked.
- **How it is reported.**
  - A `navigate` or `new_tab` the agent asks for outside the list fails at once, with an error starting `navigation_blocked:`.
  - A navigation the page starts itself is blocked by the browser and reported with the next action on that browser, in the operation's `navigation_blocked` list: `[{ "host", "at" }]`. Only the host is kept, never the URL. Each one is also a `session.navigation_blocked` event on the [event stream](#event-stream).
- **Desktop actions are refused** in a confined session: desktop input reaches every window on the node, so the sites could not be enforced there.
- **Scope.** The host agent sends the list with every action, and the extension applies it to the whole browser of that profile until the next action brings another list. An action of an unconfined session lifts it. Use a separate profile for confined sessions when a person shares the browser (attended mode).
- **CLI.** `hexactra-fabric session create --allow-domain example.com --allow-domain example.org`.

## Session events

An agent that polls with `session_events=true` hears when a session on its host ends (E57.8, #1142): its next poll returns `{ "session_closed": { "session_id", "profile" } }`, after any host command and before the next operation. The agent passes it to that profile's browser as a `session_closed` bridge frame, and the extension forgets the tabs the session owned (`apps/chrome-extension/README.md`, "Sessions and tabs").

- **No report.** A notice is told once and needs no answer.
- **Best effort.** At most 256 notices wait for a host; they are not kept across a control plane restart, and are dropped for an agent that stops asking. A missed notice leaves entries that go when their tabs close or the browser exits.
- **Agent support.** An older agent never asks, so it is never handed a notice it could not read.
- **The session in the frame.** The agent also puts `session_id` (the operation's session) in every `request` frame it sends the extension. An older extension ignores it.

## Host commands

Host commands manage a host's profiles and browsers rather than act in a session. They are queued per host, handed to the agent on its next poll ahead of session operations, and go through the same states as operations.

| `type` | Fields | Effect |
|---|---|---|
| `create_profile` | `profile` | Create an empty, signed-out profile |
| `delete_profile` | `profile` | Close its browser and delete the profile directory (cookies, sign-ins, storage). Refused for `default`, and with `409` while an active session uses the profile |
| `restart_browser` | `profile` | Close the profile's browser and start it again |
| `close_browser` | `profile` | Close the profile's browser gracefully; the next action starts it again |
| `drain` | `enabled` (default `true`) | Stop (or resume) placing new sessions on the host. Existing sessions keep working. Applied by the control plane at once; the host shows `draining: true` |

- **Launch-mode hosts only.** Attach-mode hosts use the Chrome you run yourself, so they fail profile and browser commands with an error that says so. `drain` works for every host.
- **Agent support.** Agents ask for commands with `commands=true` on their poll. An older agent never receives one, and the command times out with an error saying it did not run.
- **Effects show at once.** A successful `create_profile` or `delete_profile` updates the host's `profiles` without waiting for its next poll.
- **CLI:**
  - `hexactra-fabric profile create|delete|close|restart NAME [--host ID]`. `delete` needs `--yes`.
  - `hexactra-fabric host drain|undrain|commands HOST`.

## Remote desktop tunnels

A person can see and use a node's desktop through the console (#338, [nodes.md](nodes.md)). The fabric joins two WebSockets and relays the desktop stream (RFB) between them; the node opens no inbound port.

1. `POST /v1/hosts/{id}/desktop-sessions` (client token, body `{ "actor": { "user_id", "org_id", "display_name" } }`) returns `201 { tunnel_id, host_id, connect_token, expires_at }` and sends the host an `open_desktop` command.
   - `404` unknown host
   - `409 host_offline`, `409 desktop_unavailable` (the host registered no `--desktop-vnc`)
   - `429 too_many_desktops`: at most `HEXACTRA_DESKTOP_MAX_PER_HOST` (2) per host and `HEXACTRA_DESKTOP_MAX` (50) per fabric.
2. The viewer opens `GET /v1/desktop/{tunnel_id}/connect` as a WebSocket with `Authorization: Bearer hxd_…`.
   - The token works once and lasts 30 seconds. Only its hash is stored.
   - The fabric waits up to 20 seconds for the node.
3. The agent dials `GET /v1/hosts/{host_id}/desktop/{tunnel_id}` with its own host credential, after connecting its local desktop server (a Unix socket or a loopback port). If it cannot, the command fails with `desktop_unavailable`, `desktop_busy`, `vnc_unavailable` or `tunnel_failed`.

The relay forwards binary messages (up to 1 MiB each) both ways and pings both legs every 20 seconds.

| Close code | Meaning |
|---|---|
| 1000 | The other leg closed |
| 4504 | The node did not connect in time |
| 4408 | Idle for `HEXACTRA_DESKTOP_IDLE_S` (900 s) |
| 4000 | Open for `HEXACTRA_DESKTOP_MAX_S` (3600 s) |

**Events:**
- `desktop.requested`, with `actor`;
- `desktop.opened`;
- `desktop.closed`, with `reason`, `bytes_up`, `bytes_down` and `duration_ms`.

**Metrics:** `hexactra.desktop.tunnels`, `hexactra.desktop.tunnel_bytes{direction}`, `hexactra.desktop.tunnel_failures{reason}` and `hexactra.desktop.tunnel_duration`.

Tokens appear in no event, log or URL. Tunnels live in the memory of the fabric replica both legs reach, so run one `fabric-control` replica.

**On the console domain:** only the node's leg is published, at `https://<console>/fabric/v1/hosts/<id>/desktop/<tunnel>`. Creating tunnels and the viewer's leg stay on the private network.

### Takeover

A person takes control of a host's desktop and the agent pauses (#342).

**Routes** (client token):
- `POST /v1/hosts/{id}/takeover` with `{ "actor": { "user_id", "display_name"? }, "ttl_s"? }` takes the lease. The default is 300 s and the maximum 600 s.
  - It returns `201 { lease_id, host_id, actor, started_at, expires_at }`.
  - The same person asking again extends their lease.
  - Anyone else gets `409 takeover_held`.
- `POST …/takeover/{lease_id}/renew` and `DELETE …/takeover/{lease_id}` renew and release it.
- `GET /v1/hosts/{id}/takeover` returns the live lease, or `404`.

**While the lease is held:**
- New actions on that host answer `409 takeover_active`, with the time it ends. An action already running finishes.
- The console's goal runner waits and retries the step, for up to 30 minutes. An external agent (MCP) gets "A person is controlling this browser" and retries itself.

**On desktop tunnels:**
- The fabric parses the viewer's RFB stream and drops keyboard, pointer, clipboard, resize and power messages, unless the viewer the tunnel was opened for (`actor.user_id`) holds the lease. Watching is the default.
- A message that is not RFB closes the tunnel with `4400`.

**Events:** `takeover.started`, `takeover.renewed` and `takeover.released`.

## Actions

Actions are JSON objects tagged by `type`. `tab_id` is optional on tab-scoped actions; without it the active tab of the last focused window is used.

| `type` | Fields | Result |
|---|---|---|
| `navigate` | `url` | `{ url, title }` |
| `click` | `selector` | `{}` |
| `type` | `selector`, `text`, `clear`?, `submit`?, `sensitive`? | `{ method }`: `keys` (real, trusted keystrokes after a trusted click on the field, E59.10) or `synthetic` with `why` (`no_debugger`, `not_focused`, `keys_did_not_land`); a sign-in field adds `landed`, a field the page reformatted `adjusted` |
| `type_secret` | `handoff_id`, `selector`, `clear`?, `submit`? | `{}`. Types the answer of a `secret` handoff; see [secrets](#secrets-typed-by-the-fabric) |
| `secrets_lookup`, `type_from_provider`, `type_code_from_provider`, `select_from_provider`, `type_card_field` | see [secrets from a provider](#secrets-from-a-provider-e37) | Answered by the control plane from the session owner's secrets provider; never a value |
| `press` | `key`, `selector`? | `{}` |
| `scroll` | `dx`?, `dy`?, `selector`? | `{ x, y }` |
| `screenshot` | `marks`?, `mask`? | `{ artifact_id, mime, size, expires_at, width, height, url, title }`: fetch the bytes from `GET /v1/artifacts/{artifact_id}` ([artifacts](#artifacts)). The image is in CSS pixels, the coordinates `click_at` takes. With `"marks": true`, interactive elements are boxed and numbered in the image and listed as `marks: [{ n, selector, tag, role, text, x, y, w, h }]`. With `"mask": true`, sensitive regions are covered before the capture and the result adds `masked` (see [masked screenshots](#masked-screenshots)) |
| `text` | `selector`?, `max_chars`? | `{ text, truncated }` |
| `elements` | `max_elements`? | `{ elements: [{ selector, tag, role, text, ... }] }` |
| `wait_for` | `selector`, `timeout_ms`? (≤ 60000) | `{}` |
| `tabs` | — | `{ tabs: [{ id, url, title, active, last_focused? }] }` |
| `new_tab` | `url`? | `{ tab_id }` |
| `activate_tab`, `close_tab` | `tab_id` | `{}` |
| `back`, `forward`, `reload` | — | `{}` |
| `evaluate` | `script`, `await_promise`? | `{ value, type, description? }`. Runs any JavaScript in the page's main world, whatever its CSP, like the DevTools console: the last expression is the value, and top-level `await` works. A thrown exception fails the operation with its message |
| `click_at` | `x`, `y`, `button`? (`left`, `middle`, `right`), `click_count`? (1–3), `modifiers`? (`alt`, `ctrl`, `meta`, `shift`) | `{}`. A trusted click at viewport CSS pixels |
| `mouse` | `op` (`move`, `down`, `up`), `x`, `y`, `button`? | `{}`. A trusted hover, press or release |
| `drag` | `from_x`, `from_y`, `to_x`, `to_y`, `steps`? (1–100, default 10) | `{}`. A trusted drag with intermediate moves |
| `scroll_at` | `x`, `y`, `dx`?, `dy`? | `{}`. A trusted mouse-wheel scroll at a point |
| `type_keys` | `text` | `{}`. Trusted typing at the focus: key events per character (one insert above 300 characters) |
| `key` | `key`, `modifiers`? | `{}`. One trusted key press: `Enter`, `Escape`, `ArrowDown`, `F5`, or a character with modifiers (`a` + `ctrl`) |
| `desktop_screenshot` | — | Like `screenshot`, for the node's **whole screen** (screen pixels), with `width` and `height` |
| `desktop_click` | `x`, `y`, `button`?, `click_count`? | `{}`. Anywhere on the node's screen |
| `desktop_move` | `x`, `y` | `{}` |
| `desktop_drag` | `from_x`, `from_y`, `to_x`, `to_y` | `{}` |
| `desktop_type` | `text` | `{}`. Into whatever has the desktop focus (a native file dialog, another window) |
| `desktop_key` | `key` | `{}`. xdotool chords: `Return`, `ctrl+l`, `alt+F4`, `ctrl+a BackSpace` |
| `desktop_scroll` | `dy` (−100–100 wheel clicks), `x`? and `y`? (both or neither) | `{}` |
| `record_start` | `max_width`? (320–1920, default 1280), `quality`? (10–100, default 70), `tab_id`? | `{ recording_id, tab_id }`. Starts a run recording (epic #755): a CDP screencast of the tab, encoded to VP8 in the extension's offscreen document. **Not masked** (see [Run recordings](#run-recordings)). `recording_active` if the tab is already recorded; `encoder_unavailable` without WebCodecs or offscreen documents |
| `record_pull` | `recording_id` | `{ mime: "application/x-hexactra-recording", data, seq, frames, dropped, bytes_total, duration_ms, ended? }`: the encoded frames since the last pull (at most 8 MiB), stored as an artifact like a screenshot. `recording_not_found` for an unknown id |
| `upload_file` | `target` (`{ selector }` or `{ x, y }`), `files` (1 to 10 of `{ transfer_id, name, size, sha256 }`), `tab_id`? | `{ set, mechanism, field_accepts?, verified }`. Puts files into a page's file field, by handle: see [Uploading files](#uploading-files) |
| `record_pause` | `recording_id`, `paused` | `{ paused }`. No frame is kept while paused |
| `record_stop` | `recording_id` | Like `record_pull`, with the last bytes and `done: true`; the screencast ends |
| `live_frame` | `after?` (the last `seq` the caller has), `wait_ms?` (100-2000, default 800), `max_width?` (320-1920, default 1920), `quality?` (10-100, default 85), `tab_id?` | `{ seq, mime: "image/jpeg", data, width, height, captured_at }`: the first frame of the tab's screencast newer than `after`, waiting up to `wait_ms` (a still page is captured then); `{ seq, unchanged: true }` when nothing new could be had, `{ seq, withheld: true }` while a sensitive value is typed (#1300). Not masked, like a plain screenshot, and refused like one while a secret is asked for. Inline only: never an artifact, never `?async=true`, no operation event, and the operation is forgotten once answered. Runs beside the session's other actions. Needs an agent that names the `live_frame` capability (`unsupported` otherwise) |
| `downloads_poll` | `since`? | `{ downloads: [...], cursor, unattributed_total }`: the session's own downloads; see [downloads](#downloads) |
| `download_url` | `url` (http or https) | `{ download_id }`. Starts a download with the profile's cookies; bound by the session's [allowed sites](#allowed-sites) |
| `download_cancel` | `download_id` | `{ download_id, state }` |
| `download_release` | `download_id` | `{ download_id, released: true, file_removed }`. Removes the file from the node and the entry from Chrome's list |
| `download_pull` | `download_id` | `{ transfer_id, size, sha256, name, mime_hint, origin_domain? }`. The host agent moves a finished download to a transfer and removes it from the node: see [Pulling a download off the node](#pulling-a-download-off-the-node) |

### Full powers (#366)

Hexactra is a human emulator for its owner (VISION §27): an agent may do anything a person at the machine could do.
- **In the page:** the extension executes `evaluate` and the positional actions through `chrome.debugger`. Pages receive trusted events (`isTrusted: true`). No CDP domain is `enable`d (the one exception is the `chooser` mechanism of [`upload_file`](#uploading-files), for one action on one tab), and Chrome runs with `--silent-debugger-extension-api`, so there is no debugging bar.
- **On the desktop:** the host agent runs the `desktop_*` actions itself, on its X11 display, with `xdotool` (arguments are passed directly, never through a shell). It captures the screen with ImageMagick `import`, or `xwd` + `convert`. `hexactra agent install` and `update` install both. A node without them fails the action and names the package to install. Desktop actions are serialised per node: one pointer, one keyboard.

Policy enforced before an action is queued:

- `navigate` and `new_tab` open any URL a person could type (`http(s)`, `file:`, `chrome:`, `data:`, `about:`, extension pages). Only `javascript:` is refused: use `evaluate`.
- Selectors are limited to 2,000 characters, typed text to 100,000, scripts to 200,000, and coordinates to 0–100,000.
- Logs record the action `type` only, never URLs, selectors or typed text.
- A `type` action with `"sensitive": true` (CLI: `type --sensitive`) still sends its text to the host, but the operation view reports it as `[secret]`; use it for passwords the caller already holds.

### Masked screenshots

A screenshot kept for a run's trace must not show a password, a one-time code, a card number or an account number in the clear (#539). With `"mask": true` (CLI: `screenshot --mask`), the extension covers them **in the page, before the capture**, so no unmasked image exists on the node, in the fabric or in object storage:

- It adds one fixed-position container (`pointer-events: none`, highest z-index) holding one opaque `#111` box per region (no blur: a blur can be reversed), waits one animation frame, captures, and removes the container in all cases, also when the capture fails.
- Covered: `input[type=password]`; inputs with `autocomplete` `one-time-code`, `cc-number`, `cc-csc`, `cc-exp*`, `current-password` or `new-password`; inputs whose `name`, `id` or `aria-label` matches `otp|passcode|cvv|cvc|ssn|routing|account.?number|card.?number`; any other text field whose value, and any visible text, matching a pattern of `packages/contracts/sensitive-patterns.json` (the table the console masks run traces with: tokens, URL queries, emails, IBANs, card numbers with the Luhn check, SSNs, routing numbers with the ABA check, account numbers, phone numbers, long digit runs). Text is covered character-exact (only the number, not its paragraph); a label in one table cell is context for the number in the next.
- Same-origin frames are masked inside. A cross-origin frame or a plugin (a PDF viewer) that is part of the page is covered by one box.
- Only regions in the viewport are counted. The result's `masked` is the number of boxes; past 500 the whole viewport is covered and `masked` is 500.
- **Not masked:** text inside images, canvases and videos (there is no OCR). A canvas over half the viewport is covered whole; a smaller one is captured as is.
- **Fail closed:** if the page cannot be masked (a page the extension cannot script, such as `chrome://` pages; a cross-origin frame or plugin that fills the viewport; the pattern file missing), the action fails with an error starting `mask_unavailable` and returns no image. It never falls back to an unmasked picture.
- `marks` and `mask` together are allowed: both are drawn and both removed, and the marks' labels are masked as well. Trace captures use `mask` without `marks`; the screenshots the model sees are not masked. `desktop_screenshot` has no page and no `mask`.
- The handoff rule is unchanged: a masked plain screenshot is taken while a handoff waits, except while it asks for a secret.

### Run recordings

A run the owner opted into **Record video** (epic #755, `docs/decisions/run-recordings.md`) is recorded with the `record_*` actions. The recording is **the one unmasked capture**: it is never a trace image, and the console keeps it owner-only and out of every export.

- **Nothing is withheld** (#882): every frame is kept, also while a `sensitive` `type` or `type_keys` runs (a handoff secret, a provider's value) and while a password or card field has focus. Frames are left out only while the recording is paused and by the rate limit.
- **Handoffs and takeover:** every `record_*` action passes, also while a secret is asked for or typed (unlike a screenshot).
- **Format:** a pull's bytes are whole records of a small framed stream (`HXR1` header with the frame size and codec, then one record per encoded frame with its key-frame flag and time). The chunks, in `seq` order, are one stream; the console muxes it into a seekable WebM (`apps/chrome-extension/src/recording-format.ts`).
- **Rate:** frames only arrive when the page repaints, at most 10 a second; the latest frame of a burst is kept. A key frame at least every 2 seconds.

### Downloads

The browser extension sees every download in Chrome and gives it to a session only when it is certain whose it is (E57.10, #1144; decision record [agent-files.md](decisions/agent-files.md), sections 1 to 5 and 12). An attributed download is written on the node to `Hexactra/<session id>/<download id>/<name>` under the profile's download directory. The bytes never pass through the extension or an operation result: the host agent moves them to a [transfer](#transfers) ([`download_pull`](#pulling-a-download-off-the-node), #1145).

**The attribution ladder** (the first certain rule wins; `rule` on a download says which):

| `rule` | The download is the session's when |
|---|---|
| `agent_started` | the session's own `download_url` started it |
| `request_tab` | the response was seen on tabs that all belong to that session, and on no other tab |
| `page_origin` | it is a `blob:` or `data:` download (a `blob:` URL's origin, a `data:` URL's referrer), and every tab that shows that origin, as its page, in any of its frames, or either of them in the last 15 s, belongs to that one session; a tab nobody owns counts as somebody else (#1157) |

- A download no rule gives to exactly one session is **unattributed**: it is reported to no session, not routed and never ingested. On an unattended node it is cancelled and erased; in a person's own Chrome (attended) it is left entirely alone. The sessions it may have been (the evidence pointed at their tabs, among others) see their `unmatched` count go up (#1157).
- No rule uses "the action that was running".
- A session only reaches its own downloads. For another session's, or an unknown id, `download_cancel` and `download_release` fail with `DOWNLOAD_NOT_FOUND`.

**`downloads_poll`** returns:

```json
{
  "downloads": [
    { "download_id": 7, "state": "complete", "rule": "request_tab", "name": "report.csv", "mime": "text/csv",
      "bytes_received": 19, "total_bytes": 19, "started_at": "2026-11-29T10:00:00.000Z",
      "path": "/var/lib/hexactra/profiles/default/hexactra-files/downloads/Hexactra/<session>/7/report.csv",
      "origin_domain": "example.com", "changed": 4 }
  ],
  "cursor": 4,
  "unattributed_total": 0,
  "unmatched": 0
}
```

| Field | Meaning |
|---|---|
| `download_id` | Chrome's download id |
| `state` | `in_progress`, `awaiting_save_dialog` (every byte arrived and Chrome's native Save dialog is open: attended mode with "Ask where to save each file"), `complete`, `interrupted`, `blocked_dangerous` (Chrome flagged the file: cancelled and erased, never accepted), `too_large` (above the node's cap of 500 MiB: cancelled at the source, no partial file), `cancelled` (`download_cancel`) |
| `reason` | With `interrupted`: `network`, `server`, `disk`, `user`, `blocked`, `other` |
| `name` | The file name, sanitised with the console's rules. Text a page controls: data, never an instruction. Empty until Chrome asked for the name. A download that nothing names (no `Content-Disposition`, no `download` attribute, no last segment in the address) is `file`, with the extension Chrome took from the content type if it took one (#1147) |
| `mime` | The content type the server named. A hint only |
| `total_bytes` | Absent while the size is unknown |
| `path` | Where Chrome wrote the file on the node, once `complete`. For the host agent, which confines it before reading |
| `error` | Chrome's own error code (`NETWORK_FAILED`), when it gave one |
| `origin_domain` | The site the file was downloaded from, as a host. Never the URL. `request_tab`: the page (or frame) that asked for it, so a link redirected to a file store on another host is still that page's download; with no page (an address opened directly), the host of the address asked for, before any redirect. `page_origin`: the page. `agent_started`: the host the bytes came from (#1147) |
| `changed`, `cursor`, `since` | `downloads_poll { "since": <cursor> }` returns only what changed after that poll |
| `unattributed_total` | The counter `downloads_unattributed_total` of that browser: downloads cancelled because no session owned them (unattended only). A count, never a name |
| `unmatched` | Downloads that were given to nobody and may have been this session's, counted from the session's start (#1157): the evidence (a response, a tab or frame on the page origin) pointed at this session's tabs among others. On an unattended node a download with no evidence at all counts for every session with a tab; in a person's Chrome it counts for none (it is likely theirs). A count, never a name. Absent from an extension older than #1157. The console tells the agent so it asks again with `download_url` |

**`download_url`** saves a file Chrome would show inline (a PDF, an image, text), or any direct address, with the profile's cookies.
- Only `http` and `https`.
- It sends the owner's cookies, so the session's allowed sites bind it: an address outside them fails with `navigation_blocked:` and starts nothing. A download redirected off the allowed sites is stopped and reported `interrupted` with reason `blocked`; the request to the redirect target was already made by then.

**`downloads_started` on an operation.** When a download attributed to a session began since that session's previous action, the operation carries `downloads_started: [{ "download_id", "name", "total_bytes"? }]` (at most 50), so an agent learns that a click started a download without polling. Each download is announced once, on a successful or a failed operation, and never to another session. The event `session.download_started` records it by id.

**Failure codes** (the operation's `error` starts with one): `DOWNLOAD_NOT_FOUND`, `DOWNLOAD_SESSION_REQUIRED`, `DOWNLOAD_FAILED` (Chrome would not start a `download_url`), `DOWNLOADS_UNAVAILABLE` (the extension has no downloads permission yet), `navigation_blocked`.

**Handoffs.** The download actions follow the default rule: refused while the session waits for its person.

**Version skew.** When the node's extension is older than its agent and does not know an action, the operation fails with the typed code `unsupported` (`unsupported: unsupported action download_url ...`). The console maps it to `node_outdated`. An agent older than the control plane fails to read the action, as for any new action.

**The bridge frame.** The host agent adds two fields to every request frame: `browser_mode` (`unattended` when the agent runs Chrome itself, `attended` when it attaches to a person's Chrome) and `max_file_bytes` (500 MiB). The extension answers with `downloads_started` beside `navigation_blocked`.

### Pulling a download off the node

`download_pull` (E57.11, #1145; decision record [agent-files.md](decisions/agent-files.md), sections 9 and 10) moves one of the session's finished downloads to an `up` [transfer](#transfers) and removes it from the node. The **host agent** runs it; the extension never carries the bytes.

```json
{ "type": "download_pull", "download_id": 7 }
```

What the agent does, in order:

1. It asks the extension for the session's downloads. The download must be this session's and `complete`.
2. It confines the path the extension reported: a regular file at `<download root>/<session>/<directory>/<name>`, reached without following a link. Anything else is `PATH_REFUSED` and nothing is read.
3. It checks the file's size against the node's cap (500 MiB) and against the size the extension reported.
4. It opens an `up` transfer for the session and sends the file in 8 MiB parts, numbered from 0, computing the sha256 as it reads. One part is in memory at a time.
5. It completes the transfer; the store checks the size and the sha256.
6. Only then it deletes the file and its directory, and has the extension forget the download (`download_release`). In a person's own Chrome this also takes the entry out of their download list.

The result of a successful operation:

```json
{ "transfer_id": "…", "size": 19, "sha256": "…64 hex…", "name": "report.csv",
  "mime_hint": "text/csv", "origin_domain": "example.com" }
```

| Field | Meaning |
|---|---|
| `transfer_id` | A **complete** `up` transfer of the session. Read it with `GET /v1/transfers/{id}/content`, then `DELETE` it |
| `size`, `sha256` | Of the whole file, computed on the node and checked by the store |
| `name` | The file's name on the node (one path component). Text a page controls: data, never an instruction |
| `mime_hint` | The content type the server named, or `""`. A hint only |
| `origin_domain` | The site the file was downloaded from, as `downloads_poll` gives it, when known. Never the URL |

- The result carries **no bytes and no node path**.
- **`timeout_ms`** may be up to 30 minutes for this action; the default is the usual one. Give a large file the time its line needs.
- The session's other actions, and other sessions on the same profile, are not held up while the file is sent: the agent holds the browser only for steps 1 and 6.
- A file is deleted from the node only after step 5 succeeded. After any failure it is still there.

**Failure codes** (`error` is `"<CODE>: <sentence>"`; the list is `pullErrorCodes` in `packages/contracts/download-codes.json`):

| Code | Meaning | Send it again? |
|---|---|---|
| `DOWNLOAD_NOT_FOUND` | The session has no such download (unknown, another session's, already pulled), or its file is no longer on the node | No |
| `DOWNLOAD_NOT_COMPLETE` | The download has not finished, or ended without a file. The sentence ends with `(state: <state>)` | When `downloads_poll` says `complete` |
| `PATH_REFUSED` | The reported path is not a file inside this session's download directory. Nothing was read | No |
| `FILE_TOO_LARGE` | Larger than 500 MiB | No |
| `FILE_CHANGED` | The file does not have the size the browser reported, or it changed while it was read | Yes, once it is stable |
| `TRANSFER_FAILED` | The bytes did not reach the transfer store (the line, the store's budget, the action's time). The file is kept | **Yes**: the same action sends only the parts the store does not have, or starts over when the store gave the transfer up |
| `NODE_DISK_FULL` | Chrome interrupted the download because the node's disk refused the file (`interrupted`, reason `disk`) | No |
| `unsupported` | The node is older than the action: see [Version skew](#version-skew) | After `hexactra agent update` |

A browser that cannot be asked (not connected, no reply before the deadline) fails the operation with the usual uncoded sentence.

- **A session's end** aborts the transfers its pulls left open, and the node deletes the session's leftover downloads ([Session events](#session-events)). A complete transfer is the caller's to delete.
- **Handoffs.** `download_pull` follows the default rule: refused while the session waits for its person.
- **Tracing and metrics.** The agent's span `download.pull` carries `size_bucket`, `outcome` (`ok`, a code, or `browser`) and `resumed`; see [Tracing and metrics](#tracing-and-metrics-opentelemetry).

### Saving the page as a PDF

`print_pdf` (E57.14, #1148; decision record [agent-files.md](decisions/agent-files.md), section 13) saves what a tab shows as a PDF file. The **extension** answers it.

```json
{ "type": "print_pdf", "landscape": false, "background": true, "tab_id": 12 }
```

- `landscape` (absent: upright pages) and `background` (absent: backgrounds are printed) are the only options. Without `tab_id` it is the tab the session acts on.
- The extension sends one debugger command, `Page.printToPDF`. It is a plain command: no CDP domain is enabled for it and it raises no event.
- **The PDF is never returned.** The extension hands it to Chrome as a download of the session (`chrome.downloads.download`, attribution rule `agent_started`), so it is written to `Hexactra/<session>/<download id>/<name>` like any download and leaves the node through [`download_pull`](#pulling-a-download-off-the-node). The bytes pass through the extension's memory, never through a control message.
- Result: `{ "download_id": n }`. The download is announced to the session in `downloads_started`, on this operation or on the session's next one (when Chrome creates the download a moment after the call returns). Follow it with `downloads_poll`.
- **The name** is the page's title made into one short component, with `.pdf` (`page.pdf` for a page without a usable title), and then sanitised by the file-name rules of every download. **`origin_domain`** is the host of the page.
- **Nothing is masked in the PDF.** It is not a trace image: it holds everything the page shows. The console keeps it in agent storage only ([console/docs/files.md](../console/docs/files.md)).
- A PDF larger than the session's file cap ends as `too_large`, as any download does. Seen on real Chromium: a PDF of 9 MiB is saved whole.
- Refused while the session waits for its person (`409 handoff_pending`), and while a secret a provider released is being typed (`409 conflict`): it is a picture of the page.
- Failure: `DOWNLOAD_FAILED` (Chrome could not print the page; Chrome's own words are not passed on), `DOWNLOAD_SESSION_REQUIRED`, `unsupported` ([Version skew](#version-skew)).
- `hexactra-mcp` does not expose it.

### The native Save dialog

Two things open the operating system's Save dialog: a person's Chrome that asks where to save each file (every download then waits behind it, `awaiting_save_dialog`), and a page that calls `showSaveFilePicker`. Only the node's desktop can answer either. Two actions do it (E57.14, #1148; decision record, section 8), both run by the **host agent**:

```json
{ "type": "save_dialog_accept" }
{ "type": "save_pull", "save_id": "0b0e7a52-6f0c-4d5e-9c53-1f2a3b4c5d6e" }
```

**`save_dialog_accept` has no field.** It names no path and no file name: the agent builds both. What the agent does:

1. It asks the extension what a Save dialog could be waiting for (`save_dialog_state`, an action only the agent sends): the session's downloads that have every byte and no file yet, and how many downloads in that shape are **not** the session's.
2. Under the node's desktop mutex it looks for the dialog: a window of type `_NET_WM_WINDOW_TYPE_DIALOG` whose `_NET_WM_PID` is the Chrome process of the session's profile and whose `WM_TRANSIENT_FOR` is a window of that process. Never a title. With none, or more than one, it answers `NO_SAVE_DIALOG` and types nothing.
3. A download that is not the session's waits behind a dialog (the person's own, or another session's): `NO_SAVE_DIALOG`. The agent cannot tell whose dialog it is, so it answers none.
4. **A download of the session waits:** the dialog already points at the routed path. The agent presses Enter and types nothing. Result `{ "kind": "download", "download_ids": [7] }`; the download then completes and is pulled as usual. A dialog that does not close is left open (closing it would cancel the download).
5. **Otherwise it is a page's dialog** (`showSaveFilePicker`). The agent selects the dialog's name field, reads the name it proposes, makes it one safe path component (`file` when there is none), creates `<staging>/<session>/native-<save id>/` and types that directory and the name, then Enter. A name that is not plain ASCII is typed as `file` with its extension (`xdotool` types only the keys a keyboard has reliably); the result and `save_pull` still name the file as the dialog proposed it. Result `{ "kind": "file", "save_id": "…", "name": "export.csv" }`. A dialog that does not close is closed with Escape and the directory is removed.

- Keys are sent with `xdotool` and an argument vector, never a shell, and only while the dialog holds the keyboard focus.
- The proposed name is read from the X PRIMARY selection after Ctrl+A in the name field, and only when the toolkit that drew this dialog owns it. The clipboard is never touched, and a selection anything else owns is never read.
- **Whatever name a page suggests, the typed path is directly inside the directory the agent made.** Chrome shows a hostile suggestion already defused (`../../x` arrives as `_.._x`); the agent sanitises it again (the last component, no control characters, no leading `.` or `~`, at most 200 bytes).
- **Allowed sites do not refuse it**, unlike the `desktop_*` actions: the step can act only on a dialog of the session's own Chrome.
- The directory is in the session's **staging** directory, not under the download root: Chrome's Save picker refuses to write inside the browser's profile, `~/.cache`, `~/.config` and `~/.local/share`, exactly as its Open picker refuses to read there ([nodes.md](nodes.md), "Agent files on a node"). On a node whose staging directory is in one of those places the agent closes the dialog and answers `NO_SAVE_DIALOG`.
- A pending handoff refuses it (`409 handoff_pending`).

**`save_pull`** moves the file the page wrote off the node, as `download_pull` moves a download: the same `up` transfer in 8 MiB parts, the same result (`transfer_id`, `size`, `sha256`, `name`, `mime_hint: ""`, no `origin_domain`), the same 30 minute `timeout_ms`, the same resume after `TRANSFER_FAILED`. The file is whatever single regular file the directory holds, reached without following a link; `name` is the name the dialog proposed, sanitised. After a success the directory is gone and a second `save_pull` answers `SAVE_NOT_FOUND`. A file never pulled goes with the session's staging directory when the session ends.

**Failure codes** (`saveErrorCodes` in `packages/contracts/download-codes.json`; `save_pull` also answers `PATH_REFUSED`, `FILE_TOO_LARGE`, `FILE_CHANGED` and `TRANSFER_FAILED` as `download_pull` does):

| Code | Meaning | Send it again? |
|---|---|---|
| `NO_SAVE_DIALOG` | No Save dialog of this session's Chrome is on the node's desktop, or it cannot be told to be the session's, or it did not take the answer. Nothing was typed into anything else | When a dialog is open |
| `SAVE_NOT_WRITTEN` | `save_pull`: the page has not finished writing: no file yet, an empty file, or Chrome's `.crswap` file beside it | **Yes** |
| `SAVE_NOT_FOUND` | `save_pull`: the session has no such saved file (unknown id, another session's, already pulled, or the session's files are gone) | No |
| `NODE_DISK_FULL` | `save_dialog_accept`: the node's disk is under its floor; the dialog was left open | No |
| `unsupported` | The node is older than the action: see [Version skew](#version-skew) | After `hexactra agent update` |

- Neither result holds a node path or a byte.
- `hexactra-mcp` does not expose them.

### Uploading files

`upload_file` (E57.15, #1149; decision record [agent-files.md](decisions/agent-files.md), sections 7 and 8) puts one to ten files into a page's file field, the way a person's pick does. The control message carries **handles and metadata only, never bytes and never a path**.

```json
{ "type": "upload_file",
  "target": { "selector": "#cv" },
  "files": [{ "transfer_id": "…", "name": "cv.pdf", "size": 48213, "sha256": "…64 hex…" }],
  "tab_id": 12 }
```

- **`target`** is the file field, or the button or drop zone that takes the file: `{ "selector": … }` (a deep selector `host >>> inner` enters open shadow roots and same-origin frames), or `{ "x": …, "y": … }`, a point of the viewport in CSS pixels (what a mark resolves to).
- **`files`**: each is a complete `down` [transfer](#transfers) of **this** session. The control plane checks that before it queues the action, and the node checks it again; a session cannot use another session's transfer. `name` is what the site reads; it is sanitised again on the node (the last path component, no control characters, at most 255 bytes) and two files of one upload cannot have the same name. `size` is at most 500 MiB.
- **`timeout_ms`** may be up to 30 minutes for this action (the node first fetches the files); the default is the usual one.

What the node does:

1. **Stage.** The host agent fetches each transfer into `<staging>/<session>/<upload id>/<name>` (0600 in 0700 directories, [nodes.md](nodes.md), "Agent files on a node") and checks its size and sha256. A difference refuses the whole upload before the browser hears of it. The profile's browser is not held up while the files are fetched.
2. **Set.** The extension puts the staged files on the target and reads the field back. The result names how:

   | `mechanism` | When | How |
   |---|---|---|
   | `input` | The target is, or controls, an `<input type=file>` (itself, its label, a button that wraps or names it, the single file input of the same form or shadow root) | `DOM.setFileInputFiles`; no click |
   | `chooser` | No input can be resolved (a script makes one, a styled button) | A trusted click with Chrome's file chooser interception on; the chooser the page opens is answered. No native dialog. The `Page` CDP domain is enabled on that tab for this one action only |
   | `drop` | The click opened no chooser | A trusted file drag onto the target, only when the page accepts the drag |
   | `native_chooser` | The extension has no access to file URLs, or the page called `showOpenFilePicker` | A trusted click opens the node's native file dialog; the host agent checks that the dialog is this session's Chrome's and types the staged path with `xdotool` (an argument vector). One file per upload |

3. **Clean up.** A failed upload leaves nothing on the node. Files the page took stay staged until the session ends, then go with the session's staging directory: Chrome does not copy a picked file, the page reads it from disk when its site sends it (for a form, at submit).

Result: `{ "set": n, "mechanism": …, "field_accepts"?: ".pdf,image/*", "verified": bool }`. `field_accepts` is the field's `accept` attribute, so a caller can tell a file the site will not take. `verified` is `false` only when there was nothing to read back (a `showOpenFilePicker` page: the dialog took the path and closed).

A failure is `state: failed` with `error: "<CODE>: <sentence>"`. The codes are a closed list; the sentence never holds page text, a file name or a path:

| Code | Meaning |
|---|---|
| `NO_FILE_FIELD` | The target is not, and does not lead to, anything that takes a file |
| `FIELD_SINGLE` | More than one file for a field (or a dialog) that takes one. Nothing was set |
| `FIELD_DISABLED` | The file field is disabled |
| `FILES_NOT_SET` | The field does not hold the files after they were set |
| `FILE_ACCESS_OFF` | The extension has no access to file URLs and no native dialog could be used: switch on "Allow access to file URLs" for the extension |
| `CHOOSER_NOT_FOUND` | No native file dialog of this session's Chrome was found, or it is one the agent cannot answer. Also: a `showOpenFilePicker` page on a node whose staging directory is one Chrome's own picker refuses (inside the browser's profile, the cache, `~/.config` or `~/.local/share`). A node stages outside all of them (#1174), so this is a guard for an unusual setup; see the decision record, section 10 |
| `TRANSFER_FAILED` | A file could not be fetched: unknown, another session's, not complete, or a broken read |
| `FILE_CORRUPT` | The fetched bytes do not have the declared size or sha256. Nothing was set |
| `NODE_DISK_FULL` | The node's disk is under its floor |
| `unsupported` | The node is older than the action: see [Version skew](#version-skew) |

- A pending handoff refuses it like any action that changes the page (`409 handoff_pending`); a session's allowed sites do not: the agent's own dialog step can act only on that session's Chrome.
- Logs and spans hold the action kind, counts and sizes: never a name, a path or a byte.
- `hexactra-mcp` does not expose it.

### Version skew

A node may be older than an action. The answer is typed, so a client can tell the owner to update the node (`hexactra agent update`):

- **An older host agent** could not even read a newer action. An agent names the newer actions it runs on every poll (`caps=upload_file,download_pull,print_pdf,save_dialog`; `save_dialog` covers `save_dialog_accept` and `save_pull`); the control plane never hands an action that needs a capability to an agent that did not name it. The operation fails at once: `error: "unsupported: this node's agent is older than the upload_file action; …"`.
- **An older extension** answers the agent `unsupported action …`, which the agent reports as `unsupported: this node's browser extension is older than …`.

## Artifacts

Screenshots do not travel inside operation results. The control plane keeps the image and returns a short-lived handle; large data moves by handle, not in control messages.

- **Fetch:** `GET /v1/artifacts/{id}` (client token) returns the bytes with their `Content-Type` and `Cache-Control: no-store`.
- **Lifetime:** handles last 15 minutes. The control plane keeps at most 256 MiB, dropping the oldest first. After that, or after a restart, the handle returns `404`. Artifacts are never written to disk.
- **Migration flag:** send `"inline_artifacts": true` in the action body, or `?inline_artifacts=true`, to also get the base64 `data` as before.
- **CLI and MCP** fetch the bytes by handle, so `hexactra-fabric screenshot -o file.jpg` and `browser_screenshot` work unchanged.

## Transfers

A file moves between a node and the console by handle, in parts, in both directions (E57.7, #1141; decision record [agent-files.md](decisions/agent-files.md), section 9). A control message carries the handle and metadata, never bytes. Screenshots and recording parts keep using [artifacts](#artifacts).

- **Direction.** `up` is node to console (a finished download leaving the node): the host sends the parts and completes, a client reads the content. `down` is console to node (a file to upload to a website): a client sends and completes, the host reads. Each side has one role per direction; the other is `409 transfer_wrong_direction`.
- **Parts.** A part is 8 MiB (`part_size` in every answer); the last one is what is left. Parts are numbered from 0, part `n` starts at `n × part_size`, and they may arrive in any order. A file of 500 MiB is 63 parts.
- **Idempotent by number.** A part sent again with the same bytes succeeds; with different bytes it is `409 transfer_part_conflict` and the stored part is kept. A body shorter than the part is `400 transfer_part_invalid` and the part can be sent again. `received_parts` in the transfer's state lists what arrived, to resume a broken send.
- **Complete.** `complete` needs every part (`409 transfer_incomplete` names the missing ones). The control plane hashes the spooled bytes itself and returns that `sha256`; when one was given at creation or at `complete` and it differs, the transfer is aborted: `422 transfer_sha256_mismatch`.
- **Content.** Readable only once complete (`409 transfer_not_complete` before). `Range: bytes=a-`, `bytes=a-b` or `bytes=-n` answers `206` with `Content-Range`, so a broken read resumes where it stopped; a range past the end is `416 range_not_satisfiable`. The answer is `application/octet-stream` with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
- **Limits.** One transfer: 500 MiB plus one part (`413 transfer_too_large`). All live transfers together, by declared size: 4 GiB (`507 transfer_budget_exceeded`). The live transfers of one session together: half of that, and never less than one transfer of the largest size (`507 transfer_budget_exceeded` too, with a message that names the session's share), so one session cannot take the whole store from the others (#1157). Neither refusal stores anything. Bytes beyond the declared size abort the transfer and remove its file: `413 transfer_size_exceeded`. A full disk aborts it too: `507 transfer_store_full`.
- **Lifetime.** 60 minutes from creation, in any state; a janitor then removes the transfer and its file, and the handle answers `404`. **Delete a transfer as soon as its bytes are stored elsewhere**: until then it counts against the budget. An aborted transfer has no bytes and counts for nothing; its record stays until it expires, with `state: "aborted"` and `abort_reason`.
- **Who may reach a transfer.**
  - A host: only a transfer of a session on that host, with its own credential, on its own routes. It opens `up` transfers only.
  - A client: only with the `owner_id` of the session's owner (in the create body, then as the `owner_id` query parameter; absent for a session without an owner). Creating with another owner is `403`.
  - Anything else (another host's or owner's transfer, an unknown or expired one) is `404 not_found`.
  - A session that ended takes no new transfer (`409`); transfers it already has live until they expire or are deleted.
  - The handle is a capability for that one transfer. The spool path is built from the transfer's own id, never from anything a caller sends.
- **On disk, never in memory.** Each transfer is one file in the transfer directory (mode `0700`, files `0600`), written with positional writes as the bytes arrive and streamed back in small chunks. Moving 500 MiB each way grows the control plane's memory by a few MiB (`crates/hexactra-control/tests/transfers_large.rs`).
- **Not durable.** Transfers do not survive a restart: at start every spool file in the directory is removed, and callers retry. Only files named `<id>.transfer` are removed.
- **Published surface.** The console's nginx forwards only the host routes, with `client_max_body_size 9m` and request and response buffering off ([vps-stack runbook](../console/docs/runbooks/vps-stack.md)). The client routes stay on the private network.

| Setting | Flag and variable | Default |
|---|---|---|
| `transfer_dir` | `--transfer-dir`, `HEXACTRA_TRANSFER_DIR` | `transfers` beside the state database (`/data/transfers` in the container) |
| `transfer_max_bytes` | `--transfer-max-bytes`, `HEXACTRA_TRANSFER_MAX_BYTES` | 532676608 (500 MiB + 8 MiB) |
| `transfer_total_bytes` | `--transfer-total-bytes`, `HEXACTRA_TRANSFER_TOTAL_BYTES` | 4294967296 (4 GiB) |
| `transfer_ttl` | `--transfer-ttl-s`, `HEXACTRA_TRANSFER_TTL_S` | 3600 seconds |

The transfer directory needs room for `transfer_total_bytes`.

## Operation states

`queued` → `dispatched` → `succeeded` | `failed`, or `timed_out` (no result in time; the error says whether the action may have run) or `cancelled` (the session ended first).

## Human handoff

When an agent meets something only its owner can do (a one-time code sent to them, a passkey, a password it was not given, a CAPTCHA puzzle it cannot pass, or a purchase the task asks to confirm), it opens a **handoff**. The session pauses: actions return `409 handoff_pending` until a person answers or the handoff expires. The one exception is a plain `screenshot` (without `marks`) or a `desktop_screenshot`: it is still taken, so the person can see the page they are asked about, except while the handoff asks for a secret. The same holds while a person has taken over the desktop.

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /v1/sessions/{id}/handoffs` | API token | Open a handoff. Returns `{ handoff, response_token, respond_path }` |
| `GET /v1/handoffs?pending=true&session_id=` | API token | List handoffs |
| `GET /v1/handoffs/{id}?wait_ms=` | API token | Read one, waiting up to 120 s for it to resolve |
| `POST /v1/handoffs/{id}/claim` | Operator or service token | **Deprecated.** Return a `secret` answer once, then erase it. Use a `type_secret` action instead |
| `POST /v1/handoffs/{id}/cancel` | API token | Cancel |
| `POST /v1/handoffs/{id}/respond` | API token **or** response token | Answer as JSON: `{ "outcome": "completed" \| "cancelled", "value"?, "values"?, "channel"?, "answered_by"?, "response_token"? }`. The token can also go in the `X-Hexactra-Response-Token` header |
| `GET /v1/handoffs/{id}/respond?token=` | response token | A minimal HTML page with the prompt and a form, for channels that can only send a link (email, SMS, chat) |

Create body:

```json
{
  "kind": "code",
  "prompt": "Enter the 6-digit code the airline sent to your phone",
  "input": "secret",
  "timeout_ms": 600000,
  "page": { "url": "https://example.test/login", "title": "Sign in" }
}
```

- `kind` is one of `captcha`, `code`, `passkey`, `login`, `confirmation` or `other`.
- `remember` (`credentials` and `secret` only): `{ "label": "Keep me signed in" }`, the site's option to remember the sign-in or the device, in its own words (1-80 characters). The answer's `remember` (`true` or `false`) is the person's choice and comes back in the response.
- `input` is one of:
  - `none`: the person acts in the browser and clicks "Done".
  - `takeover`: the person operates the browser themselves, then clicks "Done".
  - `text`: a free-text answer. Constraints: `max_length` (1 to 4096, default 4096), `pattern` (a regex of at most 200 characters the whole answer must match), `multiline` (`false` rejects newlines).
  - `secret`: an answer that is withheld from reads and payloads and typed into the page by the control plane, once ([below](#secrets-typed-by-the-fabric)). Constraint: `max_length`.
  - `credentials`: a sign-in in one answer. `value` is the username, returned like `text`; `secret` is the password, held and typed like a `secret` answer and never returned. Constraint: `max_length` (each).
  - `choice`: one of `choices`; the answer's `value` is the option id.
  - `multi_choice`: several of `choices`; the answer's `values` are option ids, unique, between `min_selections` (default 1) and `max_selections` (default: all).
  - `number`: a decimal string, returned in canonical form (`02.50` becomes `2.5`). Constraints: `min`, `max`, `step` (the answer is `min`, or 0, plus a multiple of it), `unit` (a label, at most 20 characters).
  - `confirm`: `value` is `approve` or `deny`. Optional `confirm_label` and `deny_label` (at most 40 characters each) and `risk` (`low` or `high`, default `high`). A `deny` is a completed answer, not a cancellation.
- `choices` (1 to 10) are strings or `{ "id", "label", "description"? }` objects; an id matches `[A-Za-z0-9_-]{1,64}`, a label is at most 100 characters and a description at most 200. A string is both the id and the label. Handoffs always return options as objects.
- `constraints` is an object; a constraint that does not apply to the `input` is a `400`, as are `choices` on other inputs and the confirm fields on anything but `confirm`.
- The timeout defaults to 10 minutes and can be set from 10 seconds to 24 hours.

Rules:

- The response token is 256 bits, stored only as a SHA-256 digest, and **single use**. It stops working once the handoff resolves, is cancelled or expires.
- A response token can only answer its own handoff. It cannot call any other route.
- `secret` values never appear in `GET` responses, logs or event payloads.
- Ending a session cancels its open handoff and erases any unused secret answer of the session.
- When the session's host registered a `viewer_url`, the handoff carries it. The answer page and webhook payloads then link to the remote browser, so a person can solve a CAPTCHA or approve a passkey there.
- The HTML page escapes all agent-provided text. It is served with a `default-src 'none'` CSP, `no-store`, `no-referrer` and `DENY` framing.

Statuses: `pending` → `completed` | `cancelled` | `expired`.

**Handoffs and the console's questions.** A handoff is the fabric half of a question: browser-bound, it pauses one session, and it is the only place a secret is typed (`type_secret`). The Hexactra Console adds a question broker on top: free-standing questions with no browser, an owner and audit trail per question, and channels (its Inbox on web, Android, CLI/TUI and MCP; notifications with quick-answer buttons; signed webhooks). The console mirrors each handoff it opens as a question and enforces its channel rules there: a secret is answered only on its signed-in page, a high-risk `confirm` only where the person is signed in, and the first answer wins. See [console/docs/questions.md](../console/docs/questions.md). The fabric itself accepts any valid answer from an API token or the handoff's response token.

An answered handoff carries `response`: `{ "outcome": "completed" | "cancelled", "value"?, "values"?, "value_withheld", "channel"?, "by", "answered_at" }`. `by` is `operator`, `service:<token name>`, `token` (the response-token holder), or the `answered_by` an operator or service caller sent (at most 128 characters, e.g. `user:42`); `answered_by` from a response-token answer is ignored. `cancelled` means the person declined. Handoffs saved before these fields existed read back with `outcome` taken from the status and `answered_at` from `resolved_at`.

### Secrets typed by the fabric

A `secret` answer (a one-time code, a password) is never returned to the caller that asked for it. The agent asks the control plane to type it:

```json
POST /v1/sessions/{session_id}/actions
{ "action": { "type": "type_secret", "handoff_id": "…", "selector": "#otp", "submit": true } }
```

- The control plane checks that the handoff belongs to this session, asked for a `secret`, and was answered. It then takes the value, once, and sends the host an ordinary `type` action carrying it. Only that host-bound command contains the value.
- The operation view (`GET /v1/operations/{id}`), events, webhooks, logs and traces show the `type_secret` action (handoff id and selector), never the value. The host's result is reported as for `type`.
- Errors: `404 not_found` (unknown handoff), `422 handoff_wrong_session` (the handoff belongs to another session), `422 handoff_not_secret`, and `409 secret_unavailable` (not answered yet, cancelled or expired, already used, or erased).
- Lifetime: the value is kept in memory only (never persisted) and erased, with its memory zeroed, when it is used, when the session ends, or 10 minutes after the person answered if nothing used it. A value taken by a `type_secret` that then times out before a host picks it up is dropped too; ask the person again.
- **Typed nothing, kept (#1178).** When the browser refuses the `type` before typing anything (no field matches the selector yet, as on a sign-in whose password page has not loaded), its error ends in `nothing was typed` and the value goes back to the handoff, with its original deadline, for one more `type_secret` (event `handoff.secret_returned`, with its `op_id`; never the value). Any other outcome (success, any other failure, a timeout, the end of the session) uses it up as before. An extension older than this rule never says `nothing was typed`, so nothing is given back.
- The MCP tool is `browser_type_secret { handoff_id, selector, clear?, submit? }`; `browser_request_human` with `input: "secret"` answers `{"status": "completed", "value_withheld": true, …}`. The CLI is `hexactra-fabric handoff type-secret <id> --selector <css> [--clear] [--submit]`; `handoff request --wait` and `handoff show` never print a secret.
- `POST /v1/handoffs/{id}/claim` still returns the value once, for operator and service tokens only, with a `Deprecation: true` header. It shares the single use: whichever of claim and `type_secret` comes first gets the value. The Hexactra Console, the SDK and the MCP server no longer call it; it will be removed in a later release.

### Secrets from a provider (E37)

A stored secret (a login's password, a one-time code) can also come from a **secrets provider** the session's owner registered, instead of from a person: the agent names *which* item and field, the control plane fetches the value, types it and wipes it. The model, logs, events, operation results, the state database and screenshots never hold it. Providers (Vault, the console's built-in store) plug into the `SecretsProvider` contract of `crates/hexactra-credential-resolver`.

**Sessions have an owner.** `POST /v1/sessions` takes an optional `owner_id` (the console's user id); `SessionView.owner_id` reports it. The three actions use the providers registered for that owner; a session without an owner, or an owner without a provider, fails with `no_provider`.

**Registering a provider** (client token; the console does this with a freshly minted token and removes it when the owner disconnects):

| Route | |
|---|---|
| `PUT /v1/secrets-providers/{owner_id}/{provider}` | Body `{ "kind": "vault" \| "console" \| "test", "base_url"?, "access_token"?, "expires_at"?, "settings"? }`. Replaces any earlier registration. Answers the registration without its token (`Cache-Control: no-store`). `400` for an invalid registration (a `vault` needs `base_url`, `access_token` and `expires_at`); `501 provider_kind_unsupported` for a kind this build does not implement (`console`, and `test` without the `test-provider` feature) |
| `DELETE /v1/secrets-providers/{owner_id}/{provider}` | Drops the registration and its token. Idempotent, `204` |
| `GET /v1/secrets-providers/{owner_id}` | `{ "providers": [...] }`, never a token |

**The Vault provider** (`kind: "vault"`, E37.2) talks to the owner's Vault over its agent credential API (`/api/agent/v1` under `base_url`, the Vault's `APP_URL`; `https`, or `http` on loopback): `secrets_lookup` is `GET /credentials?origin=` (exact matches first; a site-only match is listed, never fillable), `type_from_provider` is `POST /credentials/{id}/fill` for one field (`username` or `password`) with the page's origin and the purpose, and a card lookup is `GET /cards?origin=` and `type_card_field` is `POST /cards/{id}/fill` for one field with the merchant's top-level origin, the payment frame's origin when there is one, the amount, the currency and the purpose `purchase` (contract 1.1, E37.7), and `type_code_from_provider` is `POST /credentials/{id}/totp` fetched right before typing (a code with fewer than 5 seconds left is dropped and the next period's code is fetched). TLS verification is on, connect 3 s and total 10 s, redirects are never followed, nothing is cached and no body or header is logged. Vault's answers map to failure codes by status and its `code` only, never its `message`: `401` `unauthorized`; `403 AGENT_ACCESS_DISABLED` `disabled`; `403 ORIGIN_MISMATCH` `origin_mismatch` (never retried); a missing scope `refused: insufficient_scope`; `404` `not_found`; `429` `rate_limited` (a `Retry-After` of 5 s or less is waited out once); a network failure, a timeout or a `5xx` `unavailable`. The wire shapes follow Vault's `docs/agent-credential-api.md`, contract 1.2 (beta). The console hands over a short-lived `oat_` access token (never the refresh token) and replaces it before it expires; the control plane drops it at `expires_at`.

The token is Secret Material: kept in the control plane's memory only (never in the state database, never returned, never logged) and gone when `expires_at` passes or the process restarts; the console registers again with a fresh one.

**The actions** (answered by the control plane, not a host):

| `type` | Fields | Result |
|---|---|---|
| `secrets_lookup` | `kind`? (`login`, `identity`, `card`), `provider`?, `run_id`?, `client_label`?, `tab_id`? | `{ origin, provider, items: [{ id, name, username?, origins, match_kind: "exact" \| "site", has_code, updated_at?, fields?: [{ key, label, sensitive, usable_here }], card?: { brand?, last4?, exp_month?, exp_year?, grant?: { max_amount, currency, includes_security_code, expires_at? } } }] }`. `fields` is only for identity items, `card` only for cards (listed only for a merchant the owner granted). Never a value, never a length, never more than the last four digits |
| `type_from_provider` | `item_id`, `field`, `selector` or `point: { x, y }`, `purpose`? (`login`), `clear`?, `submit`?, `provider`?, `run_id`?, `client_label`?, `tab_id`? | `{ typed: true }`. Never the value, never its length |
| `type_code_from_provider` | `item_id`, `selector` or `point`, `clear`?, `submit`?, `provider`?, `run_id`?, `client_label`?, `tab_id`? | `{ typed: true, expires_at }` |
| `type_card_field` | `item_id`, `field` (`number`, `expiry`, `exp_month`, `exp_year`, `holder_name`, `postal_code`, `security_code`), `selector` or `point: { x, y }`, `amount` (decimal, at most two places), `currency` (ISO 4217, upper case), `clear`?, `provider`?, `run_id`?, `client_label`?, `tab_id`? | `{ typed: true, frame_origin? }`. Never the value. See [cards](#cards-e377) |
| `select_from_provider` | `item_id`, `field`, `selector`, `part`? (`day`, `month`, `year`, only for `date_of_birth`), `provider`?, `run_id`?, `client_label`?, `tab_id`? | `{ selected: true }`. Never the value, never which option |

How a value gets typed: the control plane reads the tab's top-level URL from the extension (`tabs`), so the model never names an origin; normalises it to `scheme://host[:port]` (`https`, or `http` on loopback); pins every later step to that tab; asks the provider, which binds the release to that exact origin; reads the origin again; and only then queues a `type` (or, for a `point`, `click_at` and `type_keys`) with `sensitive: true`, so the existing redaction path hands the real text to the host alone. That `type` or `type_keys` carries `expect_origin` (E37.10, below), and a login's password is first checked to be going into a password field (below). A `point` that lands in a frame of another origin is refused (`cross_origin_frame`); a `selector` acts on the top-level document. No screenshot is accepted (`409`) between the release and the end of typing. During a takeover, or while a handoff is pending, the actions are refused like any other (`409 takeover_active`, `409 handoff_pending`).

**The origin guard at the browser (E37.10).** The window between the control plane's last origin read and the browser typing is closed by the browser itself. The `type` and `type_keys` actions have an optional `expect_origin` (`scheme://host[:port]`, no path or query; validated, `400` otherwise). The control plane sets it, for every typing of a provider action (`type_from_provider`, `type_code_from_provider`, `type_card_field`), to the top-level origin it just verified. The extension compares it with the tab's top-level origin at the moment of typing and, when they differ, types **nothing** and fails with `origin_mismatch: ...` (no URL in the message: it can carry a token), which the control plane reports as `origin_mismatch` like any other mismatch. For `type` the check is made twice: on the tab record and again inside the page, in the same synchronous step that sets the value, so a navigation cannot fall in between. For `type_keys` (keystrokes go to whatever has focus) the tab is checked before the first key and again before each following key, so a page that navigates part-way stops the typing; the keys already sent went to the page that was verified. For a `point` inside a payment frame `expect_origin` is the **merchant's top-level origin** (the frame's origin is read and compared by the control plane as before: the check does not look inside frames). A client may send `expect_origin` on its own `type`; without it there is no check, and a host or extension that predates the field ignores it (the control plane's own second origin read still applies).

**The element a password goes into (E37.10).** A saved login's `password` is typed only into a password field. Before the provider is asked, and again right before typing, the control plane runs a read-only probe in the page (an internal `evaluate`; it answers only `{ found, password }` and the answer is discarded) on the `selector`, or on the element at the `point` (descending into same-origin frames). The target is a password field when it is an `input` of type `password`, **or** a text input the page presents as one: one that was a `password` input when the login was looked up (the lookup of a login notes the page's password inputs, so a "show password" toggle that later flips the input to `text` does not hide it), or whose `autocomplete` is `current-password` or `new-password`. Anything else (a plain text box, a textarea, a `contenteditable`, a `select`, a non-input) fails with `target_not_password`, nothing is fetched from the provider and nothing is typed; no element is `typing_failed`. The check is for the `password` field of a login only: a username, a code, an identity detail or a card field goes where the model names. The probe reads the page's own attributes, so a page that lies about its inputs defeats it: the page is on the exact saved origin the owner chose, and sees whatever is typed into it anyway.

### Saving a login the owner typed (E37.4b)

A sign-in the owner typed by hand can be offered to their provider afterwards, with the fabric as the only holder of the password.

* **`offer_save`** (`POST /v1/sessions/{id}/handoffs`, `credentials` only, default `false`; `400` for any other input): the control plane keeps a **zeroizing copy** of the password after a `type_secret` action types it. The copy is not the handoff's answer (that is single use as before) and is never returned, persisted, logged or put in an event. It lives until it is used, until **10 minutes after the person answered** (the same lifetime as an unused secret), or until the process restarts, and it **survives the end of the session** (a run usually ends before its owner decides). Without `offer_save` the password is gone once typed.
* **`POST /v1/secrets-providers/{owner_id}/{provider}/save-login`** (client token), body `{ "handoff_id", "name", "origin", "run_id"?, "client_label"? }`: the handoff must be the owner's own (the owner of its session), created with `offer_save`, answered and typed. `name` is 1-200 characters on one line; `origin` is the sign-in page's origin as the caller read it from the browser (`https`, or `http` on loopback: the provider binds the login to exactly it). The control plane sends the copy to the provider's create route (the Vault provider: `POST /api/agent/v1/credentials` with `purpose: "save_login"`, the username the person gave, the origin and the password; agent contract 1.3, scope `vault:items_write`) and answers `{ "saved": true, "item_id" }` with `Cache-Control: no-store`: **never the password**. The audit event is `secrets.release` with purpose `save_login`, field `password` and outcome `saved` or the failure code, never the password or the username.
* **One save at a time, success wipes it.** The copy is taken while the call runs, so a second call finds nothing; a taken name, an unreachable provider, a refused token or a switched-off provider **put it back**, so the owner can try again until it expires.
* **Errors** (`{ "error": "<code>", "message" }`): `400 invalid_request`; `404 not_found` (not the owner's handoff, not created with `offer_save`) or `no_provider`; `409 name_taken` (the owner already has a secret with that name), `409 secret_unavailable` (the copy is gone: saved, expired, erased, restarted, or being saved by another call: too late); `422 unsupported` (the provider cannot save: the built-in store), `422 refused` (a missing scope, a Vault older than contract 1.3, any other refusal), `422 disabled`; `429 rate_limited`; `502 unauthorized` (reconnect) and `502 unavailable`; `timed_out` after 20 s. A Vault older than 1.3 answers `400` for the unknown purpose, which reads as `refused`.

### Cards (E37.7)

`type_card_field` types one field of a saved card. A card works on any site, so the fabric is stricter than for a login and relies on the owner's **merchant grant** in the provider (Vault, contract 1.1):

* The page's top-level origin must be `https` (`insecure_origin` otherwise); nothing is fetched first.
* The fabric reads the merchant (the tab's top-level origin) itself. The caller never names an origin, and `type_from_provider` refuses the purpose `purchase`.
* A `selector` acts on the top-level document and may not name a frame. A `point` may land inside an embedded frame (a payment processor's iframe): the field is typed with a click and keystrokes at screen coordinates, so no script runs in the frame, and the frame's origin is read from the frame element's source and sent to the provider as the frame origin (the grant lists the frames it accepts) and reported in the result. If the fabric cannot determine the frame's origin (no source, `about:blank`, `data:`, not `https`) it refuses with `frame_unknown` and nothing is fetched. The origin is what the page declares for the frame; a frame that redirects, or a frame inside a frame, is not seen (documented limit: the owner's grant and amount limit are the protection).
* The target (the page's origin and the thing at the target) is read before the provider is asked and again afterwards; a change in between refuses with `origin_mismatch` and nothing is typed.
* `amount` and `currency` are the purchase about to be made; the provider checks them against the grant and records them. `field: expiry` is composed inside the fabric from the two released parts as `MM/YY` and is never returned.
* No screenshot is accepted (`409`) between the release and the end of typing. A card field is never submitted.
* Failure codes added for cards: `amount_exceeded`, `currency_mismatch`, `security_code_not_granted`, `grant_expired`, `limit_reached` (the grant's period limit or the card's daily cap), `cards_disabled`, `frame_unknown`; a wrong merchant or frame is `origin_mismatch`; a card that is missing, not the owner's, not opened or without any grant is `not_found`.
* The audit event adds `amount`, `currency` and `frame_origin` (the merchant is `origin`). The built-in store (`console` provider) holds no cards: a lookup is empty and a release is `refused: unsupported`.

A failed action is `state: "failed"` with `error: "<code>: <message>"`: `no_provider`, `provider_required`, `not_found` (missing, not the owner's, or not opened: one code), `origin_mismatch` (the page is not exactly one of the item's origins, or navigated while the value was fetched), `disabled`, `rate_limited` (`retry in N s`), `unavailable`, `unauthorized` (reconnect), `refused`, `origin_unavailable`, `cross_origin_frame`, `typing_failed`, `insecure_origin`, `no_option`, `target_not_password` (a login's password named a field that is not a password field), `name_taken` (saving a login, above), `unsupported` and the card codes above, `timed_out`. There is no automatic retry after `origin_mismatch`.

Audit: each lookup emits `secrets.lookup` and each release `secrets.release` on the event stream with `owner_id`, `session_id`, `op_id`, `run_id`, `client_label`, `provider`, `item_id`, `field`, `origin`, `purpose`, `outcome` (`ok`, `typed`, or the failure code) and `released`; registrations emit `secrets.provider_registered` and `secrets.provider_removed`. Never a value. The console stores the stream as its audit trail; the fabric keeps the last 2,000 events. Webhooks carry handoff events only.

### Passkeys (E47)

`passkey_sign_in` and `passkey_create` (`{ selector, tab_id?, provider?, run_id?, client_label? }`) are answered by the control plane from the owner's secrets provider, like the actions above ([decision record](decisions/passkey-provider.md)):

1. It reads the tab, arms it with `webauthn_arm` (the extension holds that tab's next WebAuthn `get` or `create` for 15 s, in the page's own world, injected only now), presses `selector`, and reads the held request with `webauthn_pending`. The request's origin is the tab's, as Chrome reports it.
2. It checks the RP ID with WebAuthn's rule: the origin's host or a registrable parent, never a public suffix; `https`, or `http` on `localhost`.
3. Sign-in: the provider's passkeys for the RP ID, filtered by the page's allowed credentials. Exactly one must fit. Its PKCS#8 key is released for one signature, `clientDataJSON` is built from the browser's origin and the page's challenge, and `authenticatorData` carries the RP ID hash, user present and verified, and the counter. The ES256 signature answers the page through `webauthn_resolve`, and the counter is recorded. Create: a P-256 key pair is made, kept by the provider first, then the page gets a `none` attestation.
4. The result is `{ signed_in: true, rp_id }` or `{ created: true, rp_id, user_name }`: never a key, a signature or a challenge.

Failures leave the request to the browser untouched (`webauthn_resolve` with `passthrough`): `no_request`, `no_passkey`, `several_passkeys`, `payment_refused` (a request with the `payment` extension, E47.6), `origin_mismatch`, `unsupported_algorithm` (only ES256), `already_registered`, `invalid_request`, and the provider codes. `webauthn_arm`, `webauthn_pending` and `webauthn_resolve` are the control plane's own: an API caller gets `400`. Audit events are `passkey.sign_in` and `passkey.create`, with the outcome and no value. The Vault provider answers `unsupported` until E47.3.

## Webhooks: channels that reach a person

Webhooks let any number of channels hear about handoffs and answer them: a Slack or Telegram bot, an n8n or Zapier flow, an email or SMS gateway, your own service.

| Method and path | Purpose |
|---|---|
| `POST /v1/webhooks` | Register `{ "url", "events"?, "description"? }`. `events` defaults to `["handoff.*"]`. Returns `{ webhook, secret }`; the `whsec_…` secret is shown **only once** |
| `GET /v1/webhooks` | List endpoints (no secrets) |
| `DELETE /v1/webhooks/{id}` | Remove an endpoint |
| `POST /v1/webhooks/{id}/test` | Send a `webhook.test` event |
| `GET /v1/webhooks/{id}/deliveries` | The last 50 attempts: outcome, HTTP status, error |

Events: `handoff.created`, `handoff.resolved`, `handoff.cancelled`, `handoff.expired`, `webhook.test`. Filters accept an exact name, `handoff.*` or `*`.

### Payload

```json
{
  "id": "evt_3f2c…",
  "type": "handoff.created",
  "created_at": "2026-11-14T21:30:00Z",
  "data": {
    "handoff": { "id": "…", "kind": "code", "prompt": "Enter the code…", "input": "secret", "status": "pending", "expires_at": "…", "page": { "url": "…", "title": "…" } },
    "respond": {
      "token": "<single-use response token>",
      "path": "/v1/handoffs/<id>/respond",
      "method": "POST",
      "token_header": "x-hexactra-response-token",
      "url": "https://hexactra.example.test/v1/handoffs/<id>/respond",
      "form_url": "https://hexactra.example.test/v1/handoffs/<id>/respond?token=<token>"
    }
  }
}
```

- `respond` appears only on `handoff.created`.
- `url` and `form_url` are present when the server runs with `--public-url` (`HEXACTRA_PUBLIC_URL`).
- A channel can answer in either of two ways:
  - `POST` JSON `{ "value": "…", "channel": "slack", "response_token": "<token>" }` to `url`;
  - send the person `form_url`, which opens a small page where they type the answer or click done.
- The first answer from any channel wins. The token then stops working for every channel.
- `secret` answers never appear in later events.

### Signature

Deliveries follow [Standard Webhooks](https://www.standardwebhooks.com/). Headers:

- `webhook-id`: the event id, which stays the same across retries;
- `webhook-timestamp`: Unix seconds;
- `webhook-signature`: `v1,<base64>`.

The signature is HMAC-SHA256 over `"{webhook-id}.{webhook-timestamp}.{raw body}"`, keyed with the base64-decoded part of the secret after `whsec_`. Reject timestamps more than 5 minutes old.

```js
import crypto from 'node:crypto';
function verify(secret, headers, rawBody) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const signed = `${headers['webhook-id']}.${headers['webhook-timestamp']}.${rawBody}`;
  const expected = 'v1,' + crypto.createHmac('sha256', key).update(signed).digest('base64');
  const fresh = Math.abs(Date.now() / 1000 - Number(headers['webhook-timestamp'])) < 300;
  return fresh && headers['webhook-signature'].split(' ').some((s) =>
    s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}
```

```python
import base64, hashlib, hmac, time
def verify(secret, headers, raw_body: bytes) -> bool:
    key = base64.b64decode(secret.removeprefix("whsec_"))
    signed = f"{headers['webhook-id']}.{headers['webhook-timestamp']}.".encode() + raw_body
    expected = "v1," + base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode()
    fresh = abs(time.time() - int(headers["webhook-timestamp"])) < 300
    return fresh and any(hmac.compare_digest(s, expected) for s in headers["webhook-signature"].split())
```

### Delivery and safety

- Retries: up to 5 attempts, after 0 s, 5 s, 30 s, 2 min and 10 min. Any 2xx counts as delivered. Each attempt times out after 10 s, and redirects are not followed.
- Targets must be `https` and resolve to public addresses. Start the server with `--webhook-allow-insecure` (`HEXACTRA_WEBHOOK_ALLOW_INSECURE=1`) to allow `http` and private, loopback or Tailscale (CGNAT) addresses, for example an n8n instance on your LAN.
- Link-local, multicast and unspecified addresses, which include cloud metadata endpoints, are always refused. The resolved address is pinned for the request.
- The registry is saved to `$XDG_CONFIG_HOME/hexactra/webhooks.json` (mode `0600`, because it holds secrets), or to the path given by `--webhooks-file`.
- Every subscribed endpoint receives a token that can answer the handoff, so register only channels you trust.

## Tracing and metrics (OpenTelemetry)

`hexactra-control` and `hexactra-agent` export OpenTelemetry traces and metrics over OTLP/HTTP. Export is off unless an endpoint is set.

| Variable | Effect |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Collector base URL, e.g. `http://otel-collector:4318`. Unset or empty means nothing is exported |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` (default) or `http/json` |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `..._METRICS_ENDPOINT`, `OTEL_BSP_*`, `OTEL_METRIC_EXPORT_INTERVAL` | Standard OpenTelemetry settings |

**One trace runs from the caller to the browser.**
- Send a W3C `traceparent` header with any `/v1` request.
- The control plane's `http.request` span joins that trace.
- The context travels with the queued action or host command to the agent, whose `operation.execute` or `host_command.execute` span continues it.
- Propagation works even with export off, so a caller's trace id still reaches the agent's logs.
- Host long-polls and the event stream get no span unless the caller sends a `traceparent`.

**Metrics:**

| Metric | Meaning |
|---|---|
| `hexactra.operations` | Count of actions, by `kind` and final `state` |
| `hexactra.operation.duration` | Seconds from queue to final state |
| `hexactra.host_commands` | Count of host commands, by `kind` and `state` |
| `fabric_transfer_bytes_total` | Bytes the [transfer store](#transfers) spooled, by `direction` (`up`, `down`) |
| `fabric_transfers_open` | Transfers in state `open` now |
| `node_download_bytes_total` | Host agent: bytes of finished downloads that `download_pull` moved off the node |
| `node_download_pull_failures_total` | Host agent: `download_pull` actions that failed, by `code` (the closed list) |
| `downloads_unattributed_total` | Host agent: downloads that belonged to no session, as the node's extensions counted them (read from every `downloads_poll` answer, #1157; also kept per profile for `hexactra agent doctor`) |

**Download pull span:** the host agent's `download.pull` carries `size_bucket` (`0`, `lt_1mib`, `lt_10mib`, `lt_100mib`, `le_500mib`, `gt_500mib`; never the size), `outcome` and `resumed`. No id, name, path or byte of a file.

**Transfer spans:** `transfer.part` and `transfer.complete` carry `transfer.direction`, `transfer.size_bucket` (`0`, `le_1m`, `le_10m`, `le_100m`, `le_500m`, `gt_500m`; never the size) and `transfer.outcome` (`ok` or the error code). No id, name or byte of a file.

**Content-free:** span names, attributes and events carry ids, routes (templated, such as `/v1/sessions/{id}/actions`), kinds, profile names and states. They never carry action URLs, selectors, typed text, screenshots or tokens. The e2e test checks that no action URL reaches the collector.

## Limitations of this release

- **State and restarts.** The control plane saves hosts, sessions, handoffs and credentials to a SQLite state database: `--state-db`, `HEXACTRA_STATE_DB`, default `$XDG_DATA_HOME/hexactra/control.db`, mode `0600`.
  - What is saved: about once a second when something changed, plus on SIGTERM or Ctrl-C. Credentials are stored as digests only.
  - What is not saved: **operations**, which are short-lived; a caller waiting at restart time sees a timeout. **Secret handoff answers** waiting to be typed. **Connection state**: hosts come back offline until they poll.
  - Run history and the audit trail belong to the Hexactra Console (#217).
- The pre-existing routes in `crates/hexactra-control/src/routes/` are not mounted by this server.

**Identity details** (E37.6). `secrets_lookup` with `kind: "identity"` lists the owner's opened identity items with, per field, a `key`, a `label` and two flags: `sensitive` (a date of birth, an ID number: released only to a site on that item's allowed list, exact origin) and `usable_here` (a fill on the page the lookup was for would be allowed). For an identity item `match_kind` is `exact` when the page's origin is on that list. Fill a field with `type_from_provider` (`purpose: "form"`), or choose a `<select>` option with `select_from_provider`: the control plane lists the select's options, asks the provider for the value bound to the page's origin, picks the matching option itself (a date of birth split in three selects takes a `part`; a month matches its number, its name or its abbreviation), wipes the value and chooses the option by index, after reading the origin once more. The Vault provider maps this to `GET /identity?origin=` and `POST /identity/{id}/fill` (contract 1.1, scopes `vault:identity_read` and `vault:identity_fill`; a missing scope is `refused: insufficient_scope`, a switched-off identity feature `refused: identity_access_disabled`). The fabric refuses, whatever the provider says, to type a sensitive field (`date_of_birth`, `id_number`, card numbers and security codes) into a page that is not `https`: `insecure_origin`. `select_from_provider` fails with `no_option` when the element is not a `<select>` or none of its options is the value. The index of the chosen option goes to the page in an internal `evaluate` of the control plane; no result, event or log holds the value.
