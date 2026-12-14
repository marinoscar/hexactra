# SPIKE: one real phone call, measured (E64.3, #1506)

> **This is a spike.** Nothing imports it, it is not an npm workspace, it is not built, tested or shipped by CI, and it is not the
> voice worker. The voice worker is `console/apps/voice-worker/` (E64.9, #1512), which lifts the `placeCall(brief) -> { events, outcome }`
> shape from here. Delete this folder once the owner has filled in the decision record's "Spike results".

It places one outgoing call through **Telnyx** (a SIP trunk) and **LiveKit** (a room, a SIP participant, a LiveKit agent), talks with
**OpenAI's voice model** in English or Spanish, hangs up, and prints the transcript, the delay per turn (median, worst, p90), the
stop latency and a cost estimate. The measured answers go into `console/docs/decisions/voice-calls.md`, section 11.

**Calls go only to the owner's own numbers and test lines.** The script refuses any number not on `SPIKE_ALLOWED_NUMBERS`, every
non-US number, N11 and premium-rate numbers. Never commit a key, a full phone number or a transcript of a third party.

## Not a workspace

`console/package.json` declares the workspaces `apps/*` and `packages/*`; those globs match one level only, so `apps/voice-worker/spike/`
is never a workspace (`npm query .workspace` from `console/` does not list it). The spike's dependencies are installed inside this
folder only, with no lockfile (`.npmrc`: `package-lock=false`), and never enter `console/package-lock.json`. `node_modules/` is ignored.

## Versions (read 2026-12-14)

| Piece | Version | Source |
|---|---|---|
| Node | 24 (type stripping runs the `.ts` files directly; no build step) | `engines` |
| `@livekit/agents` (LiveKit Agents JS) | 1.12.0 (published 2026-12-10) | npm |
| `@livekit/agents-plugin-openai` | 1.12.0 (`openai.realtime.GPTLiveModel`) | npm; docs.livekit.io/agents/models/realtime/plugins/gpt-live |
| `@livekit/rtc-node` | 1.2.4 (`publishDtmf`, `publishData`) | npm |
| `livekit-server-sdk` | 2.20.2 (published 2026-12-09; `SipClient.createSipParticipant`, `transferSipParticipant`, `AgentDispatchClient`) | npm; docs.livekit.io/telephony/making-calls/outbound-calls |
| Python `livekit-agents` (for comparison only) | 1.9.2 (published 2026-12-10) | PyPI |
| OpenAI voice model | the plugin's default (`gpt-live-1` per the plugin's types); override with `SPIKE_VOICE_MODEL` (for example `gpt-live-1.1`) | developers.openai.com/api/docs/guides/voice-sip |

OpenAI's telephony guide (read 2026-12-14) says outgoing SIP calls are offered **through the Live API only** (`gpt-live-1`); the
Realtime API (`gpt-realtime-2.1`) is documented for incoming calls only. This spike connects **through LiveKit**: LiveKit dials the
number over the Telnyx trunk, and the agent in the room talks to GPT-Live over a WebSocket with the owner's OpenAI key (paid tier;
GPT-Live is not on the free tier). Calling OpenAI's SIP endpoint directly is the other option the guide names; question 7 records
which one the owner's calls used.

## What the owner sets up once

1. **Telnyx:** one US number, a SIP connection (credentials) for outbound calls, an outbound voice profile with the US allowed.
2. **LiveKit** (Cloud or self-hosted): a project; an **outbound SIP trunk** pointing at Telnyx (`sip.telnyx.com`, the SIP
   connection's user name and password, the bought number as the trunk's number). Its id (`ST_...`) is `LIVEKIT_SIP_TRUNK_ID`.
   LiveKit documents the Telnyx set-up: docs.livekit.io/telephony (Telnyx).
3. **OpenAI:** an API key on a paid tier.
4. **A test line** for questions 3 and 4 (an IVR on a second Telnyx number with TeXML, or a public IVR test line): two keypad
   choices, then 3 minutes of hold music, then a recorded "a person answers" prompt. For question 4 it asks for one digit.

## Environment (keys only from here; never in a file in the repository)

