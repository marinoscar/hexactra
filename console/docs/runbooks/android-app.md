# Runbook: the Hexactra Console Android app

The Android app (`apps/android`) is a Trusted Web Activity around your console. It runs the full web app, so tasks, runs, the Inbox and Fleet all work on the phone. It also receives the console's push notifications on the `android_app` channel: "an agent needs you" and "a run finished". A phone becomes the place to solve a CAPTCHA (through the viewer) or type a code.

The build, versioning and releases go through the console CLI's `android` group. The platform documents that group in detail, as the `appctl android` commands, in its [Android release runbook](https://github.com/marinoscar/EnterpriseAppBase/blob/main/docs/runbooks/android-release.md).

## 1. Prerequisites

- **One command sets all of this up:** `hexactra android setup` (also **Android setup: check and install dependencies** in the TUI, and `i` on the Android screen).
  - It checks Node 24, the console's dependencies, the JDK and the Android SDK, prints the plan, and installs what is missing: `npm ci` in `console/`, `openjdk-17-jdk` with `apt-get` on Debian and Ubuntu (it asks for your `sudo` password; elsewhere it says what to install), and the SDK through `android doctor --fix`. `--dry-run` prints the plan only.
  - It never creates the release keystore: run `hexactra android keystore init` once after it.
  - The TUI cannot answer a `sudo` password prompt: it says to run the command in a terminal for that step.
- JDK 17 or newer, and the Android SDK (platform 36, build-tools 36.0.0).
  - `hexactra android doctor` checks both.
  - `hexactra android doctor --fix` installs the SDK pieces. It never installs a JDK.
- A clone of the repository with the console's dependencies installed: `cd console && npm ci`. The Android build takes the platform's Android library from `console/node_modules`.
  - Run the `android` commands from the clone: its root, `console/`, or any directory inside. From the root, the CLI says it uses `console/`.
  - `build` and `release` stop before the version bump when the dependencies are missing, and name the command to run.
- The console reachable over **https**. The app's launcher binds to the console's host.
- The `android-app` slice enabled (`packages/shared/slices.json`; it is enabled by default).

## 2. Build and release

```bash
hexactra login                                   # once, as an admin
hexactra android keystore init                   # once: RSA 4096, kept under ~/.hexactra/android/
hexactra android release --bump patch --notes "First release"
```

`release` does the whole release:
1. It bumps the version in `apps/android/version.properties`.
2. It builds and signs the APK for the console you are logged in to.
3. It uploads the APK and makes it the current release. Phones download it from the console.
4. It commits `version.properties`, only after the upload succeeded.

Publishing also adds the APK's signing key to the trusted apps that `/.well-known/assetlinks.json` lists. For a step-by-step release, see the platform runbook's `publish --trust`.

`hexactra android releases` lists what is published.

## 3. Install on a phone

Any signed-in person can install the app; no administrator permission is needed.

1. On the phone, open `https://<console>/settings/android-app` and sign in. The page is also reachable as **Settings → Get the Android app**, and as **Get the Android app** in the user menu (hidden inside the app itself).
2. Tap **Download APK**. Allow installs from the browser when Android asks.
   - The button asks for a signed link that is valid for ten minutes, then opens it, so Android hands the file straight to the installer.
   - The page shows the version, release date, size, notes and the SHA-256 checksum, so you can check the file.
3. Open **Hexactra Console** from the launcher. Once asset links verify, it opens the console full screen, without the browser's address bar.
4. Allow notifications when asked. Run, handoff and reminder notifications now reach the phone.

Inside the app, the same page says whether the installed build is current. The in-app banner also offers a newer release.

With nothing published, the page says so. An administrator also sees how to publish: `hexactra android release` (section 2), or upload an APK on Administration → Android app.

## 4. Notifications and deep links

### Checklist: notifications on the phone

Work through these in order; each step names how to check it.

1. **Web Push keys.** Administration → Web Push: generate the VAPID key pair and enable it. Check: the page shows the key as active.
2. **Built for this console.** `hexactra android release`, which builds with the console you are logged in to. Check: in the app, a notification shows the app's icon and name, not Chrome's.
3. **Trusted.** Administration → Android app lists the release's package and SHA-256, trusted. Publishing with `hexactra android release` does this.
4. **Verified.** Open `https://<console>/.well-known/assetlinks.json`. Check: a JSON array that names the package and fingerprint. If you see the web app's page instead, `infra/nginx/app.d/locations/android-app.conf` is missing.
5. **Allowed.** Open the app, accept the notification prompt (Android 13+ shows the system dialog), and keep notifications on in Settings → Notifications for the events you want.
6. **Test.** Administration → Android app → **Send me a test notification**. Check: it arrives as the app's own notification.

Why each step matters:
- Chrome hands the console's notifications to the app only after it verifies the app (step 4), for an APK built with the console's host (step 2).
- A subscription made inside the app is tagged `android_app` (step 5). That is what the admin test and the app-only channel deliver to.

### Events

