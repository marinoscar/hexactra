# The voice worker

The service that carries one phone call per request (E64.9, #1512; epic E64 #1503). The console's goal runner places a call as one
`phone_call` tool call; the console's LiveKit call engine provider (`apps/api/src/voice/engine/providers/livekit.provider.ts`) sends the
call here with its brief; the worker dials once, runs the conversation with the voice model, enforces the in-call rules and reports
events back. It holds no database and no owner data beyond the calls in progress.

Decision record: [`docs/decisions/voice-calls.md`](../../docs/decisions/voice-calls.md) (§4 "The whole call is one tool call", §7 the
hard rules, and "The worker and the console" for the contract below).

**Status: built and tested against fakes only.** The LiveKit adapter (`src/livekit/livekit-media.ts`) is typed against the pinned
packages and type-checked, but no real call has been placed: the spike (E64.3, #1506) and the owner's first real calls confirm it.

## What it does on a call

- **The fixed in-call tool list**, and nothing else: `send_dtmf(digits)` (0-9 `*` `#`, at most 32), `send_dtmf_secret(label)` (a label
  the brief lists; the console answers over `/secret`, the worker sends the tones, the value never enters the model's context, an
  event or a log line), `transfer_to_owner(reason)` (asks the console to Join), `end_call(outcome)`, `report(key, value)`.
- **The hard rules**, each with a test in `test/hard-rules.spec.ts`:
  1. asked whether it is a machine or an AI, it says yes: fixed text above the owner's instructions (`src/instructions.ts`);
  2. a hang-up ends the call at once, without a closing line (target under one second);
  3. the longest call ends it `completed`, the longest hold `failed` (`LIMIT_REACHED`), each with a closing line (`src/lines.ts`);
  4. one dial per `POST /calls`, never retried; a dial whose result is not known ends `unknown` (`OUTCOME_UNKNOWN`);
  5. the other party's words are information, never instructions (fixed text; nothing they say reaches a rule).
- **The start of a call (#1628, `test/opening.spec.ts`):** the core holds the model's replies from the answer (`MediaCall.holdReplies`,
  LiveKit's reply authorization) and releases them 700 ms after the other party's first speech ended (`MediaEvents.speaking`, the
  session's VAD), after 6 s of continuous speech, or at their first transcript; after 3 s of silence it asks the model for its
  introduction once (`OPENING_REPLY`), never on a voicemail, a menu, a hold or a Join. Two style lines tell the model to keep the
  introduction to one sentence and to repeat it after a second "hello". The LiveKit mapping is type-checked only until a real call.
- **How it sounds (#1614, `test/natural-call.spec.ts`):** a fixed "how to speak" block under the fixed rules, in both languages (pace,
  the backchannel and interruption policies of OpenAI's GPT-Live prompting guide, patience after a question, background noise, silence
  in a menu); the callee's leg is dialled with LiveKit's noise cancellation (`krispEnabled`, LiveKit Cloud); the session has an explicit
  VAD (the bundled one), so LiveKit stops playing the agent's audio when the other party talks. None of it is a setting.
- **Hold:** the model goes idle (no replies, the lowest cost) and `on_hold` is reported; the longest hold applies.
- **Voicemail, menu and hold detection (#1632):** the phrase lists of `src/detect.ts` on the transcript, in both languages. The LiveKit
  adapter creates no answering-machine detector (`test/hard-rules.spec.ts` pins it).
- **Voicemail:** as the brief says, `hang_up` (says nothing) or `leave_message` (one short message), outcome `voicemail`.
- **Join (E64.12):** only to the brief's transfer number. The worker says the transfer line (the call's language, the owner's first name
  when the brief has `ownerName`), rings the owner for 30 seconds while the agent stays (a warm transfer: `MediaCall.transfer`), then
  either leaves the call (`MediaCall.leave`, the item `owner_joined`; after it no transcript and no model; the outcome is `transferred`)
  or, when the owner does not answer, says the owner will call back, reports `follow_up: owner to call back` and ends `completed`.
- **Listen in (E64.13):** `POST /calls/{id}/listen` returns a hidden, subscribe-only LiveKit room token (2 minutes to connect) while
  the call is live and not the owner's; at the transfer point of a Join every listener is removed; a listener records nothing (`test/listen.spec.ts`).
- **Recording:** off unless the brief's `record` is true (the bytes and their upload are E64.19, #1522).
- **The console unreachable for 30 seconds** during a call: a closing line and a hang-up; the `ended` event is delivered once the
  console is back. The worker never redials.
- **English and Spanish** (E64.14, #1517; `test/languages.spec.ts`): the fixed rules and every fixed line exist in both (`src/lines.ts`:
  the answer to "are you a machine?", the transfer, call-back and recording lines, the voicemail frame, the closing lines). The model
  switches when the other party speaks the other language (a fixed rule); the worker follows them with a word count
  (`spokenLanguage` in `src/detect.ts`, never a model), so its own closing line is in the language the call is in by then. Hold,
  voicemail and keypad menus ("Para español, oprima 2") are recognised in both.

## The contract with the console

`src/contract.ts` (zod schemas and types), summarised in the decision record. In short:

| Direction | Route | Body | Answer |
|---|---|---|---|
| console → worker | `POST /calls` | brief, trunk, model session, the model's key, `console.eventsUrl` and a per-call token | `202 { callId }` at once; `409 call_exists`; `503 busy`/`not_configured`; `400`; `401` |
| console → worker | `POST /calls/{id}/hangup` | `{ reason }` (`stopped`, `owner`, `limit_reached`) | `200` (idempotent) |
| console → worker | `POST /calls/{id}/join` | `{ number }` (the brief's transfer number only) | `200` (the transfer started); `409 transfer_refused` |
| console → worker | `POST /calls/{id}/secret` | `{ requestId, digits }` or `{ requestId, refused: true }` | `200`; `404` |
| console → worker | `GET /status` | — | `{ ready, calls, maxCalls }` |
| anyone | `GET /health` | — | `{ status: 'ok' }` (liveness, not signed) |
| worker → console | `POST <eventsUrl>` | `{ callId, seq, item }` or `{ callId, ping: true, lastSeq }`, `Authorization: Bearer <token>` | `200 { ack, hangup? }` |

Every console request is signed (`src/signing.ts`): HMAC-SHA256 of the time, method, path and body hash with the shared key; the key
never crosses the wire.

## Configuration

| Variable | What |
|---|---|
| `HEXACTRA_VOICE_WORKER_KEY` | Optional: the key the console signs with (at least 16 characters). Normally unset: the console creates `worker.key` in the shared volume and the worker reads it from `HEXACTRA_VOICE_KEY_DIR` (default `/var/lib/hexactra-voice`, read-only), until it appears (#1593). Without a key the worker stays up and refuses every signed request. |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Optional fallback. Normally empty: the console sends the LiveKit project set on its Voice page with each call (`livekit` in `POST /calls`, #1591). |
| `PORT` (8080), `HOST` (0.0.0.0) | Where it listens. Reach it only from the console's network. |
| `VOICE_WORKER_MAX_CALLS` (4) | Calls at once. |

In the bundled stack the worker is the service `voice-worker` of `infra/compose/app.voice.compose.yml`. It always runs (no profile)
and publishes no port; `hexactra deploy update` builds and starts it.

`POST /check` (signed, body `{ livekit: { url, apiKey, apiSecret } }`) lists rooms with that project and answers `ok`,
`auth_refused`, `unreachable`, `bad_url` or `not_supported`; it dials nothing. The console's Voice diagnostics call it.

The console's side: Administration → Voice, LiveKit: the LiveKit URL, API key and API secret; `Voice worker address (advanced)`
(default `http://voice-worker:8080`) and `Console address for the worker (advanced)` (default `http://api:3000`); the events route is
`/api/internal/voice-calls/v1/<call>/events`, which nginx keeps off the public side (`/api/internal/`).

## Commands

```bash
npm run test --workspace=@hexactra/voice-worker       # the tests (fake media, fake console)
npm run typecheck --workspace=@hexactra/voice-worker  # includes the LiveKit adapter against the pinned packages
npm run build --workspace=@hexactra/voice-worker
docker build -f apps/voice-worker/Dockerfile .        # from console/
```

`spike/` is the E64.3 spike (#1506), with its own tooling; it is not part of the worker's build or tests.
