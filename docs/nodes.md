# Nodes: browsers on machines you own

A **node** is a machine that runs real browsers for Hexactra. The primary node is a computer **on your own residential network**, such as a mini PC at home. Your agents use it on demand from the web app, the Android app, MCP and the API.

> **Status.** This page describes the node model of epic [#333](https://github.com/marinoscar/hexactra/issues/333). Sections marked *Planned* ship with the issue they name. Today `hexactra agent install` installs an attended-style host ([console/apps/cli/README.md](../console/apps/cli/README.md#agent-run-this-machine-as-a-browser-host)).

## Why a machine at home

Many websites block, throttle or challenge visitors by **IP address**:
- Addresses that belong to cloud and VPS providers (datacenter ranges) are the first to get a CAPTCHA, an extra sign-in check or a block.
- An address from a home internet provider looks like a person, because it is one.

A node on your home network keeps your residential IP. Sites see the same network you use every day. A VPS can still run a browser for Hexactra (the bundled container host, see [container-host.md](container-host.md)), but expect more challenges there. Hexactra hands those challenges to you; it does not try to get around them.

## How a node connects

```text
web app · Android app · MCP · API
        │  HTTPS
        ▼
Console (your VPS, e.g. https://hex.example.test) ── fabric control plane (private)
        ▲
        │  outbound HTTPS only: enroll, then a long-poll for work, results back
        │  (and a WebSocket tunnel for the remote desktop, #338)
Node at home: hexactra-agent ── Google Chrome (headful) ── Hexactra extension
```

- **Outbound only.** The node opens HTTPS connections to `https://<console>/fabric/`. It never opens an inbound port, so you need no router port-forward, no VPN and no Tailscale.
- **Only the host protocol is published.** That covers enrollment, registration, the work long-poll and results. Every other fabric API stays private to the console ([console/docs/runbooks/vps-stack.md](../console/docs/runbooks/vps-stack.md#5-add-more-hosts-desktop-other-machines)).
- **Real time.** The agent keeps one long-poll open. The fabric answers it the moment work is queued, so actions start within milliseconds.
- **Credentials.**
  - Each node enrolls once with a single-use token, minted by `hexactra agent install` through your console login, or by an admin from Fleet → Enroll host.
  - After that it uses its own host credential, which can act only for itself.

## Two modes

A node can run **unattended**, **attended**, or **both at once**. In both mode, it shows up as two hosts, for example `mini-pc` and `mini-pc-attended`.

| | Unattended | Attended |
|---|---|---|
| Who is logged in | Nobody. It starts at boot. | You, at the machine's desktop |
| Desktop | A persistent full desktop (XFCE) on a virtual display (TigerVNC's Xvnc, served only on a private Unix socket); Chrome renders with the machine's built-in GPU | Your own desktop (an **X11** session for now, see below) |
| OS user | A dedicated `hexactra` user, isolated from your account and files | Your own account |
| Chrome | Google Chrome, one browser per profile. You sign into Google **once** per profile through the remote desktop; the agent then works in that profile. | Your own Google Chrome profile |
| Remote view and takeover | Yes, from the web app and the Android app | Yes. Your live desktop, with a notification on the machine while someone watches. |
| Best for | An always-on robot with its own signed-in profiles | Letting an agent use the browser you are already signed into |
| Install | `hexactra agent install --mode unattended` | `hexactra agent install --mode attended` (or `--mode both`) |

**The extension is installed by Chrome policy.** Google Chrome no longer loads unpacked extensions. `hexactra agent install` installs Google Chrome if needed, and writes one Chrome enterprise policy file (`/etc/opt/chrome/policies/managed/hexactra.json`) that force-installs the Hexactra extension. Chrome then shows "Managed by your organization", which refers to that one file. Available now as `hexactra agent chrome setup` (or `hexactra agent install --google-chrome`); `hexactra agent doctor` checks it.

### Set up an unattended node

On the mini PC, logged in as yourself:

```bash
hexactra login https://hex.example.test
hexactra agent install --mode unattended      # asks for your sudo password once
hexactra agent doctor                          # every check, and how to fix what fails
```

It installs:
- Google Chrome, with the extension by policy;
- the desktop (TigerVNC, XFCE);
- the `hexactra` user;
- the agent in `/opt/hexactra`;
- three system units: `hexactra-desktop`, `hexactra-session` and `hexactra-node-agent`.

They start at every boot with nobody logged in.

To use it, sign its profiles in to Google:
1. In the console, open **Fleet**. Each profile that is not signed in shows **Not signed in to Google** (see [Sign-in status](#sign-in-status)).
2. Click **Sign in** on it. The console takes over the node's desktop and opens that profile at the Google sign-in.
3. Sign in to Google on the desktop. The console notices, closes that Chrome so the sign-in is saved, and gives the desktop back. There is nothing else to do.

With several profiles to sign in, **Fix sign-ins** on the Fleet page takes you through them one after another.

Manage it with `hexactra agent status | logs | start | stop | restart | uninstall --mode unattended`. `hexactra agent update` updates it too.

**Is a node current?** A console deploy updates the console and the fabric, never a node directly. Since #1296 a node updates itself between runs ([Automatic updates](#automatic-updates)); run `hexactra agent update` on each node machine once to set that up, or any time (or **Update** on the terminal UI's Agent screen, the same routine). It does everything, and nothing is left for you to restart:

1. installs the latest agent and restarts the agent services (and the unattended node, with sudo);
2. restarts the browsers, so Chrome fetches the new extension from its policy within seconds:
   - on an attended node, your Google Chrome, gracefully (`--restore-last-session`: your tabs come back);
   - on an unattended node, each profile whose browser is running, through Fleet (the same call as `hexactra fleet profile restart <host> <profile>`). This happens whenever the connected extension is older than the released one, even if the agent was already current; `--force` restarts them anyway. A profile whose browser is not running gets the new extension when the agent next starts it (below);
3. waits for the extension to connect to the agent again and checks it against the released, build-stamped version (`0.2.0.138`, not just `0.2.0`);
4. prints what runs now, for example `Agent 0.2.0 (c278006)` and `Extension 0.2.0.81 connected`, or says what is wrong and how to fix it.

Restarting an unattended node's agent does not close its browsers, and a run does not restart a browser while another session holds its profile, so before #1130 a node could keep an old extension for days.

**The extension at a browser's start** (#1255). Chrome does not fetch a newer extension just because it starts: it checks some minutes later, and an update that arrives while the extension is connected waits on disk until the browser starts again. So when the node's agent starts a profile's browser (a run's fresh start, or a run's first action) and the extension that connects is older than the released one (the `updates.xml` the Chrome policy names), the agent, before the run's first action:

1. asks the extension to have Chrome check for an update now (an extension that knows this reloads itself into the new version before any action runs);
2. watches the profile's extension directory, and once Chrome has the new version on disk, restarts that browser once, which installs it;
3. waits at most 60 s (never past the action's deadline), then the run goes on with the extension it has. A browser another action is using is never restarted: this happens only right after the agent started the browser. A later start waits again only for a newer released version.

The run's fresh-start step names the extension the browser runs (`…; browser extension 0.2.0.210`), and `hexactra agent doctor` prints one `extension <profile>` line per profile (the version it last connected with, the newest on disk, the released one), a warning when it is older.

### Automatic updates

Since #1296 a node keeps itself current: nothing to run after a console deploy. Run `hexactra agent update` **once** on each node to get it (the agent that updates itself, and on an unattended node its update unit); after that every update is automatic. `hexactra agent update` still works by hand at any time.

**What happens.** The node's agent checks the release it was installed from (`agent-latest`) every hour, and at once when the console says it needs a newer agent (the fabric's answer to each poll names the lowest node level it needs and the newest it knows). When a newer bundle is out:

1. it waits until the node is free: no action in flight, no session open, nothing for two minutes;
2. it tells the fabric it is updating: from then on no new session is placed on the node, and the fabric confirms that no session is open there (otherwise it waits and tries again in two minutes);
3. it downloads the bundle, checks its sha256 against the published `.sha256` and every file against the bundle's `BUNDLE.json`, and installs it only when it is a newer build (another commit, built later); anything that does not check out installs nothing;
4. the agent restarts into the new bundle, which closes its browsers; each starts again at its next run, and the extension is checked at that start (#1255). On an attended node your own Google Chrome is yours and is not restarted: it takes the new extension when it next starts (or run `hexactra agent update`).

**Runs and versions.** The console publishes the lowest node level it needs. A run on a node that is updating, or that is older than needed and updates itself, waits ("Updating the node…", a step in the run) for up to 10 minutes and then starts. A run on an older node that cannot update itself (an agent from before #1296, or automatic updates paused) runs with a note saying to run `hexactra agent update` on it. A newer agent merely being out is harmless: the run goes on and the node installs it between runs.

**Where to see it.** Fleet shows a chip per node (**Agent current**, **Update pending**, **Updating…**, **Update failed**, **Agent outdated**) with the level, the build, whether it updates itself and the last check in its tooltip. The console's Doctor has a **Node agents up to date** check. On the node, `hexactra agent doctor` prints a `node version` line, `hexactra agent auto-update` says what is set, and the agent's journal has an `automatic update check` line per check.

**Pausing it.** `hexactra agent auto-update off` pauses automatic updates on that node (`on` resumes them, default on). It writes one flag file the agent reads (`~/.config/hexactra/auto-update-paused`; on an unattended node `/var/lib/hexactra/.config/hexactra/auto-update-paused`, with sudo).

**Trust model.**

- **One source.** Only the release URL in the node's own configuration is fetched: `https://github.com/marinoscar/hexactra/releases/download/agent-latest` (https only). On an unattended node it is written in the root unit file; nothing the fabric, the console, a page or the agent says changes it.
- **Checked before anything moves.** The archive's sha256 must equal the published checksum, every file must equal its sha256 in `BUNDLE.json`, and the bundle must hold the agent, the native host and the extension. The bundle is unpacked beside the installed ones and switched in with one atomic rename of the `current` link; a failure leaves the running install untouched, and the previous bundle is kept.
- **Never older.** Only a build of another commit built later than the running one is installed, so a replayed old release cannot downgrade a node.
- **Least privilege on an unattended node.** The agent runs as `hexactra` and cannot write `/opt/hexactra`. It only creates an empty request file in its own directory. The path unit `hexactra-node-update.path` then starts the root oneshot `hexactra-node-update.service`, which deletes the request without reading it, fetches and checks the release itself, installs it when newer and restarts `hexactra-node-agent.service`. It writes its result to `/opt/hexactra/agent/update-result.json` (root-owned, readable by the agent). The request can only ask "check now". No sudo, no password, no shell: every command is an argument vector.
- **Never during a session**, as above: the agent's own view and the fabric's count of open sessions, after the fabric stopped placing new ones.
- **What the checksum proves.** The checksum is published next to the archive by the same release workflow, so it proves the download is complete and untampered in transit, and that what is installed is exactly what the release holds. It trusts the release itself: whoever can publish to the repository's releases can publish an agent. That is the same trust `hexactra agent install` and `hexactra agent update` already place in it. Pause automatic updates (`hexactra agent auto-update off`) on a node where you want to review each release first.

**A run says "Kept the browser as it was: another session is using the same profile".** An open browser session holds its profile, and a new run does not restart a browser another session uses. A finished run ends its session (#1132), and the console ends any session a finished run left open every 10 minutes. To look and fix it now (#1164):

```bash
hexactra fleet sessions list            # open sessions; STALE: a finished run left it open
hexactra fleet sessions clean           # end the stale ones now
hexactra fleet sessions end <id>        # end one (a live run's needs --force: Stop the run instead)
```

A session that is not a console run (`not a console run`, opened with the fabric's own CLI) is never ended for you: end it with `hexactra fleet sessions end <id>`. Version **0.2.0** is the first with run recordings (epic #755); an older node records nothing. The extension's version is the agent's plus a build number.

### Attended mode and Wayland
Ubuntu 22.04 and later log in to Wayland by default. Wayland blocks the tools that share a live desktop, so attended mode needs an X11 session for now.
- **To switch:** on the login screen, choose your user, click the gear and pick **Ubuntu on Xorg**.
- **Or:** set `WaylandEnable=false` in `/etc/gdm3/custom.conf` and reboot.

`hexactra agent install --mode attended` detects Wayland and tells you this. Wayland support is planned.

**While someone views your desktop**, the agent runs x11vnc on a private socket and Chrome shows nothing extra. A notice on your screen names the person, and x11vnc stops 30 seconds after they leave. Nothing listens on the network.

## Using a node

Everything goes through the console. A node is just another host in **Fleet**.
- **Web app and Android app:**
  - Fleet shows each host's mode and whether it is online.
  - **Open desktop** shows its screen in the console, for people with `fleet:desktop` (`hexactra fleet desktop <host>` prints the link).
  - Each profile shows its Google sign-in status, and **Sign in** signs it in with one click ([Sign-in status](#sign-in-status)).
  - **Sign in to profile** (on the desktop page) opens that profile's Chrome on the node at the Google sign-in, for doing it by hand; `hexactra fleet profile show <host> <profile>` does the same.
  - Tasks and runs pick a host and profile.
- **MCP:** `hosts_list` shows hosts with their mode. Browser tools and goals take a profile. Viewing and controlling a desktop is for people, so MCP has no viewer tool.
- **API and SDK:** the same operations over REST (`/api/docs`).
- **CLI on the node:** `hexactra agent install | status | logs | update | start | stop | restart | uninstall`, also in the terminal UI under **Agent ▸ This machine as a browser node**.

When a site needs you (a CAPTCHA, a code, an approval), the run pauses and asks in the Inbox and on your phone (a run started from a chat asks in that chat). You answer, or **take over** the desktop: the agent pauses between steps until you release it. On the desktop page you watch by default: **Take over** gives you the mouse and keyboard and pauses the agent, and **Release** hands it back. `hexactra fleet takeover | release <host>` does the same.

## Sign-in status

Most sites sign in through Google, and the agent relies on the profile's Google session. So every node reports, for every profile, whether it is signed in to Google (epic #926, [decision record](decisions/profile-signin-health.md)).

| State | Fleet shows | Meaning |
|---|---|---|
| `signed_in` | **Signed in as** the account's email, in full | A valid Google session |
| `signed_out` | **Not signed in to Google** (warning) | No Google account in the profile |
| `expired` | **Google session expired** (warning) | Chrome knows the account, but Google wants the person to sign in again |
| `unknown` | **Sign-in not checked** | The browser never ran, the check failed, or the checks disagree. A failed check is never shown as signed out. While the browser runs, a failed check with Google does not hide a signed-in account the node read from the profile's settings |

**How it is checked.** The node reads the profile's Chrome settings on disk (at agent start, after the browser closes, and when a profile is created), and while the browser runs, the extension asks Google which accounts the profile's session holds (when it starts, every 10 minutes, and as soon as a Google sign-in page finishes loading). Only the state, the email and the time of the check leave the node; cookies and Google's answer never do. `expired` is seen only while the browser runs.

**Where it shows.** The Fleet page shows it on each profile, a "needs sign-in" count on each host, and a **Needs sign-in** filter; Home's Machines block shows the count; `hexactra fleet hosts` marks a profile that needs sign-in; `hexactra agent doctor` on the node prints each profile's status (on an unattended node it reads the profiles as the node's `hexactra` user, through `sudo -n`; when sudo needs a password, it prints the command to run instead). The owner gets a **profile signed out** alert, and starting a task or run on a profile that needs sign-in shows a warning with a **Sign in** link. Neither ever blocks a run.

**What each mode can do.**
- **Unattended with a desktop:** **Sign in** (one click) and **Fix sign-ins** (a queue across the fleet), for people with `fleet:desktop`. If the profile's browser is busy with a run, the console names the run and waits for it; it never interrupts a run. Cancel, leaving the page or 15 minutes without a sign-in give the desktop back and leave the browser open.
- **Attended:** the status and the warning, with the hint "Sign in on this computer's Chrome".
- **Browser-only (no desktop):** the status and the warning, with the hint to sign in with `hexactra fleet profile show`.

The email is shown in full to people with `fleet:read` (they own these accounts). It is never in a log, a span, a run trace, an export, a model's context or Hexactra's MCP tools. Sign-in status never authorises anything.

## Looking like a person

A node is built to look like what it is: a person's computer at home.
- **Network:** your residential IP.
- **Headful Google Chrome, never headless: no exceptions** (AGENTS.md, "MANDATORY: Never a headless browser"). Headless browsers are the first thing anti-bot systems detect. The agent refuses to start with a `--headless` argument or a headless-shell binary.
- **A real GPU.** On a virtual display without a GPU, Chrome reports a software graphics renderer (SwiftShader) to WebGL, or WebGL fails, and anti-bot scripts read that string. On an unattended node Chrome renders with the machine's integrated Intel or AMD graphics directly (Vulkan through the render node), which every mini PC has, so WebGL names the real hardware. You need no extra hardware, and this has nothing to do with AI.
- **Driven by the extension:** no `--enable-automation` flag, no DevTools or CDP port, and no WebDriver. The extension's trusted input and JavaScript go through `chrome.debugger` without enabling any CDP domain, and Chrome runs with `--silent-debugger-extension-api`, so there is no debugging bar.
- **Real input, and the whole desktop:** the agent clicks, types and scrolls with trusted events, and drives the node's desktop (native file pickers, OS dialogs) with `xdotool`. `hexactra agent install` installs the tools it needs (`xdotool`, `imagemagick`), and `hexactra agent update` adds them on nodes set up earlier (VISION §27).
- **Sign-in with the node's own keyboard and mouse (E59.13, #1321).** On an unattended node, a password, a code or another sensitive value is typed with the node's own keyboard (`xdotool` on the node's display), with the extension's debugger detached from the tab; the sign-in that follows (the button, Enter, a checkbox) uses the node's own mouse and keyboard too, for up to 5 minutes on that site, in that browser (a restart, such as the next run's fresh start, ends it, #1462). Some sites (AT&T's sign-in) stall a sign-in while a DevTools client is attached to the page, whatever the input; a person's own keyboard always worked there. No setting: it is on wherever the node has a desktop. The run's step says how each value was typed (`(input: os)`); when the node's keyboard could not be used (no desktop, the window not in front, the pointer not on the control), the browser's trusted keys are used as before and the step says why, as a short code (`(input: keys; not the node's keyboard and mouse: window_not_focused)`, #1369). A field that two real clicks do not leave focused (a sign-in dialog's focus trap) is focused once by script and still typed with the node's own keyboard, every key after the focus check (`(input: os; focus by script)`, #1487; the node and extension steps `os_check` and `os_focus`). This needs the node agent and the extension of 1.266.9 or later (`hexactra agent update`); an older extension keeps the fallback. A code split into one-digit boxes is typed as one group (#1640; the step `os_boxes`): the site moves the focus from box to box, each digit waits for its own box (a widget that does not move the focus has the next box focused by script), and focus that leaves the group stops the typing. This needs the node agent and the extension of 1.280.3 or later. An attended node (your own desktop) keeps the browser's trusted input: the agent never moves your pointer.
- **Proven on a node by a benchmark (E61.7, #1392).** A benchmark on an unattended node with its own desktop reports the capability `os_input`, and the lessons challenge `auth-late-focus` checks that its password reached the page through the node's own keyboard (`input:password-os`: `(input: os)`, no fallback) at a person's pace (`input:human-timing`, from the page's own count of trusted key presses). On an attended node, or with no node named, those checks read "not checked", never failed. CI's job "Unattended node end to end" runs that trial on a real node every pull request ([benchmarks](../console/docs/benchmark.md#input-method-checks-on-a-node)).
- **The node's mouse aims again before it gives up (E59.15, #1327).** Before each click the agent reads where the control is, moves the pointer there, and presses only once the page confirms the pointer is on it. If it is not (the control moved while the pointer travelled, for example a message appeared after a code was typed; or a bar above the page changed), the page's own record of the pointer (where it saw it in the page and on the screen) gives the exact place of the page on the screen; the agent reads the control's place again and aims once more. Only after a second miss does the browser's mouse click, and the step says `pointer_missed`. The learned place is kept per browser window until the window moves, resizes, zooms or a bar appears.
- **A field covered by a browser popup is uncovered with Escape (#1468).** Chrome's autofill list under a field just typed in can cover the next field: the page then sees the pointer on its way, but never where it was put on the field. When the page saw the pointer elsewhere and the point lies inside the page, the agent presses Escape once (after the same focus and origin checks as any key) and aims again; it never presses Escape twice for one click. Each missed aim is logged on the node with what the page saw (flags and screen positions only), and a browser's learned viewport origins are forgotten when it closes, since the next Chrome numbers its windows from 1 again.
- **Your environment:** the system's timezone and locale, and a normal screen size (1920x1080).
- **Persistent profiles:** real sign-ins, kept between runs. Each new chat and each task restarts the profile's browser and starts on a blank tab (unless another session is using that profile); the sign-ins stay ([console/docs/runner.md](../console/docs/runner.md), E40.5).

A residential IP lowers the chance of being challenged; it does not remove it. A fresh Google sign-in may still ask for confirmation, which you answer through the remote desktop.

## Security model

These hold for every node:
1. **No inbound ports.** The node only dials out over HTTPS.
2. **The desktop server is local only:** a Unix socket or 127.0.0.1 with credentials only the agent can read. It is never reachable from the network.
3. **Tunnels are authenticated at both ends.**
   - The node's end uses its own host credential.
   - The viewer's end uses a single-use token that lasts 30 seconds.
4. **Remote-desktop access is bound to you.** A viewer session belongs to one host, one user and one organization, is stored in the database, and can be revoked.
5. **Watching is the default.** Keyboard and mouse input pass only while you hold the takeover lease, and the fabric enforces it.
6. **Everything is audited:** opening and closing a desktop, and taking over and releasing it.
7. **Tokens never appear in URLs or logs.**
8. **Updates come only from the configured release, checksummed, and only between runs** ([Automatic updates](#automatic-updates)): an unattended node installs them through a root unit the agent can only ask to check.

Also:
- The unattended desktop runs as a separate `hexactra` user, so a page in its browser cannot reach your home directory.
- With nobody logged in there is no keyring. Chrome then stores saved passwords and cookies with a fixed key (`--password-store=basic`), so use full-disk encryption on the node.

## Agent files on a node

When the agent downloads a file or uploads one to a website (epic E57, #1133), the bytes pass through the node. They live in directories the node's agent owns and cleans, and nothing the agent does touches a person's own files. Decision record: [decisions/agent-files.md](decisions/agent-files.md), section 10. Code: `crates/hexactra-agent/src/files/`.

**Where they are:**

| Mode | Chrome's download directory | A download the agent made | A file staged for an upload |
|---|---|---|---|
| Unattended | `<profile dir>/hexactra-files/downloads` | `<profile dir>/hexactra-files/downloads/Hexactra/<session>/<download id>/<name>` | `<profiles dir>/../hexactra-staging/<profile>/<session>/<upload id>/<name>` |
| Attended | Your own, unchanged | `<your Downloads>/Hexactra/<session>/<download id>/<name>` | `~/.local/state/hexactra/staging/<session>/<upload id>/<name>` (`$XDG_STATE_HOME` when set) |

- `<profile dir>` on an unattended node is `/var/lib/hexactra/profiles/<profile>`, so its uploads are staged in `/var/lib/hexactra/hexactra-staging/<profile>`. Each profile has its own directories, so two profiles never share a download or a staging folder.
- **A staged file is never inside the browser's profile, the cache, `~/.config` or `~/.local/share`** (#1174). Chrome's own file picker (a page that calls `showOpenFilePicker`) refuses a file from any of them: "can't open files in this folder because it contains system files". So staging is beside the profiles directory, not in it.
- An agent that launches Chrome with its profiles in a place the picker refuses (the default without `--profiles-dir` is `~/.local/share/hexactra/profiles`) stages in the state directory instead: `~/.local/state/hexactra/profile-staging/<profile>` (`$XDG_STATE_HOME` when set).
- A node updated from an older agent may still hold `<profile dir>/hexactra-files/staging` or `~/.cache/hexactra/staging`. Nothing is written there any more: the janitor cleans what is left by the same age rule and removes the directory once it is empty.
- Directories the agent creates are private to the user Chrome runs as (mode 0700); a staged file is 0600.
- Every directory name is an id (a session, Chrome's download id, an upload). No model text and no page text becomes a path.

**Unattended: what the agent sets in the profile.** Before it starts a profile's Chrome, the agent merges four settings into that profile's `Default/Preferences`, keeping every other key, with a temporary file and a rename, and only while that profile's Chrome is not running:

| Setting | Value | Why |
|---|---|---|
| `download.default_directory` | `<profile dir>/hexactra-files/downloads` | Each profile downloads into its own directory |
| `download.prompt_for_download` | `false` | Nobody is there to answer a Save dialog |
| `profile.default_content_setting_values.automatic_downloads` | `1` | A click that starts several files gets all of them |
| `extensions.settings.<extension id>.newAllowFileAccess` | `true` | The extension can set a file on an upload field |

The agent also starts Chrome with a UTF-8 locale (`LC_ALL=C.UTF-8`) when its environment sets none, so a file named `año 報告.csv` keeps its name.

**Attended: nothing of yours is changed.**
- No preference is written. Your Chrome asks, saves and behaves exactly as before.
- The agent reads your download directory from your Chrome's settings (read only), falling back to your desktop's Downloads folder. If it guesses wrong (an unusual Chrome setup), name it: `HEXACTRA_DOWNLOADS_DIR=/path/to/Downloads` (or `--downloads-dir`).
- Only the `Hexactra` subfolder is ever read, cleaned or deleted from. A file of yours beside it is never listed, opened, copied or removed. If `Hexactra` is a link to somewhere else, the agent refuses to use it.

**Which downloads are the agent's** (E57.10, #1144). The extension gives a download to a session only when it is certain whose it is: the session started it itself, the response was seen on a tab only that session owns, or a page-made file comes from a page only that session has open ([the ladder](../apps/chrome-extension/README.md#downloads-e5710-1144)). Such a download is written to `Hexactra/<session>/<download id>/<name>`; a download larger than 500 MiB is cancelled before it is written.
- **Unattended:** a download no session can be given is cancelled and removed from Chrome's list. Nobody else uses that Chrome. The download bubble is hidden there.
- **Attended:** a download no session can be given is yours. It is not moved, not read, not reported to any run and not removed from your download list. An agent download does appear in your list until its bytes are in agent storage, then it is removed.
- **Attended, "Ask where to save each file":** with that setting switched on, an agent download waits behind Chrome's Save dialog (`awaiting_save_dialog`). The agent accepts the dialog as it stands with Enter (`save_dialog_accept`, #1148): it already points at `Hexactra/<session>/<download id>/<name>`, and nothing is typed. A dialog that waits for a download of your own is never answered.
- **Attended, known limit:** A page-made file (a `blob:` export) on a site you also have open in a tab of your own is treated as yours and not given to the run.

**A file a site saves through the Save dialog** (#1148). Some sites do not download: they open the operating system's Save dialog themselves (`showSaveFilePicker`). The agent answers that dialog with a path it built, `<staging>/<session>/native-<id>/<name>`, and the page writes the file there; the agent then sends it to the console and deletes it, as it does a download.
- **It is in the staging directory, not in the download directory.** Chrome's Save dialog refuses to write inside the browser's profile, `~/.cache`, `~/.config` and `~/.local/share` (it says the folder "contains system files"), and an unattended profile's download directory is inside the profile. Staging is outside all of them (above).
- **Only a Save dialog of the session's own Chrome is answered**: a dialog window of that Chrome process, never one found by its title. With none on screen nothing is typed. `xdotool` gets an argument vector, never a shell.
- **The site suggests a name; it never chooses the folder.** The agent keeps the last component of the suggested name, without control characters or a leading dot, and types the folder itself.
- A saved file that was never sent goes with the session's staging directory when the session ends, and with the hourly pass after 24 hours.
- The node needs `xdotool` and an X11 desktop for this, as for a file a site takes through the Open dialog. A Save dialog the agent does not know (a portal or KDE dialog of another process) is not answered: the run is told no Save window can be answered.

**Several automations on one profile** (E57.23, #1157). Runs, chats and batch rows can share a profile's Chrome at the same moment:
- **Guaranteed:** a download is never given to the wrong one. A file goes to a run only when it is certain that run started it; a page-made file counts every tab, and every frame inside a tab, that shows that site, and a tab a finished run left open counts as somebody else. One run's end removes only its own files; a large file moving off the node does not hold up another run's actions; one session can hold at most half of the fabric's transfer store.
- **Not guaranteed:** a file a page makes itself, on a site two runs both have open (also as a frame of another site), or the very same address answered to two runs at the same moment, may be given to nobody. It is cancelled, counted, and the runs that may have started it are told so (`A download finished but could not be matched to this job`); the agent asks for it again with `download_url`.
- **Each automation acts in a tab of its own** (`new_tab`, then `tab_id` on every action): an action without `tab_id` runs on the browser's active tab, whoever opened it. Tab ownership decides whose download a file is; it never routes an action.
- **Recommendation:** for heavy file work in parallel, give each automation its own profile (`profile` when the session is created). Profiles never share a page, a download directory or a staging folder.
- **How you see it:** `hexactra agent doctor` shows `warn files <profile>: N downloads could not be matched to one session and were not kept (the latest <time>); ...` for a week after the latest one. The count is kept in `<profile dir>/hexactra-files/unattributed.json` (a number and a time, never a name) and the agent exports it as the metric `downloads_unattributed_total`.

**New extension permissions.** Agent files added four permissions to the extension: `webNavigation` (sessions own tabs, #1142) and `downloads`, `downloads.ui` and `webRequest` (download capture, #1144). On a node the extension is force-installed by policy and updates silently, permissions included. A copy somebody loaded by hand (developer mode) is switched off by Chrome when the update arrives, until they accept the new permissions on `chrome://extensions`; until then download actions answer `DOWNLOADS_UNAVAILABLE` or the node reports the extension as not connected.

**Updating a node for agent files.** A console deploy never updates a node. On each node machine:

1. `hexactra agent update`: installs the agent and the extension that move files, and restarts the browsers that still run an older extension ([Is a node current?](#set-up-an-unattended-node)). It also installs `xdotool` on a node set up earlier (the Save and Open windows need it).
2. `hexactra agent doctor`: the agent and extension versions, and one `files` line per profile (directories, files waiting, free space).
3. **Attended only:** on `chrome://extensions`, Hexactra, **Details**, switch on **Allow access to file URLs**. An unattended node sets it in the profile itself; Chrome lets a person switch it on for a force-installed extension. Without it an upload to a file field goes through the desktop's file window with one file, and two files or a drop zone answer `FILE_ACCESS_OFF`. `hexactra agent doctor` does not report this switch yet (#1162).

Until a node is updated, a run that needs a file there gets a step starting `node_outdated` and the agent tells you to run `hexactra agent update`; a benchmark's file trials on that node are `unsupported` and out of the success rate. The owner's acceptance on a real node is [console/docs/acceptance-files.md](../console/docs/acceptance-files.md).

**Confinement.** Every path the agent reads or writes for a file is checked to be inside its root: no `..`, no absolute path outside, no symbolic link anywhere on the path, and only a regular file is read (never a directory, a FIFO or a device). The path the extension reports for a download is checked the same way; a path that fails is refused with `PATH_REFUSED`. A file is never opened by a program or executed on the node, and there is no "run a command" action.

**Cleaning (the janitor):**
- When the agent starts and every hour: anything in a download root or a staging directory older than 24 hours is deleted, with the empty directories left behind. `HEXACTRA_FILES_KEEP_HOURS` (`--files-keep-hours`, default 24, at least 1) changes the hours.
- An upload's staged files (`upload_file`, #1149) stay while the session lives when the page took them: Chrome does not copy a picked file, the page reads it from the staged path when its site sends it. A failed upload's files are deleted at once.
- When a session ends, its staging directory and its leftover downloads are deleted: the fabric tells the node (`session_closed`, #1142) and the agent removes them at once. The notice is best effort; a file it misses goes with the next hourly pass once it is old enough.
- Deleting a profile deletes its downloads with it. Its staging directory is beside the profiles: the hourly pass cleans what a deleted profile left there and removes the directory.
- `hexactra agent uninstall --mode unattended` deletes `hexactra-staging` (the profiles stay unless `--purge-profiles`).
- Age is counted from when the file was written on the node (its inode change time), not from a date the file carries.
- A downloaded file is normally gone much sooner: the agent sends it to the console in 8 MiB parts (`download_pull`, #1145) and deletes it from the node, with its entry in Chrome's download list, as soon as the console's transfer store has checked every byte. If the line breaks, the file stays and the next attempt sends only what is missing. Sending a large file does not hold up the browser.

**Disk.** A download or an upload is refused with `NODE_DISK_FULL` when the disk that holds the files has less than 2 GiB free (`HEXACTRA_FILES_MIN_FREE_BYTES`, `--files-min-free-bytes`).

**Checking.** `hexactra agent doctor` prints one `files` line per profile (one `files` line in attended mode): how many files are in the download and staging directories, their size, the free space (the smaller, when the two are on different disks) and where both directories are. A disk under the floor is a warning. The line never holds a file's name. On the node itself: `hexactra-agent files --profiles-dir <dir>` or `hexactra-agent files --attended`:

```
ok   files default: downloads 0 files 0 B, staging 0 files 0 B, 120.0 GiB free (downloads /var/lib/hexactra/profiles/default/hexactra-files/downloads, staging /var/lib/hexactra/hexactra-staging/default)
warn files default: 3 downloads could not be matched to one session and were not kept (the latest 2026-11-30 12:00 UTC); give each automation that downloads at the same time its own profile
```

The second line appears only on an unattended node whose profile's Chrome gave downloads to no session in the last 7 days ([Several automations on one profile](#agent-files-on-a-node)).

## What a node holds of a secret

**Nothing secret is stored on a node by Hexactra.** The node never holds a secrets-provider token, a vault key or a saved login, and it cannot ask a provider for anything: the control plane (the fabric) fetches a saved login, identity detail or card from the owner's provider ([console/docs/secrets.md](../console/docs/secrets.md)), and the node's own credential can act only for itself.

What the node does see is the value **inside the one action that types it**, because the page must receive it:

- **Path.** (A saved card's number, expiry and code travel the same way, as `type_keys` at screen coordinates when the field is inside a payment frame.) The control plane sends the host an ordinary `type` (or `type_keys`) action in the answer to its outbound long-poll, over TLS. The host agent hands it to the native host on its local Unix socket, which hands it to the extension, which types it with trusted input.
- **How long.** For the length of that one action: the time to deliver and type it, normally well under a second, or until the action's deadline. The control plane keeps the text in a zeroizing buffer apart from the operation's view (which shows `[secret]`) until the host takes the action, and wipes that buffer then; the copy placed in the answer to the host's poll is an ordinary string for as long as it takes to serialize and send.
- **In memory only.** The agent, the native host and the extension hold it as ordinary process memory. The host agent and the native host log an action's **kind**, its operation id and its outcome, never its text (`crates/hexactra-agent/src/remote_daemon.rs`, `crates/hexactra-native-host/src/relay.rs`); nothing is written to disk by Hexactra.
- **Not wiped on the node.** The Rust agent and native host do not zeroize the text, and the extension is JavaScript: whoever can read a node's process memory during that window can read the value. Only the control plane's holding buffer is zeroed (best effort: the managed runtimes cannot promise perfect erasure, VISION §11.6).
- **The extension checks the origin at the moment of typing.** The `type` or `type_keys` carries `expect_origin`, the origin the control plane verified; the extension types nothing if the tab's top-level origin differs then (E37.10), so a navigation after the control plane's last read cannot receive the value.
- **The origin comes from the node.** The control plane reads the tab's URL by asking the host for its tabs, so a compromised node can report an origin of its choosing (and a compromised extension can ignore `expect_origin`). That is why the node is the owner's own machine, with full-disk encryption, and why [the threat model](../console/docs/security-secrets.md) lists a compromised node.
- **Typed with the node's keyboard (E59.13).** On an unattended node the agent types a sensitive value itself with `xdotool type --file -`: the value goes to `xdotool` on its standard input, never in its argument vector (which any process can read), and never through a shell. Before each character the agent checks that the session's Chrome window is the X display's focused window, that the tab is in front and still on the `expect_origin` the control plane verified, and that the field still has the focus; when any of that changes it stops at once and types no more. When the first character cannot be typed that way, the extension types the value as above.
- **No picture while a value is in flight.** The control plane refuses a screenshot of the session while a typing action holds a value (`409`), and a box covers what the fabric filled in every picture the model is shown.

What the node has always held is unchanged: the browser profiles, with their cookies and saved site sessions, the Chrome policy file, and for up to 24 hours the files the agent is moving ([Agent files on a node](#agent-files-on-a-node)). A secrets provider adds nothing to that on the node except the typing windows above.

## Acceptance and security review

- [nodes-acceptance.md](nodes-acceptance.md): the manual check on a real mini PC.
- [nodes-security-review.md](nodes-security-review.md): each security invariant with the code and the test that proves it.
- CI's **Unattended node end to end** job installs a node with the CLI on a real Ubuntu 24.04 machine on every change.

## Requirements

- **OS:** Linux x86_64: Ubuntu 22.04 or 24.04, or Debian 12. Windows and macOS nodes are planned.
- **Graphics:** integrated Intel or AMD graphics for the unattended desktop's GPU acceleration. Without one, the node still works, but warns that it is easier to detect.
- **Network:** outbound HTTPS (443) to your console.
- **Hardware:** about 2 GB of RAM per browser open at once, plus the desktop ([capacity.md](../console/docs/runbooks/capacity.md)).

## Troubleshooting

| Symptom | What to do |
|---|---|
| Attended install refuses: Wayland | Log in with **Ubuntu on Xorg** (see above) |
| `chrome://policy` does not list Hexactra | Run `hexactra agent doctor`, then `hexactra agent chrome setup`, then restart Chrome |
| The extension is not connected | `hexactra agent doctor` checks the policy, the native host and the extension |
| The node shows offline | `hexactra agent status`, then `hexactra agent logs`. The node needs outbound HTTPS to the console. |
| Profile shows **Not signed in to Google** or **Google session expired** | Click **Sign in** on it in Fleet (unattended nodes) and sign in on the desktop. On an attended node, sign in in your own Chrome; on a browser-only host, use `hexactra fleet profile show`. The warning clears within seconds of the sign-in. |
| A download or an upload fails with `NODE_DISK_FULL` | The node's disk has less than 2 GiB free. `hexactra agent doctor` shows the `files` lines with the free space; free some disk. |
| Profile shows **Sign-in not checked** | Its browser has not run yet, or the node could not read its settings. Start a run or open the profile once; `hexactra agent doctor` on the node prints what it read. When the check with Google fails, the node agent's log has a line `live sign-in check could not tell` with the reason (`http_<status>`, `timeout`, `network`, `parse`). |
| Every profile shows **Sign-in not checked**, and its tooltip says **Not reported** | The status is not reaching the console. Hover the chip: "the server's fabric does not accept sign-in status yet" means the server is older than the node: update it (`hexactra deploy update`). "This node has not sent its sign-in status" means the node's agent is older: `hexactra agent update`. On the node, `hexactra agent doctor` shows a **sign-in reports** line (for example `HTTP 404 … update the server`), and the node agent's journal has `reporting profile sign-in status failed` (#998). |
| A warning about software graphics | The machine has no usable Intel or AMD GPU (or uses NVIDIA's proprietary driver). The node works but is easier to detect. |
