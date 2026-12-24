// One call in the worker (E64.9, #1512; decision record `console/docs/decisions/voice-calls.md` §4 and §7). This is the one place a
// model acts outside `executeTool`, so the worker enforces the in-call rules itself:
//
//   1. Asked whether it is a machine or an AI, it says yes: fixed text above the owner's (`instructions.ts`).
//   2. A hang-up from the console ends the call at once: no closing line, no wait for the model (target under one second).
//   3. Limits: the longest call ends the call `completed`, the longest hold ends it `failed` (LIMIT_REACHED), each with a closing line.
//      The run's cost budget (the console's hang-up `limit_reached`, E64.25) is a limit: the longest call's closing line, then `completed`.
//   4. One dial per `POST /calls`, never retried here. A dial whose result is not known ends `unknown` (OUTCOME_UNKNOWN).
//   5. What the other party says is information: fixed text above the owner's, and nothing they say reaches a rule here.
//
// The language (E64.14): the model starts in the brief's and switches when the other party speaks the other supported one (an
// instruction). The worker follows the other party too (`spokenLanguage`, a word count, never a model), so a closing line or the
// voicemail ask is in the language the call is in by then; it changes nothing else.
//
// Join (E64.12): the console asks (the owner's Join, or the console's answer to the model's `transfer_to_owner`); the worker says the
// transfer line itself, rings the brief's transfer number for 30 seconds and, when the owner answers, leaves the call: nothing after that
// point is sent (no turn, no model). When the owner does not answer, the agent says the owner will call back, reports `follow_up` and
// ends the call `completed`.
//
// Listen in (E64.13): the console asks for a listen-only access (`/listen`) while the call is live and the owner has not taken it; the
// media mints it (subscribe only, 2 minutes to connect). At the transfer point of a Join every listener is dropped before anything else:
// the owner's own conversation is never heard through the console. A listener records nothing and changes nothing on the line.
//
// The model gets the five fixed in-call tools and nothing else (`IN_CALL_TOOL_NAMES`). `send_dtmf_secret` asks the console for the
// value by label; the value comes back over `/secret`, is sent as tones and wiped. It never enters the model's context (the tool's
// answer is a fixed text), an event (every turn is scrubbed of it as well) or a log line.
//
// Recording (E64.19, #1522): only when the brief's `record` is true and the console gave a recording handle. It starts when the call is
// answered and is not announced (the owner's decision, #1624). It stops at the transfer point of a Join and at the end. A recorder
// error never changes the call (`recording.ts`).
//
// The start of a call (#1628): the other party speaks first. From the answer the agent's replies are held (heard, not dropped) until
// their first stretch of speech has ended and the line stayed quiet for a moment; speech that goes on (a recorded greeting, a menu)
// or a first transcript releases the hold too. When nobody speaks, the worker asks the model for its introduction once. Timing only:
// no rule, limit or tool changes.
import { randomUUID } from 'node:crypto';

import { ConsoleLink, type ConsoleLinkOptions, type Transport } from './console-link';
import {
  DTMF_DIGITS,
  E164,
  END_CALL_OUTCOMES,
  IN_CALL_TOOL_NAMES,
  LISTEN_TTL_SECONDS,
  REPORT_KEY,
  REPORT_VALUE_MAX,
  REPORTS_MAX,
  TRANSFER_REASON_MAX,
  TURN_TEXT_MAX,
  type CallEvent,
  type CallOutcome,
  type CallStatus,
  type EndDetail,
  type EndError,
  type HangUpReason,
  type InCallToolDefinition,
  type StartCallRequest,
  type VoiceLanguage,
} from './contract';
import { maskKeypadRuns } from './digits';
import { soundsLikeGoodbye, soundsLikeHold, soundsLikeMenu, soundsLikeVoicemail, spokenLanguage } from './detect';
import { assembleInstructions } from './instructions';
import { CLOSING_LINES, OPENING_REPLY, transferLine, VOICEMAIL_REPLY, type ClosingLine } from './lines';
import type { Logger } from './log';
import { DialError, type ListenGrant, type MediaAdapter, type MediaCall, type MediaClose, type MediaEvents } from './media';
import { CallRecorder, fetchRecordingTransport, type RecorderOptions, type RecordingTransport } from './recording';

