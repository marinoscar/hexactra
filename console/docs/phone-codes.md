# Sign-in codes from text messages (E59.4, #1295)

A site that signs you in with a code by text message (AT&T, Marriott, your bank) used to need you: the run asked "the code the site texted you", and you typed it into the Inbox. With your permission, the **Hexactra Android app** on your phone now reads that code from the text and hands it to the run that asked. You do nothing; the agent never sees the code.

## Turning it on

1. Install the Android app and open it once (the [Android app runbook](runbooks/android-app.md), section 3). The app needs the release that has this feature (console 1.232.0 or later, Android app built from it).
2. Long-press the app's icon and choose **Text-message codes** (or open `hexactra-android://sms-codes` on the phone).
3. Tap **Let Hexactra read sign-in codes from text messages**.
   - Android asks whether the app may receive text messages: allow it.
   - The app opens the console to approve this phone (the device flow): check the code it shows and approve. The app gets a personal access token, kept encrypted on the phone.
   - Once you approve, the app comes back to this screen saying **On** (#1458). Where Android does not let the app come forward from the background, a notification "Text-message codes are on" opens the screen instead; the screen withdraws it. The approval is picked up even if you left the screen. While it waits, the button reopens the same approval page; it never starts a second one (#1381).
   - If the screen offers **Keep this working when the app is unused**, tap it and switch off Android's **Manage app if unused** (Pause app activity if unused). Otherwise Android may remove the text-message permission after a few months and codes stop.
4. **Check it in the console:** Settings → Get the Android app, section **Text-message codes**, lists each paired phone, when it was paired and when it was last used (#1458). With none, it says how to turn it on.
5. **Turn off** on the same screen removes the phone from the console, revokes its token and stops looking at messages. **Remove** on Settings → Get the Android app does the same from the console, the token included. Revoking the token in the console (Settings → Access tokens) stops it too.

Nothing is read until step 3, and nothing is read after you turn it off.

## What happens during a run

1. The agent clicks "Text me a code" on the site; the site texts your phone.
2. The agent asks you for the code (a `code` request with a secret answer). Because you have a phone with this on, the console records **the site the browser is on** (its registrable domain, e.g. `att.com`), read from the browser before the request opens, never from the model or the page's text.
3. Your phone hears the text **as it arrives**. A text with no code in it is dropped at once. For a text with a code, the phone asks the console which code requests are waiting (the site and when it was asked; nothing else), for up to 2 minutes.
4. The phone sends the code only when:
   - the text names the waiting request's site (`AT&T` or `att.com` for `att.com`; a whole word: "attempt" is not AT&T),
   - it arrived at most 2 minutes before and 10 minutes after the run asked,
   - exactly one waiting request matches (two match: nothing is sent).
5. The console answers that request on the channel `phone_sms.<site>`. The browser types the code (`type_secret`), exactly as when you type it in the Inbox. The run's trace says **Answered by your phone (a text message from att.com)**.
6. Anything else (no text in 2 minutes, a text from another site, a request older than 10 minutes) changes nothing: the request waits in your Inbox and notifications as before, and you can answer it there at any time.

## What leaves the phone

Only the code, with the id of the request it answers and the request's site (the console's own value, sent back). **Never** the message, its sender, its time or any other message. The app has no permission to read your messages (`READ_SMS`); it only receives a message while it arrives (`RECEIVE_SMS`). No log line on the phone or in the console holds a message or a code.

## Why not the SMS User Consent API

Google's SMS User Consent API needs no SMS permission and asks for a tap per message, which is the better design where it works. It does not work here:

- It hears only a message that arrives **after** the app starts listening, for five minutes. The site texts the code when the agent clicks "Text me a code", usually before the run asks you; the phone cannot know a run is about to sign in.
- The app has no channel of its own from the console to the phone (the console's notifications reach the phone through Chrome, which hands them to the app's notification area; no app code runs). So it cannot start listening at the right moment.
- The consent prompt is an activity in front of whatever you are doing, and it needs Google Play services.

The narrowest permission that works is `RECEIVE_SMS`: the app sees a message only while it arrives, only while you have the feature on, and decides on the phone. It never reads the inbox. Android asks you for it, after your tap on the permission screen. The APK is installed from your console, not Google Play; Play's SMS policy would require a declaration for this permission.

## The API (the app's own)

All five routes are `/api/phone-codes/*`, for the paired app's personal access token (`docs/api-reference` lists them; they are not part of the CLI or MCP: `packages/shared/capabilities.json`, `restExempt`).

| Route | What it does |
|---|---|
| `POST /api/phone-codes/devices` `{ label }` | The paired app registers itself with its own token (a browser session is refused, `phone_token_required`). |
| `GET /api/phone-codes/devices` | Your phones (never a token). |
| `DELETE /api/phone-codes/devices/{id}` | Turns a phone off and revokes its personal access token (the phone's Turn off, or Remove on Settings → Get the Android app). |
| `GET /api/phone-codes/pending` | The code requests the phone may answer now: `[{ questionId, site, names, askedAt }]`. Only the registered token (`phone_not_paired` otherwise). |
| `POST /api/phone-codes/answers` `{ questionId, site, code }` | Answers one request. Refused: another site (`site_mismatch`), a request that was not asked for a phone, or another owner's (`question_not_found`), older than 10 minutes (`phone_window_passed`), already answered by a phone or anyone (`already_answered`). One code per request: a second one is refused even when the first was wrong. |

Errors carry `details.reason`. Tables `phone_code_devices` (the phone: owner, token id, name, last used) and `phone_code_asks` (a request's site and when a phone answered it); neither holds a code. Code: `apps/api/src/questions/phone-codes/`, `apps/android/app/src/main/kotlin/com/enterpriseapp/android/sms/`.

## Threat model

| Threat | What stops it | What does not |
|---|---|---|
| **A hostile text** (a phishing text with a code, a text from a look-alike sender) answers a request | The phone sends a code only for a request that is **waiting**, of the **site the text names**, asked **at most 10 minutes** before (a text arriving up to 2 minutes before the request counts). The console checks again: the request must be its owner's, a `code` request asking a secret, recorded for a phone, for the **same site** the server read from the browser, within 10 minutes, and not answered yet. One code per request. | A text that names the right site and arrives in the window, while that site's request waits (an attacker who knows you are signing in to AT&T right now and texts you first). The worst it does is type a wrong code into AT&T's own page: the site refuses it, and the agent asks you. |
| **A request that was not asked** | The phone answers only a request the console lists; the console lists only requests its runner recorded a site for, from the browser. A text alone creates nothing. | Nothing. |
| **Another site's request** | Site match on the phone (the text names the site) and on the console (the request's recorded site equals the site the phone answered for). | A text that names two sites, for two waiting requests: nothing is sent (ambiguous). |
| **The model sees the code** | The code goes to the question broker, which forwards it to the fabric in the one answer call and stores `valueWithheld`; the fabric types it (`type_secret`). The model is told a secret is ready, as for a code you type. | A page that shows the code back after it is typed (the typed-secrets filter covers read-backs, [security-secrets.md](security-secrets.md)). |
| **Another credential answers as the phone** | Only the personal access token the phone registered with lists or answers; the owner's other tokens, a browser session, an AI app's OAuth token are refused. Only the phone's route records the `phone_sms` channel; any other answer route that claims it records `api`. | A thief of the phone's token (it is Keystore-encrypted on the phone): revoke it in the console, or turn the phone off. |
| **The message leaks** | It never leaves the phone and is never logged (a unit test scans the app's log lines; the db spec scans the console's logs for the code). | Android itself, other apps with SMS permissions, and your carrier see your texts, as always. |

## Tests

- `apps/api/test/phone-codes.db.spec.ts`: pairing with the app's token only; the pending list (site, names, time; nothing of the run); the answer once, on `phone_sms.att.com`, to the fabric, never stored, returned or logged; the run resumed; the trace line; refusals for another site, a request not asked for a phone, another owner's, one past 10 minutes, a second code, another token; the runner records the site from the browser only for an owner with a phone.
- `apps/android/app/src/test/kotlin/com/enterpriseapp/android/sms/`: code extraction on AT&T and Marriott messages (and not a year, a price, a phone number), the site match, the window and the ambiguity rule (`SmsCodeRulesTest`); what the upload holds (`SmsCodeWireTest`); `RECEIVE_SMS` without `READ_SMS`, the receiver protected by `BROADCAST_SMS`, no log line with a message or a code (`SmsPermissionTest`). They run in CI (`.github/workflows/console-android.yml`). There is no emulator in CI, so no instrumented test: the permission prompt and a real text were not exercised on a device.
