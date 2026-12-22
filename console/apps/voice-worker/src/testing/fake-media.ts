// A fake media adapter (E64.9, #1512): telephony and the voice model faked, for the worker's tests and the console's call engine
// conformance run (`apps/api/src/voice/engine/providers/livekit.provider.spec.ts`). INVENTED data.
//
// Two ways to drive a call:
//   * `script(events, end)`: the next dial plays these call events from below the worker (ringing, answered, turns, cost, a hang-up of
//     the other party), then stays open (`'open'`) or drops its media (`'drop'`, an outcome the worker cannot know);
//   * `lastCall.events`: the `MediaEvents` of the last dial, to act as the phone network and the model step by step.
//
// It records everything the worker gave the model (`modelMessages`: the instructions, every tool answer, every reply instruction) and
// every act on the line, so a test can grep it.
import { randomBytes } from 'node:crypto';

import type { CallEvent, CheckResult, LiveKitProject } from '../contract';
import { DialError, type DialRequest, type ListenGrant, type MediaAdapter, type MediaCall, type MediaEvents } from '../media';
import { waitSaid } from '../livekit/said';
import type { RecordingSink } from '../recording';

/** One listener the fake let in (E64.13): the grant as the LiveKit adapter mints it (`listenVideoGrant`), and whether it was dropped. */
export interface FakeListener {
  grant: ListenGrant;
  ttlSeconds: number;
  canSubscribe: true;
  canPublish: false;
  canPublishData: false;
  hidden: true;
  dropped: boolean;
}

export interface FakeCall {
  request: DialRequest;
  events: MediaEvents;
  said: string[];
  replies: string[];
  dtmf: string[];
  transfers: string[];
  /** The ring time each transfer was given (ms). */
  transferTimeouts: number[];
  /** The agent left the call after a transfer the owner answered (E64.12). */
  left: boolean;
  idle: boolean[];
  recordingStarted: boolean;
  /** Where the worker asked the line's audio to go while it records (null while it does not). */
  recordingSink: RecordingSink | null;
  /** Every start and stop of the recording, in order. */
  recordingActs: ('start' | 'stop')[];
  /** Plays audio on the line: written to the recording sink when one is set (what a real adapter does with both parties). */
  audio(pcm: Buffer): void;
  /** The listeners let in (E64.13). */
  listeners: FakeListener[];
  hungUp: boolean;
  hungUpAt: number | null;
  /** Calls a tool as the model would, and records the answer the model reads. */
  callTool(name: string, args: unknown): Promise<string>;
}

export class FakeMedia implements MediaAdapter {
  readonly calls: FakeCall[] = [];
  /** Everything the worker sent the model, in order. */
  readonly modelMessages: string[] = [];
  private scripts: { events: readonly CallEvent[]; end: 'open' | 'drop' }[] = [];
  private failures: DialError[] = [];
  private transferFails = 0;
  private sayFails = 0;
  private recordingFails = 0;
  /** How the owner's phone answers a transfer: `answer` at once (default), `no_answer` (it rings until the worker gives up), `fail`. */
  ownerAnswers: 'answer' | 'no_answer' | 'fail' = 'answer';
  /** What `spoken` waits for: the agent's sentence in progress (nothing by default, #1622). */
  speaking: Promise<void> = Promise.resolve();
  /** The agent's words as a live model streams them, for `announce` (absent: the line is said at once, #1624). */
  agentWords: ((on: (text: string) => void) => () => void) | null = null;
  configured = true;
  /** What `/check` answers, and the projects it was asked about (#1591). */
  checkResult: CheckResult = 'ok';
  readonly checked: LiveKitProject[] = [];

  async check(project: LiveKitProject): Promise<CheckResult> {
    this.checked.push(project);
    return this.checkResult;
  }

  get dials(): number {
    return this.calls.length;
  }

  get lastCall(): FakeCall {
    const c = this.calls[this.calls.length - 1];
    if (!c) throw new Error('no call was dialled');
    return c;
  }

  ready(): boolean {
    return this.configured;
  }

  script(events: readonly CallEvent[], end: 'open' | 'drop' = 'open'): this {
    this.scripts.push({ events: [...events], end });
    return this;
  }

  failNextDial(e: DialError): this {
    this.failures.push(e);
    return this;
  }

  /** The next `say` rejects (the line could not be said). */
  failNextSay(): this {
    this.sayFails += 1;
    return this;
  }

  /** The next `startRecording` rejects (the adapter cannot record). */
  failNextRecording(): this {
    this.recordingFails += 1;
    return this;
  }

  failNextTransfer(): this {
    this.transferFails += 1;
    return this;
  }