export interface CallTimings {
  /** One "minute" of the brief's limits, in ms (tests shrink it). */
  minuteMs: number;
  ringTimeoutMs: number;
  /** How long `send_dtmf_secret` waits for the console's answer. */
  secretTimeoutMs: number;
  /** The most a closing line or a voicemail message may take before the line is cut. */
  sayTimeoutMs: number;
  /** How long the owner's phone rings on a transfer before the agent says the owner will call back (E64.12: 30 s). */
  transferTimeoutMs: number;
  /** After the agent's goodbye, how long of silence before the worker hangs up itself (#1610). */
  goodbyeSilenceMs: number;
  /** After `end_call`, how long the agent may finish its goodbye before the worker hangs up (#1622). */
  goodbyeMaxMs: number;
  /** The start of a call (#1628): how long the line stays quiet after the other party's greeting before the agent may reply. */
  openingSettleMs: number;
  /** Nobody spoke for this long after the answer: the agent introduces itself. */
  openingSilenceMs: number;
  /** The other party has been speaking for this long (a recorded greeting, a menu): the hold ends. */
  openingMaxMs: number;
  link: Partial<ConsoleLinkOptions>;
  recorder?: Partial<RecorderOptions>;
}

/** How long the start of a recording may take: the other party's audio can reach the room a moment after the answer (#1624). */
const RECORDING_START_MS = 10_000;

export const DEFAULT_TIMINGS: CallTimings = { minuteMs: 60_000, ringTimeoutMs: 60_000, secretTimeoutMs: 30_000, sayTimeoutMs: 15_000, transferTimeoutMs: 30_000, goodbyeSilenceMs: 6_000, goodbyeMaxMs: 6_000, openingSettleMs: 700, openingSilenceMs: 3_000, openingMaxMs: 6_000, link: {} };

/** The fact a transfer the owner did not answer leaves in the result (E64.12): the owner calls back. */
export const FOLLOW_UP_REPORT = { key: 'follow_up', value: 'owner to call back' } as const;

/** The tool answers the model reads. Fixed text: never a value, never what a person said. */
export const TOOL_ANSWERS = {
  pressed: 'Pressed.',
  entered: 'Entered on the keypad.',
  secretUnavailable: 'That saved value is not available. Do not ask for it and do not guess it: transfer to the owner, or say the customer will call back.',
  /** E64.11 (#1514): the saved value is not only digits (0-9, * and #), so it cannot be entered by keypad. Never said aloud either. */
  secretNotKeypad: 'That saved value cannot be entered by keypad: it is not only digits. Do not say it aloud and do not guess it: transfer to the owner, or say the customer will call back.',
  transferAsked: 'The owner was asked to join. Say nothing more: the transfer line is said for you.',
  transferUnavailable: 'The owner cannot join this call. Say the customer will call back, then end the call.',
  ending: 'Ending the call.',
  recorded: 'Recorded.',
  refused: 'Refused: that is not allowed on this call.',
  badDigits: 'Refused: digits must be 0-9, * or #, at most 32.',
} as const;

const at = () => new Date().toISOString();
const cap = (s: string, n: number) => [...s].slice(0, n).join('');

export class CallSession {
  readonly callId: string;
  private readonly link: ConsoleLink;
  private media: MediaCall | null = null;
  private status: CallStatus | null = null;
  private answered = false;
  private onHold = false;
  private voicemailSeen = false;
  private transferred = false;
  private joining = false;
  private pendingJoin: string | null = null;
  private ended = false;
  private hungUpBy: HangUpReason | null = null;
  private otherTurns = 0;
  private reports = 0;
  /** The language the call is in now: the brief's, then the other party's when they clearly speak the other one. */
  private language: VoiceLanguage;
  private timers = new Map<string, NodeJS.Timeout>();
  /** Released secret values, kept only to scrub them out of turns; wiped at the end. */
  private released: Buffer[] = [];
  private secretWaits = new Map<string, { resolve: (digits: Buffer | 'not_keypad' | null) => void; timer: NodeJS.Timeout }>();
  private endedPromise: Promise<void>;
  private resolveEnded!: () => void;
  private recorder: CallRecorder | null = null;
  private recordingDone: Promise<void> = Promise.resolve();
  /** The outcome of the model's `end_call`, while its goodbye is still being heard (#1622). */
  private saidEnd: CallOutcome | null = null;
  /** The start of the call (#1628): the agent's replies are held until the other party's greeting has ended. */
  private opening = false;
  private openingHeard = false;

