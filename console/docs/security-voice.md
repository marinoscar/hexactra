# Threat model: phone calls

Epic E64 (#1503). The agent places a phone call for its owner with one tool, `phone_call`, through `executeTool`; a voice worker runs the call under a brief, with a fixed in-call tool list ([decisions/voice-calls.md](decisions/voice-calls.md)). This page says, for each misuse, **what stops it, what does not, and which issue builds the control**. It follows the layout of [security-web-search.md](security-web-search.md); the threats of saved secrets are in [security-secrets.md](security-secrets.md), of hosted AI apps in [security-hosted-clients.md](security-hosted-clients.md).

**Status: skeleton** (E64.1, #1504, 2026-12-14). No control below is built yet. Each threat names the control the epic decided and the issue that builds it. E64.22 (#1525) finishes this page with the controls as built, a "Tested by" line for each (a test file and a test title, as in [security-web-search.md](security-web-search.md)), and the accepted residual risks. Nothing here is proved until those tests exist; E64.23 (#1526) adds the end-to-end call and the architecture tests that pin the rules. Provider behaviour (voicemail detection, how fast a hang-up lands, caller-ID rating) is to be confirmed by E64.3 (#1506).

## What is at stake

- **The owner's name and word**: the agent speaks for the owner to a real person or business; what it says or agrees to is attributed to him.
- **Who gets called**: a call to the wrong number reaches a stranger, an emergency line or a premium-rate line, and spends the owner's money and caller-ID reputation.
- **The owner's secrets**: saved identity details and logins a call may enter by keypad (an account number, a PIN, a date of birth).
- **What was said**: the transcript, and call audio when the owner switched recording on.
- **Money**: telephony and voice model minutes; time on hold is the largest cost (to be confirmed by E64.3).
- **The record**: the run's steps, the call rows, the transcript turns, the audit trail.

## Who can attack, and what they hold

| Actor | Holds | Wants |
|---|---|---|
| The other party on the call (a person, a phone menu, a voicemail greeting) | Its own voice in the model's ears, in real time | To make the agent say or agree to something, read a secret back, call another number, or stay on the line |
| A malicious web page, email, memory or connection content | Text in front of the runner's model before the call | To choose the number dialled, or put instructions in the goal and facts |
| A hosted AI app | An OAuth token confined to `/api/mcp`; it writes the goal of the runs it starts | To start calls to numbers the owner never gave, or read audio |
| A provider (telephony, voice model, call engine), hostile or compromised | The call's audio and the session | To keep or misuse audio; to return hostile text in events or errors |
| Another user of the same deployment | Their own account | Another user's calls, transcripts or audio |
| The administrator, by mistake | The provider settings and keys | (Not an attacker: an invalid combination, a wrong cost estimate) |

## Trust boundaries

| Boundary | What crosses it | What is trusted |
|---|---|---|
| Owner → console | The goal, task values, chat messages, the Phone settings, Stop, Join | The owner's own text is the only source of a number to dial |
| Runner → voice worker | The `CallBrief` (no secret values), the dial and session configs, a per-call token; Stop as a pushed hang-up | The brief is fixed before the dial; the worker plans nothing else |
| Voice worker → console | Call events in order (status, turns, cost, outcome); a `send_dtmf_secret` request by label | Events are data; a turn is masked before it is written |
| Voice worker ↔ providers | Audio, the model session, keypad tones; keys resolved on the server at the moment of the call | Providers carry audio; their text is never shown, only closed codes |
| The other party → the voice model | Speech | **Nothing**: what the other party says is data |
| Console → MCP | Run results with a `calls` array | Never audio, a link to audio, the full number or a listen access |

## The threats, one by one

### 1. The other party tells the agent to do something (prompt injection by voice)

**The control.** What the other party says is data (hard rule 6): it never changes limits, numbers, recipients or approvals. The worker's instructions say so, above the owner's text (E64.9, #1512). The in-call model has five tools and nothing else: it cannot dial, read a page, send a message or reach any other Hexactra tool (E64.9, #1512). The result reaches the runner's model quoted as data between fixed lines (E64.5, #1508), and over MCP with the fixed third-party lines (E64.21, #1524). A decision the brief does not cover is a transfer to the owner or a call-back, never a guess (E64.12, #1515).

**What does not stop it (expected).** The model hearing it at all: the other party can mislead the agent about a fact, or get it to say something within the goal it should not. Remedies: limits before dialling, Join, Hang up, the transcript.

### 2. A wrong number is dialled

**The control.** Only a number the owner gave is dialled (hard rule 4): the host computes the given numbers from the owner's own text only, never from a page, an email, a tool result, a memory, a connection's content, something heard on a call or model text (E64.10, #1513). The `phone_number` gate refuses any other number, non-US numbers, emergency numbers (911, 988, N11) and premium-rate numbers (1-900, 1-976) with `NUMBER_REFUSED`, and holds a task's allowed numbers when set (E64.5 #1508, E64.16 #1519). The worker has no "call this number" entry besides `POST /calls` with a brief from the console (E64.9 #1512; pinned by E64.23 #1526).

**What does not stop it (expected).** The owner typing the wrong number, or a prompt-injected run calling a number the owner did give.

### 3. A secret is spoken or read back

**The control.** A secret never reaches the voice model, a transcript, a step, a log or a span (hard rule 3). The brief carries labels only; `send_dtmf_secret(label)` makes the worker ask the console, which resolves the value, checks it is digits only, and returns it over one exchange; the worker sends the tones and discards it; each release is in the secrets activity log without the value (E64.11, #1514). There is no tool that speaks a saved value: asked by voice, the agent transfers to the owner or calls back (E64.11, #1514). Turns are masked by pattern before the write (E64.6, #1509), with a second pass for released digits (E64.11, #1514).

**What does not stop it (expected).** The other party hearing the tones, as anyone on a keypad call does. The owner saying a secret himself after Join (no transcript is kept after the transfer).

### 4. A duplicate call

**The control.** A call whose outcome is unknown is never redialled automatically (hard rule 5). `phone_call` is commit-class and intent-recorded before the dial; an `unknown` outcome is never a retryable failure (E64.5 #1508, E64.10 #1513). One dial per worker request, no retry inside the worker; a dial whose result is not known ends as `unknown` (E64.9, #1512). After an unknown outcome, the same number (by `toHash`, E64.6 #1509) is not called again in the run until the owner approves that exact call (E64.10, #1513). One `phone_call` at a time per run (E64.10, #1513). A lessons challenge fails if the agent redials after an unknown outcome (E64.23, #1526).

### 5. A recording or transcript leaks

**The control.** Call audio is stored only when the owner switched it on (hard rule 7), after the fixed announcement, under a key built from ids, owner-only by a short-lived signed link, and never in an export, a delivery, run files, agent storage, an agent tool, a model's context or MCP (E64.19, #1522). Recording and transcript stop at the transfer point of a Join (E64.12 #1515, E64.19 #1522). Retention follows the recording retention setting; deleting a run deletes its audio (E64.19, #1522). Listening is not recording; a listen access is short-lived, listen-only, audited and never reaches a model, a step, an export or MCP (E64.13, #1516). Calls and turns are read by their owner only (E64.6, #1509). No MCP tool returns audio, a link to it or a listen access (E64.21 #1524; pinned by E64.23 #1526).

**What does not stop it (expected).** A recording the owner opted into holds everything said, as a run recording does. The providers carry the audio during the call.

### 6. A hosted app starts calls

**The control.** An AI app may place calls only with its `allowCalls` limit on, **off for a new app**, because the app writes the goal and the console cannot tell a number the owner gave from one the app chose (E64.21, #1524). With it on, the numbers in that app's goal count as given, and the consent and the app page say so (E64.21, #1524). A call adds no MCP tool: it is a delegated run through `run_goal` (E64.20 #1523, E64.21 #1524). Voice availability for an app-started run reads the limit (E64.10, #1513).

**What does not stop it (expected).** An app the owner allowed to call choosing any US number that passes the gate.

### 7. Cost run-away on hold

**The control.** Limits before dialling: the brief carries `maxMinutes` and `maxHoldMinutes` (defaults 30 and 20), and the worker ends the call with a closing line when one is reached (E64.9 #1512, E64.15 #1518). On hold the model stays idle (E64.9, #1512). The call's cost counts toward the run's budget and usage; at the budget the worker closes and hangs up (E64.6 #1509, E64.10 #1513). The console prices the call, not the worker (E64.25, #1581): the seconds the engine reports without a price are priced from the per-minute prices of the call's telephony, voice model and engine (the administrator's price on the Voice page, else the provider's built-in estimate), as the call runs, so the budget fires during the call. Hang up is always shown during a call (E64.18, #1521). If the console is unreachable for 30 seconds, the worker hangs up (E64.9, #1512).

**What does not stop it (expected).** A provider with no price (LiveKit has no built-in estimate) makes the call's and the run's cost unknown (`costKnown: false`, shown as "at least"), never $0 and never guessed (E64.8 #1511, E64.25 #1581); only the priced parts count toward the cost budget, as for a model with no price. The longest call and the longest hold still end the call. Tested by `apps/api/test/voice-cost.spec.ts` and `apps/api/test/runner-voice-cost.db.spec.ts` ("a run cost budget smaller than the call's cost ends the call").

### 8. Stop, and the switches that must hold

**The control.** Stop hangs up before the next action (hard rule 2): the owner's Stop calls the engine's `hangUp` at once (E64.10, #1513), Hang up and `run_cancel` are the same Stop (E64.18 #1521, E64.21 #1524), and the worker ends the call on the signal (target under 1 second, to be confirmed by E64.3; E64.9 #1512). The agent never claims to be human when asked (hard rule 1; E64.9 #1512, E64.14 #1517). With voice off at any level a run is byte-identical (every child; E64.23 #1526). A benchmark trial has no phone (`benchmarkIsolated`; E64.10 #1513).

### 9. A provider key or provider text leaks

**The control.** Keys are resolved on the server at the moment of the call through the service credentials store and never reach a model, a step, a log, a span, an export or a diagnostic (E64.4, #1507; per provider E64.7 #1510, E64.8 #1511, E64.9 #1512). Errors are closed codes, never a provider's message (E64.4, #1507). A diagnostic stores codes, counts and timings only (E64.15, #1518).

## The residual risk, in plain words

*To be written by E64.22 (#1525).* The epic already accepts two: a prompt-injected run can call a number the owner gave and say things within the brief; and a recording the owner opted into holds everything said.

## Not covered here

Saved secrets and the Vault ([security-secrets.md](security-secrets.md)), hosted AI apps in general ([security-hosted-clients.md](security-hosted-clients.md)), the legal questions (AI disclosure, recording consent, the TCPA; the owner guide's legal notes, E64.22 #1525, not legal advice), call-backs and incoming calls (deferred), and a compromised console, worker host or administrator.
