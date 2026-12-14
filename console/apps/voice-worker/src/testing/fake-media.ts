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
import type { CallEvent } from '../contract';
import { DialError, type DialRequest, type MediaAdapter, type MediaCall, type MediaEvents } from '../media';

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
  /** How the owner's phone answers a transfer: `answer` at once (default), `no_answer` (it rings until the worker gives up), `fail`. */
  ownerAnswers: 'answer' | 'no_answer' | 'fail' = 'answer';
  configured = true;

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
        fake.said.push(text);
      },
      reply: async (instruction) => {
        fake.replies.push(instruction);
        this.modelMessages.push(instruction);
      },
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
      startRecording: async () => {
        fake.recordingStarted = true;
      },
      hangUp: async () => {
        if (!fake.hungUp) fake.hungUpAt = Date.now();
        fake.hungUp = true;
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