  async dial(request: DialRequest, events: MediaEvents): Promise<MediaCall> {
    const failure = this.failures.shift();
    const fake: FakeCall = {
      request,
      events,
      said: [],
      replies: [],
      dtmf: [],
      transfers: [],
      transferTimeouts: [],
      left: false,
      idle: [],
      recordingStarted: false,
      recordingSink: null,
      recordingActs: [],
      audio: (pcm) => fake.recordingSink?.write(pcm),
      listeners: [],
      hungUp: false,
      hungUpAt: null,
      callTool: async (name, args) => {
        const answer = await events.toolCall(name, args);
        this.modelMessages.push(answer);
        return answer;
      },
    };
    this.calls.push(fake);
    this.modelMessages.push(request.instructions);
    if (failure) throw failure;
    const script = this.scripts.shift();
    if (script) void this.play(fake, script.events, script.end);
    const media: MediaCall = {
      say: async (text) => {
        if (this.sayFails > 0) {
          this.sayFails -= 1;
          throw new Error('say failed');
        }
        fake.said.push(text);
      },
      reply: async (instruction) => {
        fake.replies.push(instruction);
        this.modelMessages.push(instruction);
      },
      announce: async (text, said, timeoutMs) => {
        if (this.sayFails > 0) {
          this.sayFails -= 1;
          throw new Error('say failed');
        }
        fake.said.push(text);
        if (!this.agentWords) return;
        const words = this.agentWords;
        await waitSaid({ words: (on) => words(on), said, spoken: this.speaking, settleMs: 0, timeoutMs });
      },
      spoken: () => this.speaking,
      sendDtmf: async (digits) => {
        fake.dtmf.push(digits);
      },
      transfer: async (number, timeoutMs) => {
        fake.transferTimeouts.push(timeoutMs);
        if (this.transferFails > 0 || this.ownerAnswers === 'fail') {
          this.transferFails = Math.max(0, this.transferFails - 1);
          throw new Error('transfer failed');
        }
        fake.transfers.push(number);
        // The owner's phone rings and nobody answers: the worker's own timer decides.
        if (this.ownerAnswers === 'no_answer') await new Promise<never>(() => undefined);
      },
      leave: async () => {
        fake.left = true;
      },
      setIdle: (idle) => {
        fake.idle.push(idle);
      },
      listen: async (ttlSeconds) => {
        // Shaped like a room token (three base64url parts); INVENTED, it opens nothing.
        const part = () => randomBytes(18).toString('base64url');
        const grant: ListenGrant = { url: 'wss://media.voice.example.test', token: `${part()}.${part()}.${part()}`, expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString() };
        fake.listeners.push({ grant, ttlSeconds, canSubscribe: true, canPublish: false, canPublishData: false, hidden: true, dropped: false });
        return grant;
      },
      dropListeners: async () => {
        for (const l of fake.listeners) l.dropped = true;
      },
      startRecording: async (sink) => {
        fake.recordingActs.push('start');
        if (this.recordingFails > 0) {
          this.recordingFails -= 1;
          throw new Error('recording not available');
        }
        fake.recordingStarted = true;
        fake.recordingSink = sink;
      },
      stopRecording: async () => {
        if (!fake.recordingSink) return;
        fake.recordingActs.push('stop');
        fake.recordingSink = null;
      },
      hangUp: async () => {
        if (!fake.hungUp) fake.hungUpAt = Date.now();
        fake.hungUp = true;
        // Hanging up deletes the room: every listener goes with it.
        for (const l of fake.listeners) l.dropped = true;
      },
    };
    return media;
  }

  private async play(fake: FakeCall, events: readonly CallEvent[], end: 'open' | 'drop'): Promise<void> {
    const e = fake.events;
    for (const ev of events) {
      await new Promise((r) => setImmediate(r));
      if (fake.hungUp) return;
      if (ev.type === 'status') {
        if (ev.status === 'ringing') e.ringing();
        else if (ev.status === 'answered') e.answered();
        else if (ev.status === 'menu') e.menu();
        else if (ev.status === 'on_hold') e.hold(true);
        else if (ev.status === 'voicemail') e.voicemail();
      } else if (ev.type === 'turn') e.turn(ev.speaker === 'agent' ? 'agent' : 'other', ev.text);
      else if (ev.type === 'cost') e.usage(ev.seconds, ev.usd);
      else if (ev.type === 'ended') {
        e.closed(ev.outcome === 'busy' ? 'busy' : ev.outcome === 'failed' ? 'failed' : ev.outcome === 'unknown' ? 'lost' : 'remote_hangup');
        return;
      }
    }
    if (end === 'drop') {
      await new Promise((r) => setImmediate(r));
      e.closed('lost');
    }
  }
}