  constructor(
    private readonly req: StartCallRequest,
    private readonly adapter: MediaAdapter,
    transport: Transport,
    private readonly logger: Logger,
    private readonly timings: CallTimings = DEFAULT_TIMINGS,
    private readonly recordingTransport: RecordingTransport = fetchRecordingTransport,
  ) {
    this.callId = req.callId;
    this.language = req.brief.language;
    this.endedPromise = new Promise((r) => (this.resolveEnded = r));
    this.link = new ConsoleLink(
      req.callId,
      req.console.eventsUrl,
      req.console.token,
      transport,
      {
        onUnreachable: () => void this.end('failed', { error: 'PROVIDER_UNREACHABLE', line: 'console_lost' }),
        onHangup: (reason) => void this.hangUp(reason),
      },
      logger,
      timings.link,
    );
  }

  /** The instructions the model is given (assembled once). */
  instructions(): string {
    return assembleInstructions(this.req.brief);
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /** Resolves when the call ended (the `ended` event is queued; delivery may still run). */
  whenEnded(): Promise<void> {
    return this.endedPromise;
  }

  /** Resolves when the call ended and the console acknowledged everything (or the link gave up). */
  async whenDelivered(): Promise<void> {
    await this.endedPromise;
    await this.link.drained();
    await this.recordingDone;
  }

  /** The tools given to the model: the console's definitions, kept only when on the fixed list, once each. */
  private tools(): InCallToolDefinition[] {
    const seen = new Set<string>();
    return (this.req.model.tools ?? []).filter((t) => (IN_CALL_TOOL_NAMES as readonly string[]).includes(t.name) && !seen.has(t.name) && seen.add(t.name));
  }

  /** Dials once. Never retried, whatever happens. */
  async start(): Promise<void> {
    this.setStatus('dialing');
    this.timer('ring', this.timings.ringTimeoutMs, () => {
      if (!this.answered) void this.end('no_answer');
    });
    let media: MediaCall;
    try {
      media = await this.adapter.dial(
        {
          callId: this.callId,
          to: this.req.brief.to,
          language: this.req.brief.language,
          telephony: this.req.telephony,
          model: this.req.model,
          instructions: this.instructions(),
          tools: this.tools(),
          ringTimeoutMs: this.timings.ringTimeoutMs,
          ...(this.req.livekit ? { livekit: this.req.livekit } : {}),
        },
        this.events(),
      );
    } catch (e) {
      const d = e instanceof DialError ? e : new DialError(false);
      this.logger.log('warn', 'dial_failed', { known: d.known, how: d.how, ...(d.detail ? { failure: d.detail.failure } : {}) });
      if (!d.known) await this.end('unknown', { error: 'OUTCOME_UNKNOWN' });
      else if (d.how === 'busy') await this.end('busy');
      else if (d.how === 'no_answer') await this.end('no_answer');
      else await this.end('failed', { error: d.how === 'not_configured' ? 'NOT_CONFIGURED' : 'CALL_FAILED', detail: d.detail ?? (d.how === 'not_configured' ? { failure: 'not_configured' } : undefined) });
      return;
    }
    this.media = media;
    // Answered before the dial call returned: the hold of the start of the call is set now.
    if (this.opening) media.holdReplies(true);
    this.logger.log('info', 'dial_started', {});
    // A hang-up or an end that arrived while dialling.
    if (this.ended) await this.safe(() => media.hangUp());
  }

  private events(): MediaEvents {
    return {
      ringing: () => this.setStatus('ringing'),
      answered: () => void this.onAnswered(),
      speaking: (on) => this.onSpeaking(on),
      menu: () => this.setStatus('menu'),
      turn: (speaker, text) => this.onTurn(speaker, text),
      voicemail: () => void this.onVoicemail(),
      hold: (on) => this.setHold(on),
      usage: (seconds, usd) => {
        if (this.ended || !Number.isFinite(seconds) || seconds < 0) return;
        this.emit({ type: 'cost', usd: usd !== null && Number.isFinite(usd) && usd >= 0 ? usd : null, seconds });
      },
      toolCall: (name, args) => this.onTool(name, args),
      closed: (how, detail) => void this.onClosed(how, detail),
    };
  }

  private emit(event: CallEvent): void {
    this.link.send({ kind: 'event', event });
  }

  private setStatus(status: CallStatus): void {
    if (this.ended || this.status === status) return;
    this.status = status;
    this.emit({ type: 'status', status, at: at() });
  }

  private timer(name: string, ms: number, fn: () => void): void {
    this.clear(name);
    this.timers.set(name, setTimeout(fn, ms));
  }

  private clear(name: string): void {
    const t = this.timers.get(name);
    if (t) clearTimeout(t);
    this.timers.delete(name);
  }

  private async safe(fn: () => Promise<void>, ms = 5_000): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([fn(), new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    } catch {
      // The media's error is not read.
    } finally {
      clearTimeout(timer);
    }
  }

  private async onAnswered(): Promise<void> {
    if (this.ended || this.answered) return;
    this.answered = true;
    this.clear('ring');
    this.setStatus('answered');
    this.beginOpening();
    this.timer('call', this.req.brief.limits.maxMinutes * this.timings.minuteMs, () => void this.end('completed', { line: 'call_limit' }));
    // Recording is off unless the owner switched it on for this call: then it starts at the answer, unannounced (#1624).
    if (this.req.brief.record && this.media) await this.beginRecording(this.media);
    if (this.pendingJoin) void this.doJoin(this.pendingJoin);
  }

  // -------------------------------------------------------------------------------------------------------------------------------
  // The start of a call (#1628).

  private beginOpening(): void {
    if (this.ended || this.pendingJoin) return;
    this.opening = true;
    this.media?.holdReplies(true);
    this.timer('opening_silence', this.timings.openingSilenceMs, () => void this.openUnasked());
  }

  /** The adapter heard the other party start or stop talking. Only the start of the call reads it. */
  private onSpeaking(on: boolean): void {
    if (this.ended || !this.opening) return;
    this.clear('opening_settle');
    if (on) {
      this.clear('opening_silence');
      if (this.openingHeard) return;
      this.openingHeard = true;
      this.timer('opening_max', this.timings.openingMaxMs, () => this.releaseOpening('long_speech'));
    } else if (this.openingHeard) this.timer('opening_settle', this.timings.openingSettleMs, () => this.releaseOpening('greeted'));
  }

  /** Ends the hold of the start of the call. Idempotent; everything that makes the worker or the model speak calls it first. */
  private releaseOpening(how: 'greeted' | 'long_speech' | 'transcript' | 'silence' | 'other'): void {
    if (!this.opening) return;
    this.opening = false;
    for (const t of ['opening_silence', 'opening_settle', 'opening_max']) this.clear(t);
    this.media?.holdReplies(false);
    if (!this.ended) this.logger.log('info', 'opening_released', { how });
  }

  /** Nobody spoke after the answer: the model is asked for its introduction, once. Never to a voicemail, a menu or a hold. */
  private async openUnasked(): Promise<void> {
    if (this.ended || !this.opening) return;
    this.releaseOpening('silence');
    const media = this.media;
    if (!media || this.voicemailSeen || this.onHold || this.joining || this.transferred || this.status === 'menu') return;
    await this.safe(() => media.reply(OPENING_REPLY[this.language]), this.timings.sayTimeoutMs);
  }

  /** Resolves true when `fn` resolved within `ms`. Never rejects. */
  private async within(fn: () => Promise<void>, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([fn().then(() => true), new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)))]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Starts the recording. Nothing here can change the call. */
  private async beginRecording(media: MediaCall): Promise<void> {
    const handle = this.req.console.recording;
    if (!handle) {
      this.logger.log('warn', 'recording_no_handle', {});
      return;
    }
    const recorder = new CallRecorder(handle, this.recordingTransport, this.logger, this.timings.recorder);
    this.recorder = recorder;
    const started = await this.within(() => media.startRecording(recorder), RECORDING_START_MS);
    // The call ended, or a Join began, while the recording started: `end` or the transfer takes the recorder from here.
    if (this.ended || this.joining || this.transferred) return;
    if (!started) {
      this.logger.log('warn', 'recording_not_available', {});
      this.recordingDone = recorder.stop('not_available');
      this.recorder = null;
      return;
    }
    this.logger.log('info', 'recording_started', {});
  }

