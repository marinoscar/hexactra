# Decision: phone calls, a tool family of the one agent loop

**Status:** accepted (E64.1, #1504, epic E64 #1503), 2026-12-14. **Scope:** a new agent package, the runner host, a new console module (`src/voice/`), a new service (the voice worker), the console web app, Hexactra's MCP server. Threat model: [security-voice.md](../security-voice.md) (final for the controls as built, E64.22, #1525). Owner guide: [phone-calls.md](../phone-calls.md).

The agent places a phone call for its owner, talks to a person or a phone menu in English or Spanish, and reports back. This record turns the epic's research and the owner's decisions into one place every later issue reads. It is written before any code.

Every statement below says how it was established:

- **[owner]**: the owner's own decision, with its date.
- **[decided]**: a choice this record makes, from the epic's reasoning.
- **[research]**: from the epic's research (vendor blogs and secondary write-ups, read on 2026-12-14). **Nothing marked [research] is a fact until E64.3 (#1506) measures it on a real call.** Every model name, price, delay and provider feature in this record is marked "to be confirmed by E64.3".

The issue that implements each rule or setting is named next to it. The E64.x numbers map to issues as in the epic's Children table: E64.2 #1505, E64.3 #1506, E64.4 #1507, E64.5 #1508, E64.6 #1509, E64.7 #1510, E64.8 #1511, E64.9 #1512, E64.10 #1513, E64.11 #1514, E64.12 #1515, E64.13 #1516, E64.14 #1517, E64.15 #1518, E64.16 #1519, E64.17 #1520, E64.18 #1521, E64.19 #1522, E64.20 #1523, E64.21 #1524, E64.22 #1525, E64.23 #1526.

## 1. Decision

**Phone calls are a tool family of the one agent loop**, not a new app and not a subsystem. [owner, 2026-12-14] The goal runner (`console/apps/api/src/runner/`) gains one tool, `phone_call`, in a new toolset package, beside the browser, web and files toolsets. A run can find a bill in the browser or in mail, then call to dispute it, in one run, with one Stop, one audit trail and one result. The agent loop, Stop, takeover, secrets, tasks, schedules and the OAuth MCP server already exist; the phone reuses them.

The phone is **off by default at every level** (the administrator's `voice.enabled`, the owner's Phone switch, a hosted app's `allowCalls`). **Off means unchanged:** with voice off at any level a run is byte-identical, and `console/apps/api/test/runner-characterisation.db.spec.ts` passes unchanged (every child; proved in E64.23, #1526).

Calls reuse Tasks and Runs; Fleet is unchanged. A run needs no browser (`Task.needsBrowser` is `auto`; `Run.sessionId` and `hostId` are optional), `RunStep` is generic, and `Task.recordVideo` with `RunRecording` is the pattern for call audio. A call needs no node. [decided]

### Code homes

| Home | What lives there | Issue |
|---|---|---|
| `console/packages/hexactra-voice-agent` (`@marinoscar/hexactra-voice-agent`) | The `phone_call` tool, the phone family and its how-to, the `phone_number` gate, `VoicePort`, the `CallBrief` and `CallResult` schemas, the given-numbers extractor, fakes. Imports only the harness, `zod` and `node:` built-ins. | E64.5 (#1508), extractor E64.10 (#1513) |
| `console/apps/api/src/voice/` | The provider interfaces (one per kind), one file per provider, the registry, the capability table, the closed error codes, the call events, settings, diagnostics, the calls service (`voice/calls/`). Copies the shape of `console/apps/api/src/web-search/`. | E64.4 (#1507), E64.6 (#1509), E64.7 (#1510), E64.8 (#1511), E64.15 (#1518) |
| `console/apps/api/src/runner/host/` | `voice-availability.ts` (when the tool is offered) and `voice-port.ts` (the binding of `VoicePort`). | E64.10 (#1513) |
| `console/apps/voice-worker/` | The voice worker service: one call at a time per request, under a brief, with the call engine, the voice model session and the fixed in-call tool list. Holds no database and no owner data beyond the call in progress. | E64.3 spike (#1506), E64.9 (#1512) |

## 2. Four kinds of provider

The owner asked that every component be replaceable. [owner, 2026-12-14] The voice model market changed during the research (see the model name below), which proves the point. Each kind is an interface in `console/apps/api/src/voice/`; a provider is one file and one registry line (`voice.registry.ts`); a provider passes its kind's conformance kit. Keys are resolved on the server at the moment of the call through `console/apps/api/src/service-credentials/` under `voice.<kind>.<id>`, as web search resolves `web_search.<id>`, and never reach a model, a step, a log, a span, an export or a diagnostic (E64.4, #1507).

| Kind | What it does | First provider | What a provider file exports | Issue |
|---|---|---|---|---|
| **Telephony** | The connection to the phone network: the number calls come from, the trunk the engine dials through. | Telnyx | A `TelephonyProvider`: `id`, `label`, `credential` (`api_key` or `sip_login`), `hosts`, `estimatedCostPerMinuteUsd`, `dialConfig(auth)` returning data only (trunk address, login reference, caller number in E.164, region), `diagnose(auth, signal)`. | interface E64.4 (#1507), Telnyx E64.7 (#1510) |
| **Voice model** | Hears and speaks on the call. | OpenAI | A `VoiceModelProvider`: `id`, `label`, `kind` (`speech_to_speech` or `chained`), `languages` (`en`, `es`), `credential`, `hosts`, `estimatedCostPerMinuteUsd`, `sessionConfig(req)` (model id, voice, language, turn detection, the in-call tool definitions; no audio pipeline), `diagnose`. | interface E64.4 (#1507), OpenAI E64.8 (#1511) |
| **Call engine** | Carries the audio: joins the telephony leg and the model session, turn-taking, interruptions, keypad tones, transfers. Runs in the voice worker. | LiveKit (LiveKit Agents) | A `CallEngineProvider`: `id`, `label`, `capabilities` (section 3), `placeCall(brief, deps)` returning a `CallHandle` (`events`, `hangUp(reason)`, `join(number)`, `listenLink()`), `diagnose`. | interface E64.4 (#1507), LiveKit and the worker E64.9 (#1512) |
| **Storage port** | Where call audio goes when the owner switched recording on: the console's object storage, under a key built from ids (`call-recordings/<userId>/<callId>`), uploaded in parts by a short-lived authorized handle, never inside a control message. | The console's existing object storage (as `RunRecording`) | No provider file of its own in v1: the worker uploads through the handle the console gives it; the console stores the bytes. | E64.19 (#1522) |

**The call engine interface is coarse, and experimental until a second engine exists.** [decided] It says "place this call with this brief, send events, return the outcome"; it does not abstract audio streams, which would be costly and gain nothing. Its header comment says so (E64.4, #1507). A second engine (for example Pipecat) is a later one-file issue that will show whether the interface is right.

The contract between the console and the worker (`POST /calls`, the event route with a per-call token and sequence numbers, `hangup`, `join`, `secret`, the 30-second unreachable rule) is below (E64.9, #1512).

### The worker and the console

E64.9 (#1512). [decided] The worker is `console/apps/voice-worker/` (`@hexactra/voice-worker`, Node 24, its README); the console's side is `console/apps/api/src/voice/engine/` (the LiveKit provider `providers/livekit.provider.ts`, the event line `voice-worker-link.ts`, the internal route `voice-worker-events.controller.ts`). The shapes are `apps/voice-worker/src/contract.ts`; keep both sides in step.

| Direction | Route | What | Answer |
|---|---|---|---|
| console → worker | `POST /calls` | The brief (the engine's `CallBrief`: number, language, goal, facts, instructions, limits, transfer number, `record`, `voicemail`, `onOutOfBrief`, secret labels, opening line), the trunk (address, caller number, region, a SIP login when the trunk needs one; never the telephony provider's API key), the voice model session (`VoiceSessionConfig` with the fixed in-call tools) and its key, the console's event address and a per-call token | `202 { callId }` at once. `409 call_exists` (a call id is used once, ever), `503 busy` or `not_configured`, `400`, `401` |
| console → worker | `POST /calls/{id}/hangup` | `{ reason }`: `stopped`, `owner`, `limit_reached` | `200`, idempotent; the call ends without a closing line |
| console → worker | `POST /calls/{id}/join` | `{ number }`: the brief's transfer number, and no other | `200`; `409 transfer_refused` |
| console → worker | `POST /calls/{id}/secret` | `{ requestId, digits }` (0-9 `*` `#`, at most 32) or `{ requestId, refused: true }`: the answer to one `send_dtmf_secret` ask (E64.11, #1514) | `200`; `404` when no such ask waits |
| console → worker | `GET /status` | — | `{ ready, calls, maxCalls }` (diagnostics, and the check before a dial) |
| worker → console | `POST /api/internal/voice-calls/v1/{id}/events` | `{ callId, seq, item }`, `item` one of `event` (a `CallEvent`), `secret_request` (`requestId`, `label`), `transfer_request` (`reason`), `report` (`key`, `value`); or a ping `{ callId, ping: true, lastSeq }`. `Authorization: Bearer <the per-call token>` | `200 { ack, hangup? }`; `409 { expected }` for a number past the next; `401` for a wrong token; `404` for a call this process does not hold |

- **Authentication.** Every console request is signed: HMAC-SHA256 over the time, the method, the path and the body's SHA-256, with a key the API creates once in a private volume shared only with the worker (or `HEXACTRA_VOICE_WORKER_KEY` when set; #1593); a request more than five minutes off is refused. The key never crosses the wire. The per-call token is random, names one call, is kept by the console as its SHA-256 only, and authenticates only that call's events. The LiveKit project (URL, API key, and the API secret held as the service credential `voice.engine_livekit`) is set on the Voice page and sent in the signed body of each call, for that call only (#1591: the owner configures nothing in `.env`). The route is under `/api/internal/`, which nginx answers 404 for on the public side.
- **Order and delivery.** Items are numbered from 1 and sent one at a time; the console acknowledges each; the worker retries one until it is acknowledged (back-off up to 2 s), the console acknowledges a repeated number again and drops it. A hang-up the console asked for is also carried on every acknowledgement, in case its `/hangup` was lost. The worker never redials: it only delivers.
- **One dial.** `POST /calls` dials once and never retries. A dial whose result is not known ends `unknown` (`OUTCOME_UNKNOWN`). The console checks `GET /status` first (nothing is dialled by it), and a `POST /calls` whose answer it did not get is `OUTCOME_UNKNOWN` to the runner, never a retry.
- **The console unreachable.** A ping goes out every 5 seconds while nothing else waits. If the console has not answered for **30 seconds** during a call, the worker says a closing line and hangs up (`failed`, `PROVIDER_UNREACHABLE`), then delivers what is left when the console is back (for up to 10 minutes). If the worker sends nothing at all for 60 seconds, the console ends the call's events: an outcome it does not know (`unknown`).
- **The in-call rules in the worker** (§4, §7): the fixed rules come first as system text above the owner's instructions, which are fenced (rules 1 and 6); a hang-up ends the call at once; the longest call ends it `completed` and the longest hold `failed` (`LIMIT_REACHED`), each with a closing line; on hold the model is idle (`on_hold`); a voicemail is hung up on or gets one short message, as the brief says; Join takes only the brief's transfer number, after which nothing is transcribed; recording starts only when `record` is true. A released secret is sent as tones, scrubbed out of every later turn and report, wiped at the end, and never in an event, a log line or a message to the model (each with a test in `apps/voice-worker/test/`).
- **What the runner binds** (E64.10, #1513): `CallEngineDeps.inCall` (`releaseSecret`, `transferRequested`, `reported`) and `CallHandle.reported()`. The event channels live in the memory of the API process that placed the call: with more than one API process, the worker's callback address must reach that process.
- **Capabilities** of the LiveKit provider are provisional (transfer, keypad tones, voicemail detection and Listen on) until the owner's real calls (§11) confirm them.
- **Listen in** (E64.13, #1516): `POST /calls/{id}/listen` makes the worker, which alone holds the LiveKit project's key, mint a room token that can subscribe and cannot publish or send data, hidden from the other participants, valid 2 minutes to connect (`apps/voice-worker/src/livekit/listen-token.ts`). The console hands it to its owner's browser once (`POST /api/runs/{id}/calls/{callId}/listen`, audited as `runs.call_listened`) and keeps it nowhere. At the transfer point of a Join every listener is removed (and removed again until the last token expired); the end of the call deletes the room.

**What the research says about the first providers** (each item to be confirmed by E64.3):

- Telnyx owns its network, which may mean less delay, and costs about half of Twilio per minute; at personal volume the difference is cents per call. Telnyx and LiveKit document how to connect them. *(to be confirmed by E64.3)*
- A number bought from the provider gets the top caller-ID trust rating ("A" attestation); a number only verified (the owner's mobile) gets "B". The agent calls from a bought number. *(to be confirmed by E64.3)*
- OpenAI's outgoing phone calls were reported to go through a newer "Live API" (`gpt-live-1`) rather than the Realtime API named earlier. Implementers read the provider's current documentation and never trust a model name in an issue. *(model name, API and whether it connects through LiveKit or directly: to be confirmed by E64.3)*
- Speech-to-speech models take about 300–600 ms per turn; chained setups (speech-to-text, a text model, text-to-speech) about 700–1200 ms. *(to be confirmed by E64.3)*
- Cost ranges from $0.05 to $0.46 per minute; a 10-minute call from about $0.50 to $4.60. Time on hold is the largest driver. *(to be confirmed by E64.3)*
- LiveKit Agents handles turn-taking, interruptions, keypad tones and transfers. Its Node SDK lags its Python SDK (about half the plugins; voicemail detection in Node not confirmed). LiveKit's own phone numbers only take incoming calls. *(to be confirmed by E64.3)*
- Twilio, generic SIP, Gemini Live, a chained or local voice model and a second call engine are each a later one-file issue (deferred).

## 3. Capability table

Each call engine declares, in `voice.capabilities.ts`, what it supports (E64.4, #1507):

| Field | Meaning |
|---|---|
| `telephony` | The telephony provider ids it can dial through |
| `voiceModels` | The voice model provider ids it can run |
| `transfer` | It can transfer the call to the owner's number (Join, E64.12 #1515) |
| `dtmf` | It can send keypad tones (`send_dtmf`, `send_dtmf_secret`) |
| `voicemailDetection` | It can tell a voicemail greeting from a person |
| `listen` | It can give the owner a listen-only access to a live call (E64.13 #1516) |

`validCombinations(registry)` computes the telephony × voice model × engine triples that work. **Settings offer only valid combinations** (the admin Voice page, E64.15 #1518). The LiveKit provider's capabilities reflect what the spike proved, not what the vendor claims (E64.9 #1512, from E64.3 #1506). The web shows Join only when `transfer` is true and Listen only when `listen` is true (E64.18 #1521).

## 4. The whole call is one tool call

**Owner's decision, 2026-12-14.** [owner]

**The rule.** A phone call is **one** tool call: `phone_call`. It is registered once through `registerRunTools`, runs only through `executeTool` (Stop and Pause checked first, then the gates, the span), and is **intent-recorded** before the dial as a commit-class action. Everything that happens on the line, from the first ring to the hang-up, happens inside that one tool call.

**The reason.** `executeTool` checks the owner's Stop before every tool and records the step. A live call cannot wait for a round trip to the runner and a model round for each keypad press or transfer: that would leave seconds of silence on the line, the other party would hang up, and a phone menu would time out. The research documents both pitfalls of a supervisor on a live call: one that blocks leaves silence; a tool fired on a half-heard sentence can be wrong.

**What replaces `executeTool` inside the call.**

1. **A fixed in-call tool list.** The voice model on the call gets these five tools and nothing else (E64.9, #1512):
   - `send_dtmf(digits)`: keypad tones, digits `0-9*#` only, at most 32;
   - `send_dtmf_secret(label)`: the worker asks the console for a saved value by label and sends it as tones; the value never enters the model's context, a transcript or an event (E64.11, #1514);
   - `transfer_to_owner(reason)`: Join, started by the agent (E64.12, #1515);
   - `end_call(outcome)`;
   - `report(key, value)`: a fact for the result (for example `confirmation_number`).
   No in-call tool dials a number, reads a page, sends a message or reaches any other Hexactra tool.
2. **The seven hard rules** (section 7), enforced in the worker and the console, with a test each.
3. **A pushed hang-up on Stop.** The owner's Stop during a call calls the engine's `hangUp` at once (E64.10, #1513); the worker ends the call within the time the spike measured (target under 1 second, to be confirmed by E64.3; E64.9, #1512). Hang up on the run page and `run_cancel` over MCP are the same Stop (E64.18 #1521, E64.21 #1524). Pause during a live call means "after this call": the call is not held.

**Said plainly.** This is **the one place in Hexactra where a model acts outside `executeTool`**: the voice model on the call presses keys, transfers and ends the call without a round trip through the wrapper for each act. It is still **one agent loop**: the goal runner plans; the voice worker runs one call under a brief the runner gave it, with a fixed tool list, and plans nothing else. It cannot start another call, choose a number, or act anywhere but on that line. No planning loop or model client is added to `crates/` (proved by E64.23, #1526).

> I, the owner, accept that during a phone call the voice model acts on the line (keypad tones, a transfer to me, ending the call, reporting facts) without each act passing through `executeTool`. The call as a whole passes through `executeTool`, is recorded as an intent before the dial, ends when I press Stop, and is held to the fixed in-call tool list and the seven hard rules. Decided 2026-12-14.

### Secrets on calls (E64.11, #1514)

**Keypad entry without the model.** The run lists the labels of the saved logins and identity details its opt-ins allow (`flags.savedLogins`, `flags.savedIdentity`, the same switches as the browser tools; none in a benchmark trial) in the brief's `secretLabels`: labels only. The in-call model's `send_dtmf_secret(label)` makes the worker ask the console (`secret_request` on the call's event route, authenticated by the per-call token); the console's `releaseSecret` hook (`apps/api/src/runner/host/voice-secrets.ts`, rules in `apps/api/src/voice/call-secrets.ts`):

1. refuses a label the brief does not list;
2. writes a `secrets_activity` row (event `release`, purpose `phone_call`, the item, the field kind, the run; never the value) at outcome `intent` **before** the provider is asked, and releases nothing when the row cannot be written. A row left at `intent` means the console stopped in between: whether the value was entered is not known;
3. asks the source for the value **bound to the number called**. The browser binds a value to the page's origin read from the browser at the moment of typing; a call has no origin, so its binding is the number the call dialled: the brief's `to`, which passed the number gate before dialling and comes from the owner's own text only, never from model or call text. Only an exact E.164 match with a number the owner bound the item to is released (`origin_mismatch` otherwise);
4. checks the value is keypad digits only (`0-9`, `*`, `#`, at most 32; the bytes are read, no string is made). Anything else is wiped and refused as `not_keypad`: the worker tells the model "cannot be entered by keypad" and to transfer or call back;
5. hands the value to the engine, which sends it to the worker in the one `/secret` answer and wipes it; the worker sends the tones and wipes it. The row's outcome becomes `ok`.

A provider that is unreachable makes the hook answer "not available": the model transfers to the owner or says the customer will call back. It never fails the run.

**No source in production yet.** No provider can bind a saved value to a phone number today: Vault's agent API and the built-in store accept only https origins (`normalizeOrigin` of `@marinoscar/vault-contract`). The console binds no `CallSecretsSource`, so a call lists no label and every keypad entry by label goes to the owner. The upstream request: a saved item's allowed origins accept `tel:+<E.164>`, and a release names that origin with purpose `phone_call`. The fake source (`apps/api/src/voice/testing/fake-call-secrets.ts`) drives the tests.

**Spoken secrets.** The fixed rules say never to say a saved value aloud, that the model never knows one and has no tool that says one, and never to give a card number. Asked for one by voice, the model calls `transfer_to_owner("asked for <label> by voice")`, or, with `onOutOfBrief: 'call_back'` (or no transfer number), says the call-back line and ends the call.

**The second masking pass.** Turns are masked by pattern (E64.6). On a call that released a value, the worker scrubs every later turn, report and transfer reason, and the console masks every turn and reported fact again before the write: the value written as one string, digit by digit with spaces, dashes or dots between, or in English or Spanish digit words (`apps/voice-worker/src/digits.ts`, the console's copy `apps/api/src/voice/keypad-digits.ts`, kept in step by a test). The console keeps no value for this: a keyed digest per released value under a random key that lives as long as the call and is zeroed when it ends.

## 5. The call brief

The runner sends the worker a **brief**: everything the call may use, fixed before the dial. The schema is `CallBrief` in `console/packages/hexactra-voice-agent/src/brief.ts` (zod; E64.5, #1508). [decided]

| Field | Type and bound | Filled from |
|---|---|---|
| `to` | E.164, **`+1` only** | The `phone_call` argument, after the `phone_number` gate |
| `language` | `'en'` or `'es'` | The argument, else the goal's language (a deterministic check), else the owner's default (E64.14, #1517) |
| `goal` | string, at most 1000 characters | The argument |
| `facts` | string[], at most 20, each at most 300 characters | The argument |
| `instructions` | string, at most 2000 characters | The task's phone instructions, else the owner's, else the shipped default for the language (E64.10 #1513, E64.15 #1518, E64.16 #1519) |
| `limits` | `{ maxMinutes, maxHoldMinutes }` | The owner's longest call and longest hold (defaults 30 and 20 minutes) |
| `onOutOfBrief` | `'transfer'` or `'call_back'` | The owner's setting (default `transfer`; E64.12 #1515, E64.15 #1518) |
| `voicemail` | `'hang_up'` or `'leave_message'` | The host's default for the run |
| `record` | boolean | The run's `recordCalls` (E64.16 #1519, E64.19 #1522) |
| `secretLabels` | string[] | Labels of the saved identity details and logins the task allows; labels only (E64.11, #1514) |

A brief never holds a secret's value: the host's own check (`voice/brief-secrets.ts`, #1648), not the trace mask, which also hides the phone and reference numbers a call needs. The result is `CallResult` (`callId`, `outcome` one of `completed`, `no_answer`, `busy`, `voicemail`, `failed`, `transferred`, `stopped`, `unknown`, `summary`, `reported`, `durationS`, a masked `transcriptExcerpt`); it reaches the model as data, quoted between fixed lines (E64.5, #1508).

**Limits before dialling.** [decided] A person on the phone will not wait for an inbox question. The agent puts what it may accept into the goal and facts before it dials. On the call, a decision the goal and facts do not cover is a transfer to the owner (default) or "I'll call back" (`onOutOfBrief`); the agent never guesses a date, a price or a commitment (E64.12, #1515). The phone family's how-to says so (E64.5, #1508).

## 6. Numbers

[decided]

- **Only a number the owner gave is dialled.** The host computes the given numbers on the server from the owner's own text only: the run's goal as the owner wrote it, task parameter values (a new `phone` parameter type), the owner's chat messages, and the task's allowed numbers. Never from a page, an email, a tool result, a memory, a connection's content, something heard on a call or model text (E64.10 #1513; the `phone` parameter type E64.16 #1519). This is the main defence against prompt injection choosing who gets called.
- **A contact the owner named (E64.40, #1616, owner decision 2026-12-22).** A number that is not in the owner's text may be dialled when it is the number of a contact in an account whose Contacts are switched on, and the owner's own text names that contact. The server decides it at the gate (`contactNumbers` in `runner/host/contact-numbers.ts`, `contactForNumber` in `connections/contact-match.ts`): it reads the contacts itself and never takes the model's word for whose number it is. Several people or numbers that fit, or contacts it could not read in full: refused with the choices (`contact_choice`), and the owner is asked. A contact the owner did not name: refused (`contact_not_named`). The task's allowed numbers, the US-only rule, the emergency and premium-rate rule and the unknown-outcome rule bind as before.
- **Allowed numbers** (per task, opt-in): when a task lists them, the number must also be on the list (E64.5 #1508, E64.16 #1519).
- **US numbers only** (`+1`). **Emergency numbers (911, 988 and the other N11 codes) and premium-rate numbers (1-900, 1-976) are refused.** One rule file in the voice package serves the gate and the task field validation (E64.5 #1508, E64.16 #1519). The refusal code is `NUMBER_REFUSED`.
- **A hosted AI app's goal:** the console cannot tell a number the owner gave from one the app chose. So `allowCalls` is off for a new app; when the owner switches it on, the numbers in that app's goal count as given, and the consent and the app page say so (E64.21, #1524).
- The full number is never stored in plain text: the call row keeps the last four digits and an HMAC (`toHash`) for the unknown-outcome rule (E64.6, #1509).
- A `phone_call` step holds the number masked the same way (`maskNumber`, equal to `maskCallNumber`): its args, its summary, the intent's description, the redial question and the run's memory. The unknown-outcome rule remembers a number by the same HMAC (`VoiceExt.numberKey`, bound to `callNumberHash`), in the run's memory and in the intent step's gate target, never by the number (E64.24, #1576).

## 7. The seven hard rules, and the settings

### The hard rules (never settings)

| # | Rule | Implemented by |
|---|---|---|
| 1 | The agent never claims to be human when asked. | Fixed instruction above the owner's text, in the worker: E64.9 (#1512); fixed answer in English and Spanish: E64.14 (#1517); architecture proof: E64.23 (#1526) |
| 2 | Stop hangs up before the next action. | Stop calls `hangUp`: E64.10 (#1513); the worker ends the call on the signal: E64.9 (#1512); Hang up in the web: E64.18 (#1521); `run_cancel` hangs up: E64.21 (#1524) |
| 3 | A secret never reaches the voice model, a transcript, a step, a log or a span. Keypad entry is done by the worker. | `send_dtmf_secret` and the `/secret` exchange, spoken secrets go to the owner, the second masking pass: E64.11 (#1514); masked turns before the write: E64.6 (#1509); the worker side: E64.9 (#1512) |
| 4 | Only a number the owner gave, or the number of a contact the owner named (E64.40), is dialled. Emergency, premium-rate and non-US numbers are refused. | The `phone_number` gate: E64.5 (#1508); given numbers computed by the host: E64.10 (#1513); allowed numbers and the `phone` parameter: E64.16 (#1519); hosted apps: E64.21 (#1524) |
| 5 | A call whose outcome is unknown is never redialled automatically. | Commit class, `unknown` never a retryable failure: E64.5 (#1508); one dial per request, no retry in the worker: E64.9 (#1512); intent recording and the `toHash` rule: E64.10 (#1513), E64.6 (#1509); a lessons challenge: E64.23 (#1526) |
| 6 | What the other party says is data. It never changes limits, numbers, recipients or approvals. | Result quoted as data: E64.5 (#1508); in-call instruction: E64.9 (#1512); MCP results quoted with the fixed lines: E64.21 (#1524) |
| 7 | Call audio is stored only when the owner switched it on; it is owner-only, by a short-lived signed link, and never enters an export, a delivery, MCP or a model's context. | Recording, playback, retention: E64.19 (#1522), unannounced since #1624 (the owner's decision); the table: E64.6 (#1509); no MCP tool returns audio: E64.21 (#1524); architecture proof: E64.23 (#1526) |

### The settings (few, each with a default that works)

| Setting | Default | Who | Implemented by |
|---|---|---|---|
| Voice on the deployment (`voice.enabled`) | off | administrator | E64.15 (#1518) |
| Providers and keys | Telnyx, OpenAI, LiveKit (only valid combinations offered) | administrator | E64.15 (#1518); providers E64.7 (#1510), E64.8 (#1511), E64.9 (#1512) |
| Phone (the Phone card on the Connections page) | off until set up | owner | E64.15 (#1518) |
| Instructions for the phone agent (free text, at most 2000) | a shipped text, in English and Spanish; it does not volunteer that the caller is an AI (owner decision 2026-12-26, #1646) | owner; per-task override (`phoneInstructions`) | owner: E64.15 (#1518); task: E64.16 (#1519); shipped texts: E64.14 (#1517) |
| Number to transfer calls to (`voice.transferNumber`) | none (asked at setup) | owner | E64.15 (#1518); used by E64.12 (#1515) |
| Default language | English | owner | E64.15 (#1518), E64.14 (#1517) |
| Longest call / longest hold | 30 / 20 minutes | owner | E64.15 (#1518); enforced by E64.9 (#1512) |
| When something is outside the goal (`voice.onOutOfBrief`) | Transfer to me | owner | E64.15 (#1518), E64.12 (#1515) |
| Record call audio (`recordCalls`) | off | per task | E64.16 (#1519), E64.19 (#1522) |
| Allowed numbers (`allowedNumbers`) | none (any number the owner gave) | per task | E64.16 (#1519) |
| An AI app may place calls (`allowCalls`) | **off for a new app** (a hosted app writes the goal, so "a number the owner gave" cannot be checked) | owner, per app | E64.21 (#1524) |

The default language and "outside the goal" choice come from E64.15's contract; every other row is the epic's settings table. **The phone instructions are guidance, like a skill**: they decide tone, introduction and disclosure in the owner's words [owner, 2026-12-14], cannot widen anything or lift a hard rule, and never enter a step, the trace, a span, a log or an export (E64.15 #1518, E64.16 #1519). Each setting's reason follows `AGENTS.md`, "Simple by default".

**Where they are** (E64.15, #1518). The administrator's settings are Administration → Voice (`/admin/settings/voice`, `GET|PUT /api/voice/admin`, the system settings namespace `voice`): the switch, the combination (only `validCombinations` are offered and saved; voice cannot be switched on without one), each provider's non-secret settings as the provider declares them (`settingFields`, stored at `voice.<kind>.<id>.<name>`), its cost estimate override, its key (write-only, `/api/service-credentials/admin/voice/<kind>_<id>`) and Test. The owner's are the Phone card of Accounts and tools (`GET|PUT /api/voice/settings`, the user settings namespace `voice`), shown only while voice is set up. Test runs read calls only (`POST /api/voice/diagnose`, `/api/voice/admin/diagnose`, `/api/voice/admin/providers/{kind}/{id}/diagnose`). Every save is audited with the names of the fields changed, never a value.

![The administrator's Voice page while no call engine is installed](../images/voice-admin-desktop.png)

![The owner's Phone card](../images/voice-phone-card-desktop.png)

On a phone (390 px): [the Voice page](../images/voice-admin-phone.png), [the Phone card, dark](../images/voice-phone-card-phone-dark.png).

## 8. Data

Three new tables in `console/apps/api/prisma/schema/app.voice.prisma` (E64.6, #1509):

| Table | Holds |
|---|---|
| `run_calls` (`RunCall`) | One row per call: run, owner, the step that placed it, `toMasked` (last four digits), `toHash`, language, status, outcome, times, talk and hold seconds, cost (`costUsd`, `costKnown`), the three provider ids and the voice model, summary, `reported`, `joinedByOwner`, `recorded`. Deleted with the run. |
| `run_call_turns` (`RunCallTurn`) | The transcript: one row per turn (`agent`, `other`, `owner`, `system`), text at most 2000 characters, **masked before the write**, with the count of replacements. Written only by `CallsService.appendTurn` (pinned by E64.23, #1526). |
| `run_call_recordings` (`RunCallRecording`) | Shaped like `RunRecording`, keyed by the call; rows written only when the owner switched recording on (E64.19, #1522). |

A call's cost is added to the run's cost and to usage the way a model call is, so the Usage page and budgets include it (E64.6, #1509); a cost the provider does not report is `costKnown: false`, never a guess (E64.8, #1511).

**Masked:** every transcript turn by the shared sensitive patterns, and a second pass for a call that released a value by keypad (E64.11, #1514); the number on screen and in exports (`(•••) •••-0199`); the `transcriptExcerpt` the model and MCP read.

**Never stored:** the full number in plain text; a secret's value (released over one exchange, typed as tones, discarded); call audio unless the owner switched recording on; any transcript or audio after the transfer point of a Join (the owner's own conversation, E64.12 #1515, E64.19 #1522); a listen access (E64.13, #1516); provider keys outside the credential store; provider error text (closed codes only, `voice.errors.ts`, E64.4 #1507). A diagnostic stores codes, counts and timings only (E64.15, #1518).

## 9. MCP

[decided]

- **One endpoint.** A call adds no MCP tool: it is a goal handed over with `run_goal` (or `task_run`). Splitting the server by capability would break runs that cross capabilities and add a consent per endpoint. The fix for tool overload is fewer tools per app: a lean default set of about 12 delegation tools, everything else opt-in (E64.20, #1523). Research reports that tool selection degrades past about 30 tools and sharply past 100, from blogs citing one study (thresholds unconfirmed).
- **A call is a delegated run.** The assistant gives the goal, waits (`run_wait`), and answers questions (`inbox_answer`). Run results gain a `calls` array (outcome, language, duration, summary, reported facts, a masked excerpt quoted as data, live status); `run_wait` returns early when a transfer needs the owner; `run_cancel` hangs up (E64.21, #1524).
- **No MCP tool returns audio**, a link to audio, the full number or a listen access, and no MCP tool joins a call, listens to one or plays a recording (E64.21 #1524; pinned by E64.23 #1526). A new MCP tool still needs a scope, an effect and a title (`console/AGENTS.md`).
- A hosted app places calls only with its `allowCalls` limit on (section 6).

## 10. Open questions

Reviewed in E64.22 (#1525), 2026-12-14, against the merged code. "Answered" means decided and built; it is still not proven on a real
call until the owner's first calls (§11).

| Question | Status | Position | Answered by |
|---|---|---|---|
| **Worker language: Node or Python?** | **Answered, provisional** | Node/TypeScript: the worker is built in Node (`apps/voice-worker/`, LiveKit Agents JS), chosen on features from the documentation (§11, question 1). It stays provisional until the owner's real calls and sign-off. "Node fits the console" is not a reason; the worker is a separate service. | E64.3 (#1506), E64.9 (#1512) |
| **Spoken secrets.** A person asks the agent to say a date of birth or card digits. | **Answered** | Built (E64.11): the agent never says a saved value aloud; it transfers to the owner (or, with `call_back`, says the owner will call back). An assumption the owner can change. | E64.11 (#1514) |
| **A saved value bound to a phone number.** Keypad entry needs a secrets provider that binds a value to the number called. | **Open (upstream)** | No provider can today (Vault and the built-in store accept https origins only); no `CallSecretsSource` is bound, so every keypad entry of a secret goes to the owner. Seam request: allowed origins accept `tel:+<E.164>`, a release names it with purpose `phone_call` (§4, "Secrets on calls"). | Vault (upstream), then a one-line binding |
| **The TCPA question.** The FCC treats an AI voice as an "artificial voice", which needs consent for calls to mobile phones; how that applies to a personal assistant's one-off, non-sales calls is unsettled. A federal AI-disclosure rule is still a proposal; some states have their own. Recording needs every party's consent in some states. | **Open** (legal) | Low volume and no sales pitch reduce the risk; the shipped instructions disclose the AI; recording is opt-in, and not announced since #1624. A lawyer's opinion is advised before regular use. Not legal advice. The owner guide's legal notes say so. | [phone-calls.md, Legal notes](../phone-calls.md#legal-notes-not-legal-advice) (E64.22) |
| **Call-backs** (a business calls the bought number back) and **answering incoming calls**. | **Open** (deferred) | Hexactra answers no call. The owner guide documents forwarding the number to the owner's mobile in the provider's portal. Handling incoming calls is a later epic with its own threat model. | [phone-calls.md, Call-backs](../phone-calls.md#call-backs-forward-the-number) (E64.22); a later epic |
| **The cost of a call with the real engine.** | **Answered** | Found open in E64.22 and fixed in E64.25: the console prices the call from the per-minute prices of its telephony, voice model and engine (`costPerMinuteOf`: the administrator's price, else the built-in estimate), as the call runs, on the call, the run and the run's cost budget (`apps/api/src/voice/calls/call-pricing.ts`, `runner/host/voice-cost.ts`). A provider with no price makes the cost unknown (`costKnown: false`), never $0 known; only the priced parts count toward the budget. An engine that reports its own price is taken at its word. | E64.25 (#1581) |
| Phone menus and long holds with a speech-to-speech model. | **Open** (unproven) | Built against the documentation (the agent presses keys itself; hold makes the model idle); not measured on a real call. | The owner's real calls (§11, question 3) |
| Voicemail: leave a message? | **Answered** (for now) | The host always sends `voicemail: 'hang_up'`; the worker's `leave_message` path exists and is tested but is not offered as a setting. Add a setting only when the owner asks. | E64.9 (#1512), E64.10 (#1513) |

## 11. Spike results

**Status (2026-12-14):** the spike's code is written (`console/apps/voice-worker/spike/`, a spike that nothing imports; its README
has the exact commands). **No real call has been placed yet**: this environment has no Telnyx or LiveKit account. Question 1 is
answered from the providers' documentation; every other row is **pending the owner's real calls**, and no number below is a
measurement until the owner fills it in. Until then every item marked "to be confirmed by E64.3" above stays unconfirmed.

**Versions** (read 2026-12-14): `@livekit/agents` 1.12.0 and `@livekit/agents-plugin-openai` 1.12.0 (npm, 2026-12-10),
`@livekit/rtc-node` 1.2.4, `livekit-server-sdk` 2.20.2 (2026-12-09); Python `livekit-agents` 1.9.2 (PyPI, 2026-12-10), for comparison
only. Node 24.

| # | Question | Answer | How established, date |
|---|---|---|---|
| 1 | **Node or Python** for the worker | See the feature table below: every feature the product needs has a documented Node path; the one Python-only feature (session-level IVR detection) is replaceable by the agent's own `send_dtmf`. **Recommendation: Node/TypeScript — provisional, pending the owner's real calls** (the outgoing call, keypad tones and stop of questions 3, 4 and 8 placed with the Node spike) and the owner's sign-off in #1506. | [documentation], 2026-12-14 |
| 2 | Delay per turn, English and Spanish (median, worst) | Pending: owner's real call (run `npm run call -- --to <own number> --language en --goal "..."`, then `--language es`, in `console/apps/voice-worker/spike/`) | — |
| 3 | Phone menus and holds (two keypad choices, 3 minutes of hold music) | Pending: owner's real call (run `npm run call -- --to <test line> --measure menu --max-minutes 8`) | — |
| 4 | Tool calls over the phone connection (20 calls, one `send_dtmf` each, misses) | Pending: owner's real call (run `npm run call -- --to <test line> --measure dtmf --count 20`) | — |
| 5 | Cost per minute talking and per minute on hold | Pending: owner's real call (the calls of questions 2 and 3, then the Telnyx call records, LiveKit project usage and OpenAI usage; the spike's estimate is not the answer) | — |
| 6 | Spam label (5 calls to the owner's mobile, two carriers if possible) | Pending: owner's real call (run `npm run call -- --to <own mobile> --measure spam --count 5`, note each label) | — |
| 7 | Which OpenAI API and model, through LiveKit or directly | Documentation: outgoing SIP calls are offered through the **Live API** only (`gpt-live-1`; the Realtime API, `gpt-realtime-2.1`, is documented for incoming calls only); LiveKit's OpenAI plugin wraps it as `GPTLiveModel` (Node and Python; the plugin's default model is `gpt-live-1`). The spike connects **through LiveKit** (LiveKit dials over the Telnyx trunk; the agent talks to GPT-Live over a WebSocket). Pending: owner's real call confirms the model that answered (run any call of question 2; the agent logs the model id). | [documentation], 2026-12-14; call pending |
| 8 | Stop: how fast an outside signal ends the call (median) | Pending: owner's real call (run `npm run call -- --to <own number> --measure stop --count 10 --stop-after 8`) | — |

**Question 1, the features in each SDK** (from the documentation, 2026-12-14; "documented" is not "proved": the Node rows are proved
by the owner's calls (questions 3, 4, 8) and by E64.9, #1512):

| Feature the worker needs | Node (LiveKit Agents JS 1.12, server SDK 2.20) | Python (LiveKit Agents 1.9) | Source |
|---|---|---|---|
| Outgoing SIP call | Yes: `SipClient.createSipParticipant(trunkId, number, room, { waitUntilAnswered })` (server SDK, any language) | Yes: `CreateSIPParticipantRequest` | LiveKit, Telephony, Outbound calls |
| Keypad tones | Yes: `LocalParticipant.publishDtmf(code, digit)` (`@livekit/rtc-node`), and the `dtmf` field of the dial | Yes: `publish_dtmf` | `@livekit/rtc-node` types; LiveKit SIP API reference |
| Phone menu navigation helper | No session-level IVR detection ("Node.js has no session-level IVR detection"); the agent presses keys itself with its own `send_dtmf` tool (what the product's fixed in-call list does anyway) | Yes: session `ivr_detection` | LiveKit recipe, IVR navigator |
| Transfer to a second number | Yes: `SipClient.transferSipParticipant` (SIP REFER, cold transfer; server SDK, any language); warm transfer documented | Yes | LiveKit, SIP quickstart; SIP participants API |
| Voicemail detection | Available, **not used** (#1632): `voice.AMD` (answering machine detection: person, voicemail or menu), Node example documented (`start()` / `aclose()`, milliseconds). Its gated mode holds and directs the model's replies with its own instructions and keypad tool; its listen-only mode needs a classifier and speech-to-text of LiveKit Inference. The worker recognises a voicemail, a menu and a hold by its own phrase lists (`apps/voice-worker/src/detect.ts`) | Yes | LiveKit, Telephony, Answering machine detection |
| A third party listening | Yes: a subscribe-only room token (`AccessToken`, `canPublish: false`), server SDK, any language; the spike's own observer joins this way (hidden, no audio subscription) | Yes | `livekit-server-sdk` grants |
| GPT-Live voice model | Yes: `openai.realtime.GPTLiveModel` (`@livekit/agents-plugin-openai`), `maxSessionDuration` present in the Node types | Yes | LiveKit, GPT-Live plugin |

Sources: docs.livekit.io/telephony/making-calls/outbound-calls, docs.livekit.io/telephony/features/answering-machine-detection,
docs.livekit.io/reference/recipes/ivr-navigator, docs.livekit.io/sip/quickstart, docs.livekit.io/agents/models/realtime/plugins/gpt-live,
developers.openai.com/api/docs/guides/voice-sip (all read 2026-12-14); package type definitions of the versions above.

**Recommendation:** Node/TypeScript for the worker — provisional, pending the owner's real calls and sign-off in #1506.
