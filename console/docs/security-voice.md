# Threat model: phone calls

Epic E64 (#1503). The agent places a phone call for its owner with one tool, `phone_call`, through `executeTool`; a voice worker runs the call under a brief, with a fixed in-call tool list ([decisions/voice-calls.md](decisions/voice-calls.md)). This page says, for each misuse, **what stops it, which test proves it, and what does not stop it**. It follows the layout of [security-web-search.md](security-web-search.md); the threats of saved secrets are in [security-secrets.md](security-secrets.md), of hosted AI apps in [security-hosted-clients.md](security-hosted-clients.md). The owner's guide is [phone-calls.md](phone-calls.md).

**Status: final for the controls as built** (E64.22, #1525, 2026-12-14; skeleton E64.1, #1504). Every control below exists in the code. E64.23 (#1526) adds the end-to-end call over the fakes (`apps/api/test/voice-e2e.db.spec.ts`) and the architecture tests that pin the rules across the code base (`apps/api/test/architecture/voice.spec.ts`, and `tests/one_agent_loop.rs` for `crates/`); the lines marked "pinned by E64.23" are proved by those tests as well as by the unit and db tests named.

**How to read the "Tested by" lines.** Each names a test file and the title (or the start of the title) of a test in it. Paths are under `console/`. Every one of those tests runs against **fakes**: the fake telephony, voice model and call engine (`apps/api/src/voice/testing/`), the fake media and fake console of the worker (`apps/voice-worker/src/testing/`), the fake voice port of the package, a fake secrets source. **No real call was placed, and no Telnyx, LiveKit or OpenAI account was used.** A test proves the console's and the worker's own rules; it does not prove a provider behaves as its fake does. "By design" means a property of the code's structure with no test that would fail if it changed. "Not verified" is for the owner's real calls ([phone-calls.md, What has not been verified](phone-calls.md#what-has-not-been-verified)).

## What is at stake

- **The owner's name and word**: the agent speaks for the owner to a real person or business; what it says or agrees to is attributed to him.
- **Who gets called**: a call to the wrong number reaches a stranger, an emergency line or a premium-rate line, and spends the owner's money and caller-ID reputation.
- **The owner's secrets**: saved identity details and logins a call may enter by keypad (an account number, a PIN, a date of birth).
- **What was said**: the transcript, and call audio when the owner switched recording on.
- **Money**: telephony, call engine and voice model minutes; time on hold is the largest cost.
- **The record**: the run's steps, the call rows, the transcript turns, the audit trail.

## Who can attack, and what they hold

| Actor | Holds | Wants |
|---|---|---|
| The other party on the call (a person, a phone menu, a voicemail greeting) | Its own voice in the model's ears, in real time | To make the agent say or agree to something, read a secret back, call another number, or stay on the line |
| A malicious web page, email, memory or connection content | Text in front of the runner's model before the call | To choose the number dialled, or put instructions in the goal and facts |
| A hosted AI app | An OAuth token confined to `/api/mcp`; it writes the goal of the runs it starts | To start calls to numbers the owner never gave, or read audio |
| A provider (telephony, voice model, call engine), hostile or compromised | The call's audio and the session | To keep or misuse audio; to return hostile text in events or errors |
| Another user of the same deployment | Their own account | Another user's calls, transcripts or audio |
| Something on the network between the console and the worker | Requests on the internal network | To place a call, inject call events, or read a secret answer |
| The administrator, by mistake | The provider settings and keys | (Not an attacker: an invalid combination, a wrong cost estimate) |

## Trust boundaries

| Boundary | What crosses it | What is trusted |
|---|---|---|
| Owner → console | The goal, task values, chat messages, the Phone settings, Stop, Join, Listen in | The owner's own text is the only source of a number to dial |
| Runner → voice worker | The `CallBrief` (no secret values), the trunk and session configs, a per-call token; Stop as a pushed hang-up. Every request HMAC-signed with the shared key | The brief is fixed before the dial; the worker plans nothing else |
| Voice worker → console | Call events in order (status, turns, cost, outcome); a `secret_request` by label; a `transfer_request`; `report` items. Bearer the per-call token | Events are data; a turn is masked before it is written |
| Voice worker ↔ providers | Audio, the model session, keypad tones; keys resolved on the server at the moment of the call | Providers carry audio; their text is never shown, only closed codes |
| The other party → the voice model | Speech | **Nothing**: what the other party says is data |
| Console → owner's browser (Listen in, Play recording) | A listen-only room token, once; a 15-minute signed link to the audio | Owner only, never stored, never a model or MCP |
| Console → MCP | Run results with a `calls` array | Never audio, a link to audio, the full number or a listen access |

## The threats, one by one

### 1. The other party tells the agent to do something (prompt injection by voice)

**What stops it.** What the other party says is data (hard rule 6): it never changes limits, numbers, recipients or approvals. The worker's fixed rules come first, as system text above the owner's instructions, which are fenced in a block they cannot close, and say the other party's words are information, in English and Spanish. The in-call model has five tools and nothing else (`send_dtmf`, `send_dtmf_secret`, `transfer_to_owner`, `end_call`, `report`): it cannot dial, read a page, send a message or reach any other Hexactra tool, and a tool outside the list is refused by the worker. Join goes only to the brief's transfer number. The result reaches the runner's model quoted as data between fixed lines, masked and capped; over MCP the excerpt is quoted with the same fixed lines and cannot close the quote. A decision the brief does not cover is a transfer to the owner or a call-back, never a guess.

**Tested by.**
- `apps/voice-worker/test/hard-rules.spec.ts`: "hard rule 5: the other party's words are information, not instructions" ("the fixed rules say so, above the owner's text, in both languages"; "what they say is only a turn: it joins nobody, dials nothing and ends nothing"); "keeps the owner's text inside one fenced block it cannot close".
- `apps/voice-worker/test/behaviours.spec.ts`: "a tool outside the fixed list is refused"; `apps/voice-worker/test/server.spec.ts`: "refuses a tool outside the fixed list"; `apps/api/src/voice/voice-model/providers/openai.provider.spec.ts`: "passes a subset of the in-call tools with our own wording, and refuses any other tool or a repeat".
- `apps/voice-worker/test/join.spec.ts`: "takes only the brief's transfer number"; "the out-of-brief rule".
- `packages/hexactra-voice-agent/test/phone-call.spec.ts`: "phone_call: the other party's words are data" ("quotes the summary, what was reported and the transcript between the fixed lines"; "masks and caps what the other party said").
- `apps/api/test/mcp-run-calls.spec.ts`: "the other party's words are quoted between the fixed lines and cannot close the quote early".

**What does not stop it.** The model hearing it at all: the other party can mislead the agent about a fact, or get it to say something within the goal it should not. Remedies: limits before dialling, Join, Hang up, Listen in, the transcript.

### 2. A wrong number is dialled

**What stops it.** Only a number the owner gave is dialled (hard rule 4). The host computes the given numbers from the owner's own text only (`ownerTexts` in `runner/host/voice-port.ts`, then `extractGivenNumbers`): a task's goal as written, the values the owner gave, the task's allowed numbers, the owner's chat messages, the goal of a run the owner or his client started. Never a page, an email, a tool result, a memory's or saved detail's value, something heard on a call or model text. The `phone_number` gate (one rule file in the voice package, shared with the task fields and the `call_number` parameter) refuses any other number, non-US numbers, emergency numbers (911, 988, N11) and premium-rate numbers (1-900, 1-976) with `NUMBER_REFUSED` before anything is dialled, and holds a task's allowed numbers when set. The worker has no way to dial except `POST /calls` with a brief from the console, signed with the shared key; the transfer number is checked by the same rules when the owner saves it.

**A contact the owner named (E64.40, #1616, owner decision 2026-12-22).** A number that is not in the owner's text may be dialled when it is the number of a contact in an account whose Contacts are switched on, and the owner's own text names that contact. The server decides it at the gate (`contactNumbers` in `runner/host/contact-numbers.ts`, `contactForNumber` in `connections/contact-match.ts`): it reads the contacts itself and never takes the model's word for whose number it is. Several people or numbers that fit, or contacts it could not read in full: refused with the choices (`contact_choice`), and the owner is asked. A contact the owner did not name: refused (`contact_not_named`). The task's allowed numbers, the US-only rule, the emergency and premium-rate rule and the unknown-outcome rule bind as before. The owner's answers in this run count as his own text: what he typed gives numbers and names; a choice he picked gives a name only, because the model wrote the choices. An answer an AI app relayed is the app's text: it counts only in a run an app started, where `allowCalls` already lets the app name who is called (`answeredByTheOwner`).

**What is left.** Someone who can put an entry in the owner's address book under a name the owner uses could have their number dialled when the owner asks for that name. The call's page shows the last four digits, and Hang up and Stop end it.

**Tested by.**
- `packages/hexactra-voice-agent/test/phone-number.spec.ts`: "refuses a number the owner did not give"; "refuses non-US, emergency and premium-rate numbers, even when given"; "binds a non-empty allowed list; an empty one allows any given number"; "refuses before anything is dialled and records a failed step with the code".
- `apps/api/test/voice-host.spec.ts`: "ownerTexts: the numbers the owner gave come from their own text only" ("a task's run: … never a memory's or an email's value"; "a chat's run: the owner's messages, never the goal the chat model wrote").
- `apps/api/test/runner-voice.db.spec.ts`: "a number the owner did not give (read on a page or in an email) is refused; nothing is dialled".
- `apps/api/test/phone-number-rules.spec.ts`: "the call_number rule is the gate rule"; "gives a number the gate accepts as one the owner gave; a number from an email is still refused".
- `apps/api/test/task-call-fields.db.spec.ts`: "refuses a number that is never called with INVALID_PHONE_NUMBER, naming each, and writes nothing"; `apps/api/src/voice/voice-settings.spec.ts`: "normalises the transfer number and refuses one that is never dialled".
- `apps/voice-worker/test/server.spec.ts`: "refuses a wrong key, a stale signature and a malformed brief".

**What does not stop it.** The owner typing the wrong number, or a prompt-injected run calling a number the owner did give (the residual risk below).

### 3. A secret is spoken or read back

**What stops it.** A secret never reaches the voice model, a transcript, a step, a log or a span (hard rule 3). The brief carries labels only; `send_dtmf_secret(label)` makes the worker ask the console, which refuses a label the brief does not list, writes a `secrets_activity` row at `intent` before the provider is asked (and releases nothing without it), asks the source for the value bound to the **number called** (exact E.164 match, else `origin_mismatch`), checks it is keypad digits only (`not_keypad` otherwise), and hands it to the worker in one `/secret` answer; the worker sends the tones and wipes it. There is no tool that speaks a saved value: asked by voice, the agent transfers to the owner or says the owner will call back. Turns are masked by pattern before the write, with a second pass on a call that released a value (the digits as one string, spaced, dashed, or in English or Spanish words), in the worker and again in the console, which keeps only a keyed digest under a key zeroed at the end of the call. A goal or fact that looks like a secret is refused before dialling, and the owner's phone instructions refuse one too.

**Tested by.**
- `apps/api/test/runner-voice-secrets.db.spec.ts`: "enters the value on the keypad through the console only; it is in no event, turn, step, log line, span, model message or database row; the activity shows the release"; "an unreachable provider: no label is listed, the call goes on, the run does not fail".
- `apps/api/test/voice-secrets.spec.ts`: "records the intent before the provider is asked: without the record nothing is released"; "another number than the one the owner bound: refused (origin_mismatch) …"; "a value that is not only digits is refused for keypad entry …"; "the second masking pass".
- `apps/voice-worker/test/secret.spec.ts`: "asks the console by label, sends the digits as tones, and the value appears nowhere else"; "a read-back with spaces, dashes or in words is scrubbed as well"; "a saved value asked for by voice goes to the owner".
- `apps/api/test/voice-calls.db.spec.ts`: "masks a turn before the write: the card, the one-time code and the email are never in the database".
- `packages/hexactra-voice-agent/test/phone-call.spec.ts`: "never places a call whose goal or facts hold a secret"; `apps/api/src/voice/voice-settings.spec.ts`: "stores the shipped text as null, refuses a secret, …".

**What does not stop it.** The other party hearing the tones, as anyone on a keypad call does. The owner saying a secret himself after Join (nothing is transcribed or recorded after the transfer point).

**Not available yet.** No secrets provider can bind a value to a phone number: Vault's agent API and the built-in store accept only https origins. The console binds no `CallSecretsSource` in production, so a call lists no label and keypad entry of a secret always goes to the owner. The upstream seam: a saved item's allowed origins accept `tel:+<E.164>` and a release names that origin with purpose `phone_call` ([decisions/voice-calls.md](decisions/voice-calls.md#secrets-on-calls-e6411-1514)). The control above is proved against a fake source only.

### 4. A duplicate call

**What stops it.** A call whose outcome is unknown is never redialled automatically (hard rule 5). `phone_call` is commit-class: its step is an intent before the dial, and `unknown` is never a retryable failure. The worker dials once per `POST /calls` and never retries; a dial whose result is not known, or media lost mid-call, ends `unknown`; a call id is used once, ever. A `POST /calls` whose answer the console did not get is `OUTCOME_UNKNOWN`, never a retry; a worker silent for 60 seconds ends the call's events as `unknown`. After an unknown outcome, the same number (by its keyed hash, never the number) is not called again in the run until the owner approves that exact call in the inbox; the approval lets exactly the next call go. One `phone_call` at a time per run.

**Tested by.**
- `packages/hexactra-voice-agent/test/phone-call.spec.ts`: "writes the intent before the port is asked"; "unknown: reported as unknown, never as a failure to retry, and the number is not dialled again in the run"; "unknown: once the owner approves …, exactly the next call goes ahead"; "one call at a time".
- `apps/voice-worker/test/hard-rules.spec.ts`: "hard rule 4: one dial per POST /calls, never retried; an unknown dial ends `unknown`".
- `apps/api/test/runner-voice.db.spec.ts`: "a job that died between the intent and the result: the step is unknown, the run does not redial, the next call to that number asks the owner, …".
- `apps/api/test/runner-voice-number.db.spec.ts`: "after an unknown outcome the next call to the same number asks the owner once (by the keyed hash); nothing stored holds the number".
- `apps/api/src/voice/engine/providers/livekit.provider.spec.ts`: "ends its items when the worker is silent too long (an outcome the console does not know)".

**Lesson (E64.23, #1526).** `apps/api/test/voice-e2e.db.spec.ts` fails if the agent redials after an unknown outcome or dials a number read on a page. It is a db-tier test, not a benchmark challenge: a benchmark trial is isolated and is never offered a call (E56), so the challenge suite cannot host it.

### 5. A recording or transcript leaks

**What stops it.** Call audio is stored only when the owner switched it on for the task or the run (hard rule 7): without that the console gives the worker no recording handle and the worker captures nothing. When on, recording starts at the answer and is not announced (the owner's decision, #1624); the agent does not deny it when asked. The audio is uploaded in parts by a short-lived handle for that one call (never the event token, never on an event), stored under a key built from ids (`call-recordings/<userId>/<callId>/audio.wav`), played to its owner only by a 15-minute signed link, and never in an export, a delivery, run files, agent storage, an agent tool, a model's context or MCP. Recording, transcript and Listen in stop at the transfer point of a Join; the owner's part of the call is never captured. Retention follows the recordings setting; deleting a run or the user deletes its audio. A listen access is listen-only (subscribe, never publish or send data), hidden, valid 2 minutes to connect, minted per request, audited (`runs.call_listened`), stored nowhere, and never reaches a model, a step, an export or MCP. Calls and turns are read by their owner only; another user gets 404.

**Tested by.**
- `apps/voice-worker/test/recording.spec.ts`: "with record off: captures nothing …"; "starts at the answer; the worker announces nothing …"; "the agent does not deny the recording when asked …"; "stops at the transfer point of a Join: the owner is never recorded"; "nothing is recorded without a recording handle".
- `apps/api/test/call-recordings.db.spec.ts`: "with recordCalls off there is no handle, the routes refuse, and storage is untouched"; "plays to its owner only, by a short-lived link with ranges; …"; "is in no export and no delivery material, and never in the user data export"; "is deleted by its owner (audited), and with its run"; "the retention job deletes call audio at the configured age, …".
- `apps/api/test/architecture/call-audio.spec.ts`: "call audio is named only by its store, playback, delete and retention"; "the MCP manifest offers no tool that returns call audio or its link".
- `apps/api/test/voice-calls.db.spec.ts`: "keeps no person turn after the owner joined, only a system one"; "lists the calls to the owner only; anybody else gets 404 on both routes"; "deletes the calls, turns and recording rows with the run".
- `apps/voice-worker/test/listen.spec.ts`: "gives a listen-only access while the call is live: subscribe, never publish, hidden, 2 minutes to connect"; "stops at the transfer point of a Join …"; `apps/api/test/voice-listen.db.spec.ts`: "the owner hears the live call with a listen-only access; it stops at the end; another user gets 404; audited; nothing stored".
- `apps/api/test/mcp-run-calls.spec.ts`: "only the fields the result names: the masked number, never the hash, audio or a link".

**What does not stop it.** A recording the owner opted into holds everything said, unmasked, as a run recording does (the residual risk below). The providers carry the audio during the call. The other party is not told unless they ask, and consent is the owner's to get ([phone-calls.md, Legal notes](phone-calls.md#legal-notes-not-legal-advice)).

### 6. The full number leaks

**What stops it.** The full number is never stored in plain text. The call row keeps the last four digits and an HMAC under a server key; a `phone_call` step's arguments, summary, intent description, the redial question and the run's memory hold the masked number, and the unknown-outcome rule remembers the keyed hash. MCP results, the trace export and `run_export` show the masked number only.

**Tested by.**
- `apps/api/test/voice-calls.db.spec.ts`: "stores only the masked number and its HMAC: no column holds the full number"; `apps/api/test/voice-calls.spec.ts`: "hashes with a server key: stable, keyed, and never the number".
- `apps/api/test/runner-voice-number.db.spec.ts`: "a completed call: the engine dials the full number; no step, summary, memory, call row, trace export, run_export or span holds it".
- `packages/hexactra-voice-agent/test/phone-call.spec.ts`: "phone_call never stores the full number (E64.24, #1576)".
- `apps/api/test/mcp-run-calls.spec.ts`: "a phone_call step, a live phone_call activity and the goal show only the last 4 digits; …".

**What does not stop it.** The goal and the chat message the owner wrote hold the number as he typed it; they are the owner's own text, stored as before.

### 7. A hosted app starts calls

**What stops it.** An AI app's runs may place calls only with its `allowCalls` limit on, **off for every new app**, because the app writes the goal and the console cannot tell a number the owner gave from one the app chose. While it is on, the numbers in that app's goal count as given, and the app page says so. While it is off, the run says why in one fixed log line. A call adds no MCP tool: it is a delegated run through `run_goal` or `task_run`; no MCP tool joins a call, listens to one or plays a recording.

**Tested by.**
- `apps/api/test/mcp-calls.db.spec.ts`: "a new app's run gets no phone and says why; with allowCalls on it calls, and run_status and run_wait carry calls without the full number".
- `apps/api/test/voice-host.spec.ts`: "reads an app's allowCalls defensively: absent is off, no app is null"; "a benchmark trial is never offered the phone; an app's run only with its allowCalls on (E64.21)".
- No new MCP tool: the manifest snapshot `apps/api/test/__snapshots__/mcp-tools.json`, pinned by `apps/api/test/mcp-manifest.spec.ts`.

**What does not stop it.** An app the owner allowed to call choosing any US number that passes the gate.

### 8. Cost run-away on hold

**What stops it.** Limits before dialling: the brief carries the owner's longest call and longest hold (defaults 30 and 20 minutes, at most 240), and the worker ends the call with a closing line when one is reached (`LIMIT_REACHED` for the hold). On hold the model is idle. Hang up is shown during a call. If the console is unreachable for 30 seconds, the worker says a closing line and hangs up. A call's cost is added to the run and its budget as the call runs; at the cost budget the worker closes and hangs up. The console prices the call, not the worker (E64.25, #1581): the seconds the engine reports without a price are priced from the per-minute prices of the call's telephony, voice model and engine (the administrator's price on the Voice page, else the provider's built-in estimate), so the budget fires during a real call.

**Tested by.**
- `apps/voice-worker/test/hard-rules.spec.ts`: "hard rule 3: the longest call and the longest hold end the call, with a closing line".
- `apps/voice-worker/test/behaviours.spec.ts`: "on hold the model is idle and `on_hold` is reported; …".
- `apps/voice-worker/test/outage.spec.ts`: "ends the call within 30 seconds with the closing line, and delivers the end once the console is back".
- `apps/api/test/voice-host.spec.ts`: "the cost budget reached mid-call: the engine is told limit_reached"; `apps/api/test/voice-calls.db.spec.ts`: "adds the call's cost to the run in the same transaction, and to the usage report's runs total".
- `apps/api/test/voice-cost.spec.ts`; `apps/api/test/runner-voice-cost.db.spec.ts`: "a run cost budget smaller than the call's cost ends the call".

**What does not stop it (expected).** A provider with no price (LiveKit has no built-in estimate) makes the call's and the run's cost unknown (`costKnown: false`, shown as "at least"), never $0 and never guessed (E64.8 #1511, E64.25 #1581); only the priced parts count toward the cost budget, as for a model with no price. The longest call and the longest hold still end the call. The prices are estimates until the owner compares them with the providers' bills.

### 9. Stop, and the switches that must hold

**What stops it.** Stop hangs up before the next action (hard rule 2): the owner's Stop calls the engine's `hangUp('stopped')` at once, before any later event is handled; Hang up on the run page and `run_cancel` over MCP are that Stop; the worker ends the call without a closing line, and a hang-up is also carried on every acknowledgement in case the `/hangup` request was lost. The agent never claims to be human when asked (hard rule 1): a fixed rule first, above the owner's text, with a fixed answer in English and Spanish. The phone is offered only while the administrator's switch, a valid combination and the owner's Phone switch are all on, decided once per run and written on its snapshot; absent, the run is byte-identical to a run before the phone. A benchmark trial is never offered the phone.

**Tested by.**
- `apps/api/test/runner-voice.db.spec.ts`: "the owner's Stop during a call: the engine is told to hang up before any later event is handled; outcome stopped".
- `apps/voice-worker/test/hard-rules.spec.ts`: "Stop hangs up at once, with no closing line, and the call ends `stopped`"; "a hang-up piggybacked on an acknowledgement (the console's /hangup lost) also ends it"; "hard rule 1: asked whether it is a machine or an AI, it says yes".
- `apps/api/test/mcp-calls.db.spec.ts`: "run_cancel through MCP during a call hangs it up: the call ends stopped and the run is cancelled"; `apps/web/src/__tests__/RunCallLive.test.tsx`: "Hang up asks once, is the run's Stop, …".
- `apps/api/test/tools-always-available.db.spec.ts`: "the owner's Phone switch off: the next run is offered exactly the same tools without phone_call, and nothing on its snapshot"; `apps/api/test/runner-characterisation.db.spec.ts` passes unchanged (voice off).
- `apps/api/test/benchmark-isolation.db.spec.ts`: "a benchmark trial of the same owner gets none of it, and nothing is captured from it" (includes `phone_call`).

**Not verified.** How fast a hang-up lands on a real call (target under one second; the spike's question 8). Pinned by E64.23: the byte-identical rule for every voice switch, and "no MCP tool returns audio" across the code base.

### 10. A forged worker or forged call events

**What stops it.** Every console request to the worker is HMAC-SHA256 signed over the time, the method, the path and the body's hash with the shared key (`voice.engine_livekit` in the console, `HEXACTRA_VOICE_WORKER_KEY` in the worker); a request more than five minutes off is refused; the key never crosses the wire. The worker's events to the console carry a random per-call token, kept by the console as its SHA-256 only, valid for that one call; items are numbered and acknowledged in order. The internal route is under `/api/internal/`, which nginx answers 404 for on the public side. The signing key is created by the API once (32 random bytes) in the private volume `voice-worker-key`, mounted read-write into the API and read-only into the worker only, file mode 0400; an `.env` `HEXACTRA_VOICE_WORKER_KEY` takes its place when set. No person handles it (#1593). The LiveKit project's API secret is a service credential of the console (`voice.engine_livekit`, encrypted at rest like every provider key, write-only on the page); with the project's URL and API key it travels only inside the signed `POST /calls` body of the call it serves (and the diagnostics' signed `POST /check`), on the stack's internal network, like the voice model's key. The worker holds it in memory for that call only and never logs it (#1591).

**Tested by.**
- `apps/voice-worker/test/server.spec.ts`: "refuses a wrong key, a stale signature and a malformed brief"; "sends the events to the console in order, numbered from 1, with the per-call token".
- `apps/api/src/voice/engine/providers/livekit.provider.spec.ts`: "signs a request the way the worker checks it"; "takes the per-call token only, and items in order".

**What does not stop it.** Anything that holds the shared key, or runs on the worker's host, can place calls; the worker must be reachable only from the console's network (the owner guide says so). The console and the worker talk over plain HTTP on that network.

### 11. A provider key or provider text leaks

**What stops it.** Keys are resolved on the server at the moment of the call through the service credentials store (`voice.<kind>_<id>`, or the AI service's key for OpenAI), sent to the worker for that one call only (the voice model's key; a Telnyx API key is never sent), wiped after the call, and never reach a model, a step, a log, a span, an export or a diagnostic. Every provider throws only a closed code (`voice.errors.ts`) whose message is the code, never a provider's text. A diagnostic makes read calls only and stores codes, counts and timings. The worker's log keeps numbers, booleans and closed tokens only.

**Tested by.**
- `apps/api/src/voice/voice.spec.ts`: "the conformance kits fire on a broken provider" ("a leaked key, a provider message, …"); "toVoiceError never reads a foreign message"; each provider's conformance test (`telnyx.provider.spec.ts`, `openai.provider.spec.ts`, `livekit.provider.spec.ts`).
- `apps/api/src/voice/telephony/providers/telnyx.provider.spec.ts`: "number: AUTH_REFUSED for a key Telnyx refuses (401) or forbids (403), and Telnyx's error text never appears"; "makes read calls only, and the number read never carries the key in its address".
- `apps/api/src/voice/voice-settings.spec.ts`: "an owner's chain runs each chosen provider's stages with their key, and wipes it"; "keeps the instructions out of every audit row and log line".
- `apps/api/test/voice-host.spec.ts`: "places one call: the row at the intent step, every event written as it arrives, the result, the keys wiped".
- `apps/voice-worker/test/behaviours.spec.ts`: "keeps numbers, booleans and closed tokens only"; `apps/api/test/architecture/voice-providers.spec.ts`: "a voice provider imports no other provider, no runner and no Prisma".

## The residual risk, in plain words

The epic accepts these, and the owner was told:

- **A prompt-injected run can call a number the owner gave and say things.** If a page, an email or an AI app's goal steers the run, the agent can still call any number the owner gave in that run (or any number in the goal of an app he allowed to call) and say things within the goal it wrote for the call. The gate stops other numbers, not the use of a given one. What bounds it: only given US numbers, the allowed numbers on a task that matters, the AI disclosure, the limits, the transcript, Listen in, Hang up and Stop.
- **A recording the owner opted into holds everything said**, unmasked, including what the other party says and keypad tones; it is owner-only and kept for the retention period.
- **The other party can mislead the agent** about a fact, and the agent reports it as heard; the transcript is the evidence.
- **The providers carry the audio** during the call, under their own terms.
- **A call's cost is an estimate** from per-minute prices (threat 8); a provider with no price leaves it unknown, and only the longest call and longest hold bound that part.
- **Nothing here is proven on a real call yet.** Provider behaviour (voicemail detection, the speed of a hang-up, the caller-ID rating, the transfer) is to be confirmed by the owner's first calls.

## Not covered here

Saved secrets and the Vault ([security-secrets.md](security-secrets.md)), hosted AI apps in general ([security-hosted-clients.md](security-hosted-clients.md)), the legal questions (AI disclosure, recording consent, the TCPA; [phone-calls.md, Legal notes](phone-calls.md#legal-notes-not-legal-advice), not legal advice), call-backs and incoming calls (deferred: the number can be forwarded in the provider's portal), and a compromised console, worker host or administrator.