  /**
   * Removes every released secret value from a text: written as one string, or read back digit by digit with spaces, dashes or dots
   * between them, or in words (`digits.ts`, E64.11).
   */
  private scrub(text: string): string {
    if (!this.released.length) return text;
    const values = this.released.map((b) => b.toString('utf8')).filter(Boolean);
    return maskKeypadRuns(text, [...new Set(values.map((v) => v.length))], (candidate) => values.includes(candidate));
  }

  private onTurn(speaker: 'agent' | 'other', raw: string): void {
    if (this.ended || this.transferred || typeof raw !== 'string') return;
    const text = cap(this.scrub(raw).trim(), TURN_TEXT_MAX);
    if (!text) return;
    // While the owner's phone rings the call stays `transferring`: the turns are kept, the status is not changed by them.
    if (this.joining) {
      this.emit({ type: 'turn', speaker, text, at: at() });
      return;
    }
    // The agent's goodbye starts a short wait; the other party speaking cancels it (#1610). The model is told to end the call itself:
    // this is the safety net when it says goodbye and does not.
    if (speaker === 'agent' && this.answered && !this.voicemailSeen && soundsLikeGoodbye(text)) {
      this.clear('goodbye');
      this.timer('goodbye', this.timings.goodbyeSilenceMs, () => {
        this.logger.log('info', 'goodbye_hang_up', {});
        void this.end('completed');
      });
    } else if (speaker === 'agent') this.clear('goodbye');
    if (speaker === 'other') {
      this.releaseOpening('transcript');
      this.clear('goodbye');
      this.otherTurns += 1;
      if (!this.voicemailSeen && this.otherTurns <= 2 && soundsLikeVoicemail(text)) {
        this.emit({ type: 'turn', speaker, text, at: at() });
        void this.onVoicemail();
        return;
      }
      if (soundsLikeHold(text)) this.setHold(true);
      else if (soundsLikeMenu(text)) {
        if (this.onHold) this.setHold(false);
        if (this.answered && !this.voicemailSeen) this.setStatus('menu');
      } else {
        if (this.onHold) this.setHold(false);
        else if (this.answered && !this.voicemailSeen) this.setStatus('talking');
        this.followLanguage(text);
      }
    }
    this.emit({ type: 'turn', speaker, text, at: at() });
  }

