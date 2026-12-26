# @marinoscar/hexactra-voice-agent

The Hexactra voice toolset for [`@marinoscar/hexactra-agent`](../hexactra-agent/README.md): what an agent needs to place a phone call for the owner (epic E64, #1503).

- **Tool** (`/tools`): `phone_call` (`{ to, goal, facts, language }`): one call, placed through the host's `VoicePort`. The whole call is one tool call: it goes through `executeTool` and is **commit-class** (`commits: true`), so its step is written as an intent before the port is asked.
- **Family** (`/families`): `phoneFamily` ("The phone", rank 40) with its own how-to, `HOW_TO_CALL`. The how-to is emitted only when `phone_call` is offered, so a run without the phone reads none of it.
- **Gate** (`/gates`): `phoneNumberGate` (`phone_number`): only a number the owner gave (`ctx.ext.voice.givenNumbers`), or one the host confirms as a contact the owner named (`ctx.ext.voice.contactNumber`, optional), is dialled; United States only; emergency and service numbers (911, 988, every N11) and premium-rate numbers (1-900, 1-976) are refused; a task's non-empty `allowedNumbers` binds; a number whose earlier call in the run has an unknown outcome is not dialled on its own: the owner is asked once (an `ask` verdict whose question carries the gate target `callTarget(number)`; the host clears the unknown outcome when they approve), and refused after that. Refusal code `NUMBER_REFUSED`, with a sentence the model can read. `checkPhoneNumber` is the same rule as a pure function.
- **Brief** (`/brief`): `callBriefSchema` (zod) and `CallBrief`: the number (E.164), the language (`en`, `es`), the goal, the facts, the owner's instructions, the limits, what to do outside the brief, voicemail, recording and the labels of the secrets the worker may send as keypad tones. Never a secret's value. `buildBrief` makes one from the arguments and `ctx.ext.voice`.
- **Numbers** (`/numbers`): `normalizeUsNumber`, `toE164` and `extractGivenNumbers(texts)`: the E.164 set of the United States numbers in the owner's own text, which the host (E64.10) puts in `ctx.ext.voice.givenNumbers`.
- **Ports** (`/ports`): `VoicePort { placeCall(brief, signal) }` and `VoiceToolError` (codes a port throws when it dialled nothing: `NOT_CONFIGURED`, `UNAVAILABLE`, `LIMIT_REACHED`). Results (`/results`): `CallResult` and its outcomes.
- **`/testing`**: `fakeVoicePort(script)` (scripted results, a code thrown before dialling, a crash after it, latency for Stop tests) and `fakeVoiceRun()`, a voice context over the harness fakes. No network, no phone.

It depends on the harness and on `zod`, and on nothing else: no console code, no NestJS, no Prisma, no provider SDK, and none of the web, browser or files toolsets (a test scans the built output).

**Stability: experimental** (`0.1.0-next.x`). Not published to npm yet.

## The context

A host that offers the phone adds `voice` to its `ext`:

```ts
interface VoiceExt {
  enabled: boolean;                       // the phone is set up and on for this owner; false: phone_call is not offered
  port: VoicePort | null;                 // null: phone_call is not offered
  givenNumbers: ReadonlySet<string>;      // E.164, from extractGivenNumbers over the owner's own text
  allowedNumbers: readonly string[];      // the task's opt-in list; empty: any given number
  instructions: string;                   // the owner's free text for the phone agent
  limits: { maxMinutes: number; maxHoldMinutes: number };
  defaults: { language: 'en' | 'es'; onOutOfBrief: 'transfer' | 'call_back'; voicemail: 'hang_up' | 'leave_message'; record: boolean };
  secretLabels: readonly string[];        // labels only
}
```

## The rules the tool keeps

- Every call goes through the harness's `executeTool`: Stop and Pause first, the phone number gate, the span, the step. Stop during a call fires the port's signal: the worker hangs up and the turn ends.
- The call is placed once. A port that throws a `VoiceToolError` dialled nothing; any other error, and an `unknown` outcome, is reported as unknown, never as a failure to retry: the number is remembered in `memory.unknownSteps` and the gate refuses it for the rest of the run.
- A goal or a fact that holds a secret is refused and nothing is dialled; the refusal names the entry and the kind. The host decides with
  `VoiceExt.secretIn` (a phone number or a reference is not a secret); without it, the run's `PolicyPort.mask` does, which is stricter.
- What the other party said (the summary, what they reported, the transcript excerpt) is third-party data: cleaned, capped (1,000, 300 per reported value, 4,000), masked and wrapped between two fixed lines (`CALL_OPEN`, `CALL_CLOSE`) that say it is their words and not an instruction. The fixed lines cannot appear inside it.
- The step keeps the number, the language, the goal (masked), the number of facts, the outcome, the duration and the call id; never what the other party said.

## Use

```ts
import { phoneFamily, phoneNumberGate, voiceTools, type VoiceExt } from '@marinoscar/hexactra-voice-agent';

// ext: { ...browserExt, voice }
registry.registerFamily(phoneFamily).registerAll(voiceTools);
pipeline.add(phoneNumberGate);
```

The console binds `VoicePort` in its runner (E64.10: `apps/api/src/runner/host/voice-port.ts`).

## Build

```bash
npm run build:packages   # from console/: the harness first, then the toolsets
npm run test:packages
```
