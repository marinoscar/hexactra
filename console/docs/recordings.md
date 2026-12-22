# Run recordings (epic #755)

A run can keep a **video** of its browser tab. The owner switches it on per task (or per manual run), watches it on the run page, and an admin decides how long recordings are kept. Decision record: [`docs/decisions/run-recordings.md`](../../docs/decisions/run-recordings.md).

In short:

- **Off by default.** Task form → **Recording** section → **Record a video of each run**; New run → **Record a video of this run**; a chat's settings (⋮ → Chat settings) → **Record a video of this chat's runs** (#906); or a benchmark's **Record video** tick per policy and **Record all** (the trial runs of the ticked policies, #845; the benchmark-wide `recordVideo: true` of #841 records every policy). The choice is fixed on the run when it is created (`runs.record_video`, from the task's `recordVideo` or the start request's `record`); a task parameter, an agent policy, a page or the model cannot turn it on. MCP tools neither show nor set it.
- **Continuous, not masked.** The extension records the session tab with a CDP screencast and encodes it to VP8; the console turns it into a WebM file. **The video is not masked**: a card number or an address on the page is visible. Typed passwords show as dots, as on screen. This is the one exception to "every stored image is masked" ([runs.md](runs.md#what-is-masked)), and the recording is **not part of the trace**.
- **Owner-only.** Played on the run page through a 15-minute signed link. Never in a JSON or PDF export, a delivery, run files, an agent tool, the model's context or the MCP server.
- **Retention.** Admin → Browser agent → **Run recordings**: delete after N days (default **30**) or keep indefinitely. A nightly job enforces it. Deleting a run deletes its recording.
- **Never changes a run.** A recorder error marks the recording `failed`; the run's result is unchanged.

## How a recording is made

| Step | Who | What |
|---|---|---|
| Start | Runner host (`runner/host/recorder-port.ts`) | When the browser session is ready and the snapshot says `recordVideo`, it creates a `run_recordings` row (`recording`) and sends `record_start` to the fabric. |
| Capture | Extension (`src/recorder.ts`, offscreen document) | `Page.startScreencast` (JPEG quality 92, the tab's real size up to 1920 px wide, at most 15 frames a second) → WebCodecs `VideoEncoder` (VP9 where the node's Chrome encodes it, else VP8 at a higher rate; a key frame at least every 2 s) → whole records of the `HXR1` framed stream (`apps/chrome-extension/src/recording-format.ts`). A steady timeline: see below. |
| Pull | Runner host | Every 10 s, `record_pull` returns the bytes written since the last pull (at most 8 MiB). Each chunk is stored as a part object `run-recordings/<user>/<run>/part-NNNNN.hxr`. |
| Stop | Runner host | When the run ends (done, failed, stopped, crashed) or `maxMinutes` is reached: `record_stop` returns the last bytes; the row becomes `processing` and the finalize job is queued. |
| Finalize | Job `browser.recordings.finalize` | Reads the parts in order and muxes them into one `recording.webm` with its duration and cues (seekable), deletes the parts, sets `ready` with its size, duration, `frames` and `longestGapMs` (or `failed`). |

The recorder's fabric calls are read-only and made by the runner host, like trace screenshots; they are not agent tools, take no budget and are not seen by the stall detector.

### A steady timeline (#1289)

Chrome's screencast sends a frame only when the page paints, and only for a tab in front. The first recordings jumped 35–56 s: while the page stood still (the run waited for the owner's answer), while the run worked in a new tab (the recorded tab was behind it), and after anything that stopped the screencast (an upload's `Page.disable` on the same debugger session). The recorder now:

- **follows the tab in front** of the recorded tab's window (a popup, a link opened in a new tab, a tab switch), a tab Chrome replaced (prerender), and the window's next tab when the recorded one closes;
- **re-arms the screencast** after a navigation, after a detach it did not ask for (a command that timed out) and whenever no screencast frame came for 2 s; only the person's own "Cancel" on the debugging bar ends a recording (`detached`);
- **never stands still more than about a second**: with no frame for 0.7 s it captures the tab (`Page.captureScreenshot`) or, when that cannot answer (a JavaScript dialog, a hidden tab), repeats the last picture. While the page moves it keeps up to 15 frames a second;
- acknowledges every frame at once and counts every frame it leaves out (`droppedFrames`: the frames of a burst over 15 a second, frames while paused, frames the encoder could not take).

The recording entry (`GET /api/runs/:id/recording`) reports `frames` and `longestGapMs` of the finished video. Measured in real, headful Chrome (`apps/chrome-extension/tests/recorder-real-chrome.test.ts`: a spinner, a cross-site navigation, a still page, a new tab, a dialog and an upload's `Page.disable`): longest gap 11.1 s before, 1.0–1.3 s after.

### Nothing is kept out of a recording

A recording withholds nothing (the owner's decision, #882). Every frame of the tab is kept, also while the fabric types a secret or a saved value, while a password or card field has focus, and while a secret or sign-in request is open. What is typed into the page can be seen: a one-time code, a username, a card number. A password field shows dots, as on screen. Everything else on the page is in it too: names, addresses, balances, a document the agent opened.

The recording is held (no frame kept) only while the owner has paused the run; it goes on while the run waits for the owner's answer.

**Watched live (#1359).** The live view (#1300) and the recording share the tab's one screencast. If the owner watches the run from its start, the live view's screencast runs first; the recorder stops it and starts its own, and the live view takes its frames from the recording. Before this fix, Chrome refused the second screencast ("Screencast is already active") and the video failed with `start_failed`. A start that still fails keeps its reason: `screencast_busy` (a node whose extension predates the fix; its next automatic update fixes it) or `start_failed`. A recording the tab already has (a start whose answer was lost) is adopted (`recording_active`). Real-Chrome test: `apps/chrome-extension/tests/recorder-real-chrome.test.ts`.

**Limits.** The recording follows the tab that was active when it started; a page the agent opens in a new tab is not in the video. A run whose browser restarted (a new session) continues in a new recording, and the video skips the time in between (`note: restarted`).

### When there is no video

The recording is made on the browser node, so the node must be as new as the console: the console's deploy updates the console and the fabric, **not** the node's agent and extension.

| The card says | Why | Fix |
|---|---|---|
| "can't record video yet … older than this console" (`node_outdated`) | The node's host agent or extension does not know the record actions | On the node: `hexactra agent update`, then restart its browser (Chrome also updates the policy-installed extension by itself within a few hours). Run again. |
| "did not start recording" (`start_failed`) | The node answered the start with an error and the recorder kept trying | `hexactra agent doctor` on the node; then as above |
| "This browser can't record video" (`encoder_unavailable`) | The browser has no offscreen documents or no WebCodecs | Update Chrome on the node |
| "Nothing was recorded" (`empty`) | The run had no browser session, or ended before the first frame | — |

## Statuses

| Status | Meaning |
|---|---|
| `recording` | The run is working; parts are being stored. |
| `processing` | The run ended; the finalize job is joining the parts. |
| `ready` | One `recording.webm`; playable. |
| `failed` | The extension could not record (no WebCodecs, tab closed, storage error). `error` holds a short code; the run is unaffected. |

No row is created when storage is not configured (the Doctor check `runs.trace_storage` already warns about that).

## Watching and deleting

| Route | Permission | What |
|---|---|---|
| `GET /api/runs/:id/recording` | `runs:read`, owner | The recording's status, size, duration, `expiresAt` (from the policy), or 404. |
| `POST /api/runs/:id/recording/link` | `runs:read`, owner | A signed playback URL valid for 15 minutes. |
| `GET /api/recordings/:token` | the signed link | Streams `video/webm` with HTTP Range (206), `Cache-Control: no-store`. |
| `DELETE /api/runs/:id/recording` | `runs:delete`, owner | Deletes the recording and its objects; audited as `runs.recording_deleted`. |

The run page shows a **Recording** card: the player, the status, "This video is not masked", the date it will be deleted, and Delete. There is no MCP tool and no SDK or CLI command for a recording ([parity.md](parity.md)).

## Retention

System settings namespace `recordings` (`/api/system-settings`, `system_settings:write` to change):

| Field | Default | Meaning |
|---|---|---|
| `keepDays` | `30` | Delete a finished recording this many days after it was made (1–3650). `null` keeps recordings indefinitely. |
| `maxMinutes` | `60` | The longest one recording can be (1–480). The recorder stops at this length; the run goes on. |

The job `browser.recordings.retention` runs daily at 03:30 (the `@Cron` only enqueues it). When `keepDays` is set, it deletes `ready` and `failed` recordings whose `createdAt` is older than `keepDays`, 500 at a time, at most 50,000 per pass; it never touches a `recording` or `processing` one. Rows are deleted first, objects after commit; a storage error logs a count and does not keep the row. The totals are in the audit event `runs.recordings_purged`. Expiry is computed when the job runs, so shortening `keepDays` applies to recordings already stored. The Doctor check `runs.recordings_retention` warns when the job has not succeeded for 48 hours.

A run's recording also goes with its run: deleting a run by hand, by filter or by run retention removes the recording objects too.

## Size

Measured on real-site screenshots in a 1920 px tab (#1289): about **5 MB per minute** (1918×998, VP9, about 2.2 frames a second on average, a key frame every 2 s); the same run at the old settings (1280 px, VP8, changed frames only) was 1.2 MB per minute and skipped up to 7 s. Expect roughly **3–10 MB per minute**, more while a page moves a lot (an animation, a video): the encoder's ceiling is about 4.7 Mbit/s for 1920×1080 VP9 (about 35 MB per minute, never sustained on an ordinary site). One hour, the default cap, is typically 200–600 MB. With `keepDays` at 30 and a few recorded runs a day, plan for a few GB of object storage; lower `keepDays` or `maxMinutes` to keep less.

## Call audio (E64.19, #1522)

The audio of a phone call the agent placed (epic E64, #1503) follows the same rules as a run recording: opt-in, **not masked**, owner-only,
never in an export, a delivery, run files, agent storage, an agent tool, a model's context or Hexactra's MCP server.

- **Opt-in.** Only when the run's `record_calls` is on (the task's **Record call audio**, or the start request's `recordCalls`). The console
  decides per placed call: the call engine asks `CallRecordingsService.handle`, which returns nothing for a run that does not record calls,
  and without a handle the worker records nothing.
- **Announced.** When it records, the worker says the fixed recording line first, as the call's first agent turn, and starts recording
  only after it was said. The worker reads that from the live model's own words as it speaks (`waitSaid`, #1624), so more speech in the
  same breath does not hold it up. Not said within 30 seconds: nothing is recorded (`announcement_failed`).
- **By its own handle.** The worker uploads the audio (16 kHz mono PCM) in parts of 10 seconds, in order, to
  `POST /api/internal/voice-calls/v1/recording/parts/<n>` with a short-lived signed upload handle for that one call (never the call's
  event token; never on an event envelope). `…/recording/complete` ends it: the parts are joined into one WAV file at
  `call-recordings/<userId>/<callId>/audio.wav` and the parts deleted. A recording the worker never completed is finished by the nightly
  retention pass from the parts it has (`worker_lost`).
- **Stops** at the transfer point of a Join (`joined`): the owner's part of the call is never recorded; and at the administrator's
  longest recording (`max_length`).
- **A recorder error never changes a call or a run**: the call goes on and the recording row gets a `note`.
- **Playback**: the Call card's **Play recording** asks `GET /api/runs/{id}/calls/{callId}/recording`, which answers the status and a
  15-minute signed link (`/api/call-recordings/<token>`, HTTP Range) to the owner only. `DELETE` on the same path deletes it (audited as
  `runs.call_recording_deleted`).
- **Retention**: the same `recordings.keepDays` and the same nightly job (`browser.recordings.retention`) delete call audio. Deleting a run
  deletes the audio of its calls; deleting the user deletes all of it.
- **Owner testing (deferred)**: the LiveKit side (the agent's and the callee's tracks mixed with rtc-node's `AudioMixer`) is typed against
  the pinned packages but not yet run on a real call.