  private followLanguage(text: string): void {
    const spoken = spokenLanguage(text);
    if (!spoken || spoken === this.language) return;
    this.language = spoken;
    this.logger.log('info', 'language_switched', { language: spoken });
  }

  /** The language the call is in now (the brief's until the other party clearly speaks the other one). */
  get currentLanguage(): VoiceLanguage {
    return this.language;
  }

  private setHold(on: boolean): void {
    if (this.ended || this.transferred || this.joining || on === this.onHold) return;
    this.releaseOpening('other');
    this.onHold = on;
    // On hold the model is idle: no talking, the lowest cost.
    this.media?.setIdle(on);
    if (on) {
      this.setStatus('on_hold');
      this.timer('hold', this.req.brief.limits.maxHoldMinutes * this.timings.minuteMs, () => void this.end('failed', { error: 'LIMIT_REACHED', line: 'hold_limit' }));
    } else {
      this.clear('hold');
      this.setStatus('talking');
    }
  }

  private async onVoicemail(): Promise<void> {
    if (this.ended || this.voicemailSeen) return;
    this.releaseOpening('other');
    this.voicemailSeen = true;
    this.setStatus('voicemail');
    if (this.req.brief.voicemail === 'leave_message' && this.media) {
      const media = this.media;
      await this.safe(() => media.reply(VOICEMAIL_REPLY[this.language]), this.timings.sayTimeoutMs);
    }
    await this.end('voicemail');
  }