| Variable | What |
|---|---|
| `TELNYX_API_KEY` | Telnyx API key (read only use: the account balance before and after) |
| `LIVEKIT_URL` | `wss://<project>.livekit.cloud` (or your server) |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | LiveKit project key and secret |
| `LIVEKIT_SIP_TRUNK_ID` | The outbound trunk to Telnyx (`ST_...`) |
| `OPENAI_API_KEY` | OpenAI key (paid tier) |
| `SPIKE_ALLOWED_NUMBERS` | Comma-separated E.164 numbers: the owner's own phones and test lines. Nothing else is dialled. |
| `SPIKE_VOICE_MODEL`, `SPIKE_VOICE` | Optional: the GPT-Live model id and voice (default: the plugin's default model, voice `marin`) |
| `SPIKE_PRICE_TELNYX_PER_MIN`, `SPIKE_PRICE_LIVEKIT_PER_MIN`, `SPIKE_PRICE_VOICE_PER_MIN` | Optional: USD per minute for the printed estimate, read off the providers' pricing pages. Unset: "unknown" (the spike ships no price). |

The script refuses to start when any required variable is missing (it names the variables, never a value).

## Run one call (questions 2, 5, 7)

```bash
cd console/apps/voice-worker/spike
export PATH=/usr/local/bin:$PATH       # Node 24
npm install                            # inside spike/ only; no lockfile is written
# set the variables above in this shell (for example from a password manager), then:

# terminal 1: the LiveKit agent (registers as "hexactra-call-spike" for explicit dispatch)
npm run agent -- dev

# terminal 2: one English and one Spanish call to your own phone
npm run call -- --to +1XXXXXXXXXX --language en --goal "Ask me what time it is where I am, repeat it back, then end the call."
npm run call -- --to +1XXXXXXXXXX --language es --goal "Pregúntame qué hora es donde estoy, repítela y termina la llamada."
```

Talk for at least 6 turns per call so the median means something. The output (number masked as `(•••) •••-1234`):

```
Telnyx balance before: ...
call to (•••) •••-1234 · language en · outcome completed
transcript:
   +0.0s  <dialing>
   +4.1s  <answered>
   ...
timings:
  delay per turn: median ... ms, worst ... ms, p90 ... ms over N turns
  dial to answer: ... ms
  stop latency (signal to phone leg gone): n/a
  connected: ... s
cost estimate ...
Telnyx balance after: ...
```

The delay per turn is measured in the agent process: from the engine seeing the other party stop speaking to the agent's audio
starting on the line. It does not include the phone network's own delay each way; the owner notes whether the call felt slower.

## Questions 3–8 (`--measure`)

Calls in a series are placed one at a time, never together, and a series stops at a call whose outcome is unknown (never
redialled automatically).

```bash
# Q3 phone menu and hold: one call to the test line (two choices, 3 minutes of hold music)
npm run call -- --to +1TESTLINE --language en --measure menu --max-minutes 8
#   summary: dtmfSent (expect 2), agentTurnsAfterLastDtmf (speech during the hold; expect 0 before the person answers)

# Q4 tool calls over the phone connection: 20 calls that each need one send_dtmf
npm run call -- --to +1TESTLINE --language en --measure dtmf --count 20
#   summary: { answered, misses, withDtmf }; check the digits that arrived in the Telnyx call log

# Q6 spam label: 5 calls from the bought number to your mobile (repeat on a second carrier if you can)
npm run call -- --to +1YOURMOBILE --language en --measure spam --count 5
#   note by hand the label each handset showed (none, "Spam Risk", "Scam Likely", ...)

# Q8 stop: 10 calls; each sends the outside stop signal 8 s after the answer and times it to the phone leg leaving
npm run call -- --to +1YOURMOBILE --language en --measure stop --count 10 --stop-after 8
#   summary: { count, medianMs, worstMs, p90Ms }
```

**Question 5 (cost)** comes from the providers' usage reports, not from the estimate: after the calls, read the cost of each call in
Telnyx (call detail records), LiveKit (project usage: agent session minutes, SIP minutes) and OpenAI (usage: GPT-Live minutes and the
backend model's tokens). Use one call with talking and the Q3 call (3 minutes on hold) to get a per-minute figure for each.

**Question 1 (Node or Python)** is answered from the documentation in the decision record and confirmed when these Node calls work:
outgoing call, keypad tones (Q3, Q4), stop (Q8). Transfer, voicemail detection and listen are E64.9's to prove in Node.

## Files

| File | What |
|---|---|
| `src/brief.ts` | The brief, the allowlist, the environment check, the arguments, the DTMF codes (pure) |
| `src/events.ts` | The call's events and its outcome (pure) |
| `src/stats.ts` | Median, worst, p90, delay per turn, stop latency, the cost estimate (pure) |
| `src/measure.ts` | The plans and summaries for questions 3, 4, 6, 8 (pure) |
| `src/report.ts` | What is printed (pure) |
| `src/instructions.ts` | The fixed instructions above the goal (AI disclosure, never claims to be human, the other party's words are data) |
| `src/place-call.ts` | `CallPlacer.placeCall(brief) -> { events, outcome }`; the LiveKit implementation (room, hidden observer, dispatch, stop) |
| `src/agent.ts` | The LiveKit agent: dials with `createSipParticipant`, runs `GPTLiveModel`, the in-call tools `send_dtmf`, `end_call`, `report` |
| `src/cli.ts` | The command line |
| `test/spike.test.ts` | `npm test` (`node --test`): allowlist refusals, environment, arguments, DTMF codes, timing statistics, outcomes, cost; no network |

```bash
npm test            # node --test, no network, works without npm install
npm run typecheck   # tsc --noEmit (needs npm install)
```