| Event | On the phone | Opens |
|---|---|---|
| An agent needs you (`runs.needs_you`) | High urgency, one per run (a newer one replaces it) | `/inbox?run=<id>`: the Inbox with that request first, outlined |
| Run finished (`runs.finished`) | High urgency when it failed, normal otherwise; one per run | `/runs/<id>` |
| Reminders while an agent waits (`runs.needs_you_reminder`) | High urgency; replaces the request's notification and alerts again | `/inbox?run=<id>` |
| Schedule failing (`schedules.failing`) | Normal urgency, one per schedule | `/tasks` |
| Scheduled run needs attention (`tasks.preflight_failed`) | Normal urgency, one per schedule (a newer one replaces it) | The page that fixes the first problem (Fleet, Connections, Saved logins, Model tiers) |
| Health check needs attention (`tasks.health_check_failed`) | High urgency, one per task | `/runs/<id>` |
| A task now replays its learned steps (`kgraph.reuse_on`) | Low urgency, once per task | `/tasks/<id>` (Undo on the Knowledge Graph card) |

- **Buttons that act without opening the app.** Browsers show two buttons at most, so the pair depends on the request:
  - A plain confirmation can be answered with one tap: **Approve** and **Stop run**.
  - A code, a password, a choice or a sign-in always needs the app: **Remind me in 15 min** (while 20 min or more remain) and **Stop run**.
  - The service worker handles the buttons (`apps/web/src/notificationActions.ts`), so they work the same in the Android app, the installed PWA and a desktop browser.
  - It holds no session: a button carries a single-use token, valid for an hour, that can stop that one run or approve that one confirmation (`POST /api/notification-actions`).
  - An expired, used or stale button opens the run instead.
  - Stopping a run that waits for a person cancels it at once: its request is withdrawn and its browser session ends.
- **Reminders before a request expires** (`apps/api/src/tasks/reminder-schedule.ts`). The schedule comes from the request's own window, from when the agent asked to when the fabric expires the request (10 min by default, at most 24 h):
  - **Nudge:** at 25 % of the window, between 3 and 5 min after the request (E58.26: one missed notification does not cost 15 minutes).
  - **Midpoint:** only for windows of 2 h or more.
  - **Final:** 5 min before expiry (20 % of a short window), titled "Expires in N min".
  - Points closer than 3 min to the request or to each other are dropped. At most 5 reminders per request, snoozes included. With no known expiry: 5 and 60 min.
  - Example: a 10 min request reminds at 3 and 8 min; a 30 min request at 5 and 25 min.
  - **Remind me in 15 min** closes the notification quietly. The reminder comes back after 15 min, and no nudge fires in between.
  - A reminder replaces the request's notification (tag `run-<id>`) and makes sound again. The service worker adds `renotify` to pushed run notifications, because the platform's push extras have no such field yet.
  - **How it runs.** A 30 s cron only enqueues `browser.runs.remind` when a run's `remind_at` has passed. The job re-reads the request on the fabric, so an answered, cancelled or expired request is never reminded about. An unreachable fabric is tried again a minute later.
  - **Turning them off.** Settings → Notifications → **Reminders while an agent waits**. The first "needs you" notification still arrives.
- **What each request's notification did** (E58.26). The "needs you" notification of a request is dispatched in the background and awaited; its delivery rows are read, and the result is kept per handoff step as codes (table `run_step_notifications`; `run_steps` is unchanged): `notified: { at, channels: { browser, push, email } }`, each `sent`, `throttled`, `failed` or `off` (not attempted: switched off in Settings → Notifications or by policy, or no device or address; `push` covers Web Push and the Android app). The run export (`GET /api/runs/:id/export`) shows it on each handoff step. A channel that failed or was throttled is logged with the run id and counted (`app.runs.notifications.failed`, by event and channel); nothing about a notification ever fails a run.
- **Doctor: Run notifications** (`runs.notifications`). For the last 24 h: "needs you" notifications over push sent, failed and throttled, and the number of push subscriptions of each notified user (counts only: no user, address or endpoint). It warns on a failed or throttled push, or a notified user with no device. It sends nothing.
- **How a tap reaches the app.** A notification's link is a URL on the console. The app holds a verified `https://<console>` app link (the `autoVerify` intent filter that `aapt2` checks in CI), so Android opens the link inside the app rather than in the browser.
- **Payloads carry no secrets.** A request names what is asked, never an answer: codes typed into the Inbox go straight to the fabric.
- **Tests.** `apps/api/test/push-payload.spec.ts` covers the payloads, links and buttons. `apps/api/test/run-reminders.spec.ts` covers the schedule. `apps/api/test/run-reminders.db.spec.ts` covers sending, snooze and replay. `apps/web/src/__tests__/notificationActions.test.ts` covers the buttons and `renotify`. `apps/web/src/__tests__/InboxPage.test.tsx` covers the deep link.

## 5. CI

`.github/workflows/console-android.yml` runs on every change to the app. It:
- runs the unit tests;
- builds a debug APK for `https://console.example.test`;
- checks the built APK's package, launcher activity, label and host binding with `aapt2`;
- uploads the APK as an artifact.

Signed release builds in CI are an owner step. See section 9 of the platform runbook for the four keystore secrets.