  private async onClosed(how: MediaClose, detail?: EndDetail): Promise<void> {
    if (this.ended) return;
    if (how === 'lost') return this.end('unknown', { error: 'OUTCOME_UNKNOWN' });
    if (how === 'busy') return this.end('busy');
    if (how === 'no_answer') return this.end(this.answered ? 'completed' : 'no_answer');
    if (how === 'failed') return this.end('failed', { error: 'CALL_FAILED', ...(detail ? { detail } : {}) });
    if (this.transferred) return this.end('transferred');
    // They hung up during the agent's goodbye: the outcome is the one the model gave.
    if (this.saidEnd) return this.end(this.saidEnd, this.saidEnd === 'failed' ? { error: 'CALL_FAILED' } : {});
    if (this.voicemailSeen) return this.end('voicemail');
    return this.end(this.answered ? 'completed' : 'no_answer');
  }

  // -------------------------------------------------------------------------------------------------------------------------------
  // The in-call tools (the fixed list).

  async onTool(name: string, args: unknown): Promise<string> {
    if (this.ended) return TOOL_ANSWERS.ending;
    const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    this.logger.log('info', 'tool_call', { tool: (IN_CALL_TOOL_NAMES as readonly string[]).includes(name) ? name : 'unknown' });
    switch (name) {
      case 'send_dtmf': {
        const digits = a.digits;
        if (typeof digits !== 'string' || !DTMF_DIGITS.test(digits)) return TOOL_ANSWERS.badDigits;
        if (!this.media) return TOOL_ANSWERS.refused;
        await this.media.sendDtmf(digits);
        return TOOL_ANSWERS.pressed;
      }
      case 'send_dtmf_secret':
        return this.sendSecret(a.label);
      case 'transfer_to_owner': {
        if (!this.req.brief.transferNumber || this.req.brief.onOutOfBrief === 'call_back') return TOOL_ANSWERS.transferUnavailable;
        const reason = typeof a.reason === 'string' ? cap(a.reason.replace(/[\r\n]+/g, ' ').trim(), TRANSFER_REASON_MAX) : '';
        this.link.send({ kind: 'transfer_request', reason: this.scrub(reason) || 'outside_the_brief' });
        return TOOL_ANSWERS.transferAsked;
      }
      case 'end_call': {
        const outcome = (END_CALL_OUTCOMES as readonly string[]).includes(a.outcome as string) ? (a.outcome as CallOutcome) : 'completed';
        void this.finishAndEnd(outcome);
        return TOOL_ANSWERS.ending;
      }
      case 'report': {
        const key = a.key;
        const value = a.value;
        if (typeof key !== 'string' || !REPORT_KEY.test(key) || typeof value !== 'string' || !value.trim() || this.reports >= REPORTS_MAX) return TOOL_ANSWERS.refused;
        this.reports += 1;
        this.link.send({ kind: 'report', key, value: cap(this.scrub(value.trim()), REPORT_VALUE_MAX) });
        return TOOL_ANSWERS.recorded;
      }
      default:
        return TOOL_ANSWERS.refused;
    }
  }

  /** The model hung up: its goodbye is heard to the end first, within a limit (#1622). Stop and the other party hanging up do not wait. */
  private async finishAndEnd(outcome: CallOutcome): Promise<void> {
    if (this.saidEnd) return;
    this.saidEnd = outcome;
    const media = this.media;
    if (media && !this.transferred) await this.within(() => media.spoken(), this.timings.goodbyeMaxMs);
    await this.end(outcome, outcome === 'failed' ? { error: 'CALL_FAILED' } : {});
  }

