// A fake VoicePort and a voice context over the harness fakes (E64.5): what the voice tool's unit tests, and a host's, run on. The port answers
// from a script the test fills, keeps every brief, and never touches a network or a phone.
import { createHmac } from 'node:crypto';

import type { ControlPort, RunInfo } from '@marinoscar/hexactra-agent';
import { fakePolicy, fakeRun, type FakeRun, type FakeRunOptions } from '@marinoscar/hexactra-agent/testing';
import type { CallBrief } from '../brief';
import { DEFAULT_VOICE_DEFAULTS, DEFAULT_VOICE_LIMITS, type VoiceContext, type VoiceExt, type VoiceHostExt } from '../context';
import { phoneNumberGate } from '../gates/phone-number';
import { VoiceToolError, type VoicePort, type VoiceToolErrorCode } from '../ports';
import type { CallOutcome, CallResult } from '../results';

/** One scripted answer: a result (partial: the rest is filled), a code thrown before dialling, or an error thrown after it. */
export type ScriptedCall = Partial<CallResult> | { throws: VoiceToolErrorCode } | { crash: true };

/** A complete result for an outcome, with plausible content. */
export function callResult(outcome: CallOutcome, extra: Partial<CallResult> = {}): CallResult {
  return { callId: 'call_0001', outcome, summary: '', reported: {}, durationS: 0, transcriptExcerpt: '', ...extra };
}

/** A voice service over a script: each call takes the next entry; an empty script answers `completed`. */
export class FakeVoicePort implements VoicePort {
  /** Every brief, oldest first. */
  calls: CallBrief[] = [];
  /** How long each call takes, in ms: a Stop test sets it. Stop during the wait answers `stopped`, as a worker that hung up. */
  latencyMs = 0;
  /** When true, Stop during the wait throws instead of answering `stopped` (a service that lost the call). */
  throwOnAbort = false;

  constructor(private readonly script: ScriptedCall[] = []) {}

  /** Adds answers to the script. */
  enqueue(...answers: ScriptedCall[]): this {
    this.script.push(...answers);
    return this;
  }

  async placeCall(brief: CallBrief, signal: AbortSignal): Promise<CallResult> {
    this.calls.push(brief);
    const next = this.script.shift() ?? {};
    if ('throws' in next && next.throws) throw new VoiceToolError(next.throws);
    if ('crash' in next && next.crash) throw new Error('the voice service lost the call');
    const stopped = await wait(this.latencyMs, signal);
    if (stopped) {
      if (this.throwOnAbort) throw new Error('aborted');
      return callResult('stopped', { callId: `call_${String(this.calls.length).padStart(4, '0')}`, durationS: 1 });
    }
    return { ...callResult('completed'), callId: `call_${String(this.calls.length).padStart(4, '0')}`, ...(next as Partial<CallResult>) };
  }
}

/** A fake voice service: `fakeVoicePort([{ outcome: 'busy' }, { throws: 'UNAVAILABLE' }])`. */
export const fakeVoicePort = (script: ScriptedCall[] = []): FakeVoicePort => new FakeVoicePort(script);

/** Waits `ms`; true when the signal fired first. */
function wait(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(true);
  if (ms <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(false);
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve(true);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** A Stop the test can press while a call is in flight: `abortSignal` fires when `stop()` is called. */
export class AbortableControl implements ControlPort {
  requested = false;
  pauseRequested = false;
  private readonly abort = new AbortController();
  private readonly halt = new AbortController();
  get abortSignal() {
    return this.abort.signal;
  }
  get haltSignal() {
    return this.halt.signal;
  }
  stop(): void {
    this.requested = true;
    this.abort.abort();
    this.halt.abort();
  }
  async readFlags() {
    return { cancelRequested: this.requested, pauseRequested: this.pauseRequested };
  }
}

/** A stand-in for the host's sensitive patterns: token-like strings (`sk-…`, `ghp_…`) and runs of 13 to 19 digits are masked. */
export const FAKE_MASK = (text: string): string => text.replace(/\b(?:sk-|ghp_)[A-Za-z0-9_-]{8,}/g, '[masked]').replace(/\b\d(?:[ -]?\d){12,18}\b/g, '[masked]');

export interface FakeVoiceRunOptions extends FakeRunOptions<VoiceHostExt> {
  /** The voice service. Absent: a fresh `FakeVoicePort`; null: none bound. */
  port?: FakeVoicePort | null;
  /** Default true. */
  enabled?: boolean;
  /** The numbers the owner gave. Default: `+15550100199`. */
  givenNumbers?: readonly string[];
  allowedNumbers?: readonly string[];
  instructions?: string;
  instructionsByLanguage?: VoiceExt['instructionsByLanguage'];
  /** The run's goal (the owner's text). Default: the harness fake's. */
  goal?: string;
  limits?: Partial<VoiceExt['limits']>;
  defaults?: Partial<VoiceExt['defaults']>;
  secretLabels?: readonly string[];
  /** The host's own check of a brief (`VoiceExt.secretIn`). Absent: the mask decides. */
  secretIn?: VoiceExt['secretIn'];
  /** The sensitive-pattern mask. Default: `FAKE_MASK`. */
  mask?: (text: string) => string;
  /** The host's keyed hash of a number. Default: `fakeNumberKey`; null: none bound (the package falls back to the masked number). */
  numberKey?: VoiceExt['numberKey'] | null;
}

/** A stand-in for the host's keyed number hash (`callNumberHash`): HMAC-SHA256 under a fixed test key, hex. */
export const fakeNumberKey = (e164: string): string => createHmac('sha256', 'fake-number-key').update(e164).digest('hex');

/** A voice context over the harness fakes: a fake voice service, the owner's numbers, an abortable Stop and the phone number gate ready. */
export function fakeVoiceRun(options: FakeVoiceRunOptions = {}): FakeRun<VoiceHostExt> & { ctx: VoiceContext; port: FakeVoicePort; stop: AbortableControl; gates: [typeof phoneNumberGate] } {
  const port = options.port === undefined ? new FakeVoicePort() : options.port;
  const voice: VoiceExt = {
    enabled: options.enabled ?? true,
    port,
    givenNumbers: new Set(options.givenNumbers ?? ['+15550100199']),
    allowedNumbers: options.allowedNumbers ?? [],
    instructions: options.instructions ?? 'Introduce yourself as an AI assistant calling for the owner.',
    ...(options.instructionsByLanguage ? { instructionsByLanguage: options.instructionsByLanguage } : {}),
    limits: { ...DEFAULT_VOICE_LIMITS, ...options.limits },
    defaults: { ...DEFAULT_VOICE_DEFAULTS, ...options.defaults },
    secretLabels: options.secretLabels ?? [],
    ...(options.secretIn ? { secretIn: options.secretIn } : {}),
    ...(options.numberKey === null ? {} : { numberKey: options.numberKey ?? fakeNumberKey }),
  };
  const stop = new AbortableControl();
  const policy = { ...fakePolicy(options.policy), mask: options.mask ?? FAKE_MASK };
  const run = fakeRun<VoiceHostExt>({ ...options, ext: { voice }, ports: { control: stop, policy, ...options.ports } });
  if (options.goal !== undefined) (run.ctx as { run: RunInfo }).run = { ...run.ctx.run, goal: options.goal };
  return { ...run, ctx: run.ctx as VoiceContext, port: port ?? new FakeVoicePort(), stop, gates: [phoneNumberGate] };
}