## 6. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| The app shows a browser address bar | Asset links do not verify: the APK's signing key is not the trusted one, or the console is not https | `hexactra android keystore show`, then `hexactra android release` again; check `https://<console>/.well-known/assetlinks.json` |
| No push on the phone | Notifications are off for the app, or the event's `android_app` channel is off in your preferences | Settings → Notifications in the console; Android settings → Apps → Hexactra Console → Notifications |
| `... is not inside the hexactra repository` | The command ran outside the clone | Run it from the clone (its root or `console/`), or set `HEXACTRA_REPO_ROOT` to the clone. The message lists these steps and, when the CLI is linked from a clone, names it |
| `The console's dependencies are not installed`, or Gradle's `platform-core not found` | `npm ci` was never run in `console/` of this clone | `cd console && npm ci`, then run the command again |
| `EXDEV: cross-device link not permitted` during `android doctor --fix` | An older CLI staged the SDK download in `/tmp`, on another filesystem than the SDK | Update the CLI. It stages inside the SDK directory when the two differ, and says so |
| Codes from texts are not typed | The feature is off, Android's permission was withdrawn, or the text does not name the site (or came more than 10 minutes after the run asked) | Open **Text-message codes**: it says what is off. A text that does not name the site is left for you in the Inbox, by design |
| `409 RELEASE_VERSION_EXISTS` | That `versionCode` is already published, usually by a release made from another checkout or never committed | `hexactra android release` now raises `version.properties` to the server's newest release before it bumps, so run it again. `hexactra android releases` lists what is published |
| `hexactra android setup` says the SDK failed | An older CLI judged the SDK step by `doctor --fix`'s exit code, which is non-zero while the keystore is missing | Update the CLI (1.247.1+). The step now passes when the SDK checks pass; then run `hexactra android keystore init` |

## 7. Connections on a phone (E39.10)

Checked by reading the app (`app/src/main/AndroidManifest.xml`) and the web code; **not run on a device or an emulator** (none in the build environment): the checks below are the owner's.

What the code does:
- **The consent return.** Connecting or adding a permission opens the provider's consent page (`accounts.google.com`, `login.microsoftonline.com`), which is outside the app's verified origin, so the Trusted Web Activity shows it in a Custom Tab. The provider redirects to `https://<console host>/api/connections/callback/<provider>`; the launcher activity has a verified (`autoVerify`) `https` filter for the console host, so that address opens the app, and the callback answers `302 /settings/connections?connect=...`, which the Accounts and tools page turns into its banner. The flow's HttpOnly binding cookie is set by `POST /api/connections/authorize` in the same Chrome cookie jar the Custom Tab uses. The same mechanism carries the OAuth consent of the hosted-clients feature (#516).
- **The delivery editor's "Allow this account to ..."** goes through the same consent and returns to the task page it was started on (`returnTo`); a change not yet saved in the form is lost, and the dialog says so first.
- **Google's file picker** draws its dialog in an iframe on the console's own page (no pop-up window, no new tab), so a Trusted Web Activity can show it. It needs the content security policy of `docs/connections.md` and the platform's `script-src` seam, so it is not expected to open until that lands; the paste-a-link route does not depend on it.
- **File choosers and approval cards** are ordinary page content: no native file input, no new permission. Touch targets are 44 px below `sm`; dialogs are full screen on a phone.

To check on a device (and record the result in the issue): connect a Google account from **Settings → Accounts and tools** and confirm the app, not the browser, is showing the page afterwards; start "Allow this account to send mail" from a delivery; open **Choose from Google Drive**; answer a connection approval card from the Inbox; confirm each dialog can be dismissed with the system Back gesture.

## 8. Sign-in codes from text messages (E59.4)

With the owner's permission, the app reads a sign-in code from a text message sent by the site a run is signing in to, and answers that run's code request; the agent never sees the code. Owner guide, design and threat model: [phone-codes.md](../phone-codes.md).

- **Turn it on:** long-press the app's icon → **Text-message codes** (or open `hexactra-android://sms-codes`) → **Let Hexactra Console read sign-in codes from text messages**. Android asks to allow receiving text messages; then the app opens the console to approve the phone (the device flow, a personal access token kept in the Keystore-encrypted store).
- **What it reads:** only messages that arrive while it is on (`RECEIVE_SMS`; never `READ_SMS`, never the inbox), only a message with a code that names the site of a waiting code request, at most 10 minutes after the run asked. The code is taken out on the phone; only the code is sent, bound to that request (`POST /api/phone-codes/answers`).
- **Check it:** after you approve the phone, the app comes back to the screen saying **On** (or a notification opens it). The console lists the phone on **Settings → Get the Android app**, section **Text-message codes**.
- **Turn it off:** **Turn off** on the same screen, or **Remove** on Settings → Get the Android app (both remove the phone and revoke its token), or revoke the token in the console.
- **Needs an app update:** a release built from console 1.232.0 or later (`hexactra android release --bump minor`), installed on the phone.
- **Not tested on a device here:** CI runs the unit tests and builds the APK; the permission prompt and a real text are the owner's check (record it in #1295).