  private async sendSecret(label: unknown): Promise<string> {
    if (typeof label !== 'string' || !this.req.brief.secretLabels.includes(label) || !this.media) return TOOL_ANSWERS.secretUnavailable;
    const requestId = randomUUID();
    const answer = new Promise<Buffer | 'not_keypad' | null>((resolve) => {
      const timer = setTimeout(() => {
        this.secretWaits.delete(requestId);
        resolve(null);
      }, this.timings.secretTimeoutMs);
      this.secretWaits.set(requestId, { resolve, timer });
    });
    this.link.send({ kind: 'secret_request', requestId, label });
    const digits = await answer;
    if (digits === 'not_keypad') {
      this.logger.log('info', 'secret_not_keypad', {});
      return TOOL_ANSWERS.secretNotKeypad;
    }
    if (!digits || this.ended) {
      digits?.fill(0);
      this.logger.log('info', 'secret_not_released', {});
      return TOOL_ANSWERS.secretUnavailable;
    }
    this.released.push(digits);
    try {
      await this.media.sendDtmf(digits.toString('utf8'));
    } catch {
      return TOOL_ANSWERS.secretUnavailable;
    }
    this.logger.log('info', 'secret_sent_as_tones', { digits: digits.length });
    return TOOL_ANSWERS.entered;
  }

  /**
   * `/secret`: the console's answer to one request. False when no such request is waiting. A refusal may say why: `not_keypad` (the
   * saved value is not only digits, E64.11); any other refusal reads as "not available".
   */
  answerSecret(requestId: string, digits: string | null, reason?: 'not_keypad' | 'unavailable'): boolean {
    const w = this.secretWaits.get(requestId);
    if (!w) return false;
    this.secretWaits.delete(requestId);
    clearTimeout(w.timer);
    if (digits === null && reason === 'not_keypad') w.resolve('not_keypad');
    else w.resolve(digits !== null && DTMF_DIGITS.test(digits) ? Buffer.from(digits, 'utf8') : null);
    return true;
  }

  // -------------------------------------------------------------------------------------------------------------------------------
  // The console's commands.

  /**
   * `/join` (E64.12): only the brief's transfer number. True when the transfer started (or will, once the call is answered); the rest is
   * events: `transferring`, then `owner_joined` and later `ended(transferred)`, or, when the owner does not answer, the call-back line,
   * a `follow_up` report and `ended(completed)`. A second Join while one is under way is the same Join.
   */
  async join(number: string): Promise<boolean> {
    if (this.ended || this.transferred || !E164.test(number) || number !== this.req.brief.transferNumber) return false;
    if (this.joining || this.pendingJoin) return true;
    if (!this.answered || !this.media) {
      this.pendingJoin = number;
      return true;
    }
    void this.doJoin(number);
    return true;
  }

  /**
   * The transfer: the worker says the transfer line itself (in the call's language, with the owner's first name when the brief has it),
   * the model goes quiet, the owner's phone rings for `transferTimeoutMs`. Answered: the agent leaves and nothing more is captured. Not
   * answered (or the dial failed): the agent comes back, says the owner will call back, reports `follow_up` and ends `completed`.
   */
  private async doJoin(number: string): Promise<void> {
    this.pendingJoin = null;
    const media = this.media;
    if (!media || this.ended || this.joining || this.transferred) return;
    this.joining = true;
    this.releaseOpening('other');
    this.setStatus('transferring');
    await this.safe(() => media.say(transferLine(this.language, this.req.brief.ownerName)), this.timings.sayTimeoutMs);
    if (this.ended) return;
    media.setIdle(true);
    // The recording stops at the transfer point: the owner's part of the call is never recorded.
    const recorder = this.recorder;
    if (recorder) await this.safe(() => media.stopRecording());
    let answered = false;
    try {
      // The ring timer is one of the call's timers: the end of the call clears it.
      await Promise.race([
        media.transfer(number, this.timings.transferTimeoutMs),
        new Promise<never>((_, reject) => this.timer('transfer', this.timings.transferTimeoutMs, () => reject(new Error('owner_no_answer')))),
      ]);
      answered = true;
    } catch {
      answered = false;
    } finally {
      this.clear('transfer');
    }
    if (this.ended) return;
    if (!answered) {
      this.joining = false;
      this.logger.log('info', 'transfer_not_answered', {});
      media.setIdle(false);
      // The agent is back on the line: so is the recording, until the call ends.
      if (recorder && !(await this.within(() => media.startRecording(recorder), 5_000))) {
        this.recordingDone = recorder.stop('recorder_error');
        this.recorder = null;
      }
      if (this.reports < REPORTS_MAX) {
        this.reports += 1;
        this.link.send({ kind: 'report', key: FOLLOW_UP_REPORT.key, value: FOLLOW_UP_REPORT.value });
      }
      await this.end('completed', { line: 'owner_no_answer' });
      return;
    }
    if (recorder) {
      this.recordingDone = recorder.stop('joined');
      this.recorder = null;
    }
    // From here the call is the owner's: no listener, no recording, no transcript, no model, no limit of ours (the owner hangs up when he is done).
    this.transferred = true;
    await this.safe(() => media.dropListeners());
    this.joining = false;
    this.clear('hold');
    this.clear('call');
    this.onHold = false;
    this.link.send({ kind: 'owner_joined' });
    this.logger.log('info', 'owner_joined', {});
    await this.safe(() => media.leave());
  }

  /**
   * `/listen` (E64.13): a listen-only access while the call is live and not the owner's, or null. The access is returned to the console
   * once and kept nowhere here; the log line says only that a listener was let in.
   */
  async listen(): Promise<ListenGrant | null> {
    const media = this.media;
    if (this.ended || this.transferred || !media) return null;
    let grant: ListenGrant;
    try {
      grant = await media.listen(LISTEN_TTL_SECONDS);
    } catch {
      this.logger.log('warn', 'listen_unavailable', {});
      return null;
    }
    // The call may have ended, or the owner taken it, while the access was minted.
    if (this.ended || this.transferred) return null;
    this.logger.log('info', 'listen_started', {});
    return grant;
  }

  /** `/hangup` (or a hang-up piggybacked on an acknowledgement): at once, no closing line; a limit (the run's budget) says one first. */
  async hangUp(reason: HangUpReason): Promise<void> {
    if (this.ended) return;
    this.hungUpBy = reason;
    if (reason === 'limit_reached' && !this.transferred) return this.end('completed', { line: 'call_limit' });
    await this.end(reason === 'stopped' ? 'stopped' : this.transferred ? 'transferred' : 'completed');
  }

  /** Ends the call once: an optional closing line, the hang-up, then `ended`. */
  async end(outcome: CallOutcome, opts: { error?: EndError; line?: ClosingLine; detail?: EndDetail } = {}): Promise<void> {
    if (this.ended) return;
    this.releaseOpening('other');
    this.ended = true;
    for (const name of [...this.timers.keys()]) this.clear(name);
    for (const [id, w] of this.secretWaits) {
      clearTimeout(w.timer);
      w.resolve(null);
      this.secretWaits.delete(id);
    }
    const media = this.media;
    if (media) {
      if (opts.line && this.answered && !this.transferred) await this.safe(() => media.say(CLOSING_LINES[this.language][opts.line!]), this.timings.sayTimeoutMs);
      if (this.recorder) await this.safe(() => media.stopRecording());
      await this.safe(() => media.hangUp());
    }
    if (this.recorder) {
      // The upload finishes after the call: it never holds up `ended`.
      this.recordingDone = this.recorder.stop(null);
      this.recorder = null;
    }
    this.status = 'ended';
    this.emit({ type: 'status', status: 'ended', at: at() });
    this.emit({
      type: 'ended',
      outcome,
      at: at(),
      ...(opts.error && (outcome === 'failed' || outcome === 'unknown') ? { error: opts.error } : {}),
      ...(opts.detail && outcome === 'failed' ? { failure: opts.detail.failure, ...(opts.detail.sipStatus ? { sipStatus: opts.detail.sipStatus } : {}) } : {}),
    });
    this.logger.log('info', 'call_ended', { outcome, by: this.hungUpBy ?? 'call', error: opts.error ? opts.error.toLowerCase() : null });
    for (const b of this.released) b.fill(0);
    this.released = [];
    this.link.callEnded();
    this.resolveEnded();
  }

  /** The worker is shutting down: end the call (outcome not known to the console otherwise) and stop delivery. */
  async abort(): Promise<void> {
    await this.end('unknown', { error: 'OUTCOME_UNKNOWN' });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.link.drained(), new Promise<void>((resolve) => (timer = setTimeout(resolve, 2_000)))]);
    clearTimeout(timer);
    this.link.close();
  }
}
