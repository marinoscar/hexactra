// The real media adapter: LiveKit (E64.9, #1512). TYPED AGAINST THE DOCUMENTED API of the pinned packages (`livekit-server-sdk`
// 2.20.2, `@livekit/rtc-node` 1.2.4, `@livekit/agents` and `@livekit/agents-plugin-openai` 1.12.0) and type-checked here, but NOT yet
// run against a LiveKit server or a real call: there is no LiveKit or Telnyx account in the build environment. The owner's first real
// calls (the PR's "Owner testing", the spike E64.3, #1506) confirm or correct it. Everything a rule depends on is in the core
// (`call.ts`), which the tests drive through the fake adapter; this file only carries audio and reports what it saw.
//
// One call:
//   1. a room `hexactra-call-<callId>` (RoomServiceClient), the agent joins it (`@livekit/rtc-node` Room, a token it mints);
//   2. an `AgentSession` with the OpenAI Live model (`GPTLiveModel`: the model, voice and key from the console's session config; the
//      in-call tools registered from the console's definitions, each calling back into the core); a VAD so the other party can cut the
//      agent off (#1614); no LiveKit Cloud recording;
//   3. ONE `createSipParticipant` to the number, through the console's trunk (address, caller number, SIP login if any) given as a
//      per-call outbound configuration, with LiveKit's noise cancellation on that leg (#1614); never retried. A SIP status ends it as busy / no answer / failed; anything else is `lost`;
//   4. keypad tones with `publishDtmf`; Join (E64.12) dials the owner's number into the same room (`createSipParticipant`, waiting until
//      answered, ringing at most the worker's 30 seconds) while the agent stays on the line: a WARM transfer. Once the owner answered,
//      the agent leaves (`leave`: the AgentSession closes, so no transcript and no model cost; the agent's room connection stays,
//      subscribed to nothing, only to see a party leave, and then deletes the room, which ends the other leg). The spike lists
//      `SipClient.transferSipParticipant` (a cold SIP REFER of the callee to the owner's number) as the other documented way; it is not
//      used: a REFER drops the call from LiveKit before the owner answers, so a no-answer could not come back to the agent, and it depends
//      on the trunk accepting REFER. The owner's real calls confirm the warm way;
//   5. after the answer, LiveKit's answering-machine detection (`voice.AMD`) reports a voicemail or a menu;
//   6. hang-up deletes the room, which ends every leg at once;
//   7. Listen in (E64.13): a hidden, subscribe-only room token per listener (`listen-token.ts`), 2 minutes to connect; at the transfer
//      point of a Join every listener is removed from the room (`dropListeners`), and deleting the room at the end removes the rest.
//   8. recording (E64.19, only when the core asks, from the answer on): the agent's own published audio track and the callee's
//      track, each read as 16 kHz mono PCM (`AudioStream`), mixed by rtc-node's `AudioMixer` in 100 ms blocks and written to the core's
//      sink. The worker records itself, NOT through LiveKit Egress: Egress uploads to a cloud bucket with its own storage credentials,
//      and call audio must reach the console only by the call's short-lived recording handle. The owner's leg (Join) and
//      a listener (subscribe-only, publishes nothing) are never mixed in: only the callee's track and the agent's own.
import { randomUUID } from 'node:crypto';
import { AudioMixer, AudioStream, Room, RoomEvent, TrackKind, type RemoteParticipant, type Track } from '@livekit/rtc-node';
import { inference, initializeLogger, llm, voice } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import { AccessToken, RoomServiceClient, ServerError, SipCallError, SipClient } from 'livekit-server-sdk';

import type { Logger } from '../log';
import { CALL_AUDIO, LIVEKIT_URL, type CheckResult, type EndDetail, type EndFailure, type LiveKitProject } from '../contract';
import { DialError, type DialRequest, type MediaAdapter, type MediaCall, type MediaClose, type MediaEvents } from '../media';
import { mintListenToken } from './listen-token';
import { waitFor } from './tracks';
import { withReserve, type ReserveStats } from './voice-reserve';

export interface LiveKitConfig {
  /** `wss://<project>.livekit.cloud` or a self-hosted server. */
  url: string;
  apiKey: string;
  apiSecret: string;
}

const CALLEE = 'callee';
const OWNER = 'owner';
const AGENT = 'hexactra-agent';
/** The keypad's DTMF event codes (RFC 4733). */
const DTMF_CODE: Record<string, number> = { '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '*': 10, '#': 11 };

const httpUrl = (url: string) => url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');

/**
 * What may be logged about a LiveKit or SIP error (#1595): its class, HTTP status, short code and SIP status. Never its message, which can
 * hold a number or an address.
 */
function errorFacts(e: unknown): Record<string, string | number> {
  const out: Record<string, string | number> = { error: e instanceof Error ? e.name.slice(0, 40) : typeof e };
  if (e instanceof ServerError) {
    out.http = e.status;
    if (typeof e.code === 'string' && /^[a-z_]{1,40}$/.test(e.code)) out.code = e.code;
  }
  if (e instanceof SipCallError && typeof e.sipStatusCode === 'number') out.sip = e.sipStatusCode;
  return out;
}

/**
 * What kind of error a failed room join was (#1600): a closed word, never the message. `tls_roots`: the worker has no system root
 * certificates (rtc-node's native TLS needs them); `auth`: LiveKit refused the token; `network`: no connection; `timeout`; `other`.
 */
export function joinErrorKind(e: unknown): 'tls_roots' | 'auth' | 'network' | 'timeout' | 'other' {
  const text = e instanceof Error ? e.message : String(e);
  if (/root certificates|certificate/i.test(text)) return 'tls_roots';
  if (/\b401\b|\b403\b|unauthori[sz]ed|invalid authorization/i.test(text)) return 'auth';
  if (text === 'timeout') return 'timeout';
  if (/connect|dns|resolve|refused|unreachable|transport/i.test(text)) return 'network';
  return 'other';
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The agents library keeps a global logger that must exist before an AgentSession is built (#1605: without it every call failed at
 * `voice_model` with "logger not initialized"). Silent: its lines could carry what was said or a model's message, and the worker logs
 * only its own facts (closed words and codes). Idempotent.
 */
let agentsLoggerReady = false;
export function ensureAgentsLogger(): void {
  if (agentsLoggerReady) return;
  initializeLogger({ pretty: false, level: 'silent' });
  agentsLoggerReady = true;
}

/** What kind of error stopped the voice model session (#1605): a closed word, never the message. */
export function voiceModelErrorKind(e: unknown): 'logger' | 'auth' | 'network' | 'timeout' | 'other' {
  const text = e instanceof Error ? e.message : String(e);
  if (/logger not initialized/i.test(text)) return 'logger';
  if (/\b401\b|\b403\b|unauthori[sz]ed|invalid api key|incorrect api key/i.test(text)) return 'auth';
  if (/timed? ?out/i.test(text)) return 'timeout';
  if (/connection|network|ECONN|ENOTFOUND|socket/i.test(text)) return 'network';
  return 'other';
}

/**
 * A "not answered" status that comes back sooner than this never rang a phone: the provider refused or could not route the call
 * (an unauthenticated trunk answers 480 or 408 in a second or two). It is reported as a refusal with its status (#1608).
 */
export const NEVER_RANG_MS = 6_000;

/** How a failed dial ended, from its SIP status and how long it took. */
export function dialEnd(e: unknown, elapsedMs = Number.POSITIVE_INFINITY): 'busy' | 'no_answer' | 'failed' | 'lost' {
  if (!(e instanceof SipCallError)) return 'lost';
  const code = e.sipStatusCode;
  if (code === 486 || code === 600) return 'busy';
  if (code === 408 || code === 480 || code === 487) return elapsedMs < NEVER_RANG_MS && code !== 487 ? 'failed' : 'no_answer';
  return typeof code === 'number' ? 'failed' : 'lost';
}

/** How long the dial's own result is waited for once the other party has left the room unanswered. */
export const DIAL_RESULT_GRACE_MS = 5_000;

/**
 * How the callee's leg ends (#1620). LiveKit puts the other party in the room while it still dials, so a refused dial shows twice: the
 * participant leaves, then the dial fails with the SIP status. Only the second says why. Before an answer, a leave therefore waits for
 * the dial's result; without one in time, a leave within `NEVER_RANG_MS` is a refusal and a later one was not answered.
 */
export function watchCallee(on: { answered: () => void; close: (how: MediaClose, detail?: EndDetail) => void; failed?: (how: MediaClose, ms: number, e: unknown) => void }, graceMs = DIAL_RESULT_GRACE_MS, now: () => number = Date.now) {
  const dialledAt = now();
  let leftAt: number | null = null;
  let answered = false;
  let grace: NodeJS.Timeout | undefined;
  return {
    /** The callee's participant left the room. */
    left(): void {
      if (answered) return on.close('remote_hangup');
      if (leftAt !== null) return;
      leftAt = now();
      const ms = leftAt - dialledAt;
      grace = setTimeout(() => (ms < NEVER_RANG_MS ? on.close('failed', { failure: 'sip_refused' }) : on.close('no_answer')), graceMs);
      grace.unref();
    },
    /** The dial succeeded: the other party answered (and may have hung up already). */
    answered(): void {
      clearTimeout(grace);
      answered = true;
      on.answered();
      if (leftAt !== null) on.close('remote_hangup');
    },
    /** The dial failed. */
    failed(e: unknown): void {
      clearTimeout(grace);
      const ms = (leftAt ?? now()) - dialledAt;
      const how = dialEnd(e, ms);
      on.failed?.(how, ms, e);
      on.close(how, dialEndDetail(how, e));
    },
  };
}

/**
 * Headers the trunk needs on the INVITE (#1608). Telnyx: `X-Telnyx-Username` set to the SIP user name, so Telnyx answers the INVITE
 * with a login challenge for that connection instead of matching it by address (Telnyx's and LiveKit's own guides). Not a secret.
 */
export function trunkHeaders(t: { provider: string; auth: { kind: 'none' } | { kind: 'sip_login'; username: string } }): Record<string, string> | undefined {
  if (t.provider === 'telnyx' && t.auth.kind === 'sip_login') return { 'X-Telnyx-Username': t.auth.username };
  return undefined;
}

/** What the console is told about a failed dial: the refusal and its SIP status (the worker's own log keeps the status of any end). */
export function dialEndDetail(how: ReturnType<typeof dialEnd>, e: unknown): EndDetail | undefined {
  const sipStatus = e instanceof SipCallError && typeof e.sipStatusCode === 'number' && e.sipStatusCode >= 100 && e.sipStatusCode <= 699 ? e.sipStatusCode : undefined;
  return how === 'failed' ? { failure: 'sip_refused', ...(sipStatus ? { sipStatus } : {}) } : undefined;
}

/**
 * Noise cancellation on a phone leg (#1614). The other party's line (a shop, a call centre, a car) is cleaned by LiveKit's Krisp filter
 * before the voice model hears it: OpenAI's Live API has no noise setting of its own. The owner's leg of a Join is left as it is: the
 * voice model has left the call by then.
 */
export const sipLegOptions = (identity: string): { krispEnabled?: true } => (identity === CALLEE ? { krispEnabled: true } : {});

/**
 * The session's voice activity detector (#1614). GPT-Live decides its own turns, but LiveKit stops PLAYING the agent's audio when the
 * other party starts to talk only with a VAD given explicitly (the one the session provisions by itself does not count for this model).
 * Without it the agent talks over the other person. The bundled detector: no extra dependency, no network.
 */
export const bargeInVad = (): inference.VAD => new inference.VAD({ model: 'silero' });

/** How long the recorder waits for a track that is late before it writes silence for it (#1622; the library's 100 ms cut words). */
export const RECORD_LATE_MS = 400;

/** How long a recording waits for both parties' audio to be on the line (#1624). Below the core's own limit. */
const RECORD_TRACKS_MS = 8_000;

/** The agent is taken as finished speaking after this long without its voice playing (it may pause between two sentences). */
const SPOKEN_QUIET_MS = 700;

/** The live voice model with a reserve in front of its voice (`voice-reserve.ts`, #1622). `pacing` is the newest session's. */
export class SteadyVoiceModel extends openai.realtime.GPTLiveModel {
  pacing: ReserveStats = { dry: 0, lateMs: 0, worstMs: 0 };

  override session(): ReturnType<openai.realtime.GPTLiveModel['session']> {
    const session = super.session();
    const gate = this.audioGate();
    const { stream, stats } = withReserve(session.audioStream, {
      durationMs: (p) => (p.frame.samplesPerChannel / p.frame.sampleRate) * 1000,
      speaking: (p) => gate.update(p.frame),
    });
    this.pacing = stats;
    Object.defineProperty(session, 'audioStream', { value: stream });
    return session;
  }
}

export class LiveKitMedia implements MediaAdapter {
  constructor(
    private readonly config: LiveKitConfig | null,
    private readonly logger: Logger,
  ) {}

  ready(): boolean {
    return !!this.config;
  }

  /** A read call with these credentials (it lists rooms): `ok`, the key refused, or LiveKit not reached. Nothing is dialled; never throws. */
  async check(project: LiveKitProject, timeoutMs = 8_000): Promise<CheckResult> {
    if (!LIVEKIT_URL.test(project.url)) return 'bad_url';
    const rooms = new RoomServiceClient(httpUrl(project.url), project.apiKey, project.apiSecret);
    try {
      await withTimeout(rooms.listRooms(), timeoutMs);
    } catch (e) {
      if (e instanceof ServerError && (e.status === 401 || e.status === 403)) return 'auth_refused';
      return 'unreachable';
    }
    // The API answered. A call also needs the agent to JOIN a room (rtc-node's own TLS connection, #1600): try it with a test room.
    const roomName = `hexactra-check-${randomUUID()}`;
    let room: Room | null = null;
    try {
      await withTimeout(rooms.createRoom({ name: roomName, emptyTimeout: 10, maxParticipants: 1 }), timeoutMs);
      const token = new AccessToken(project.apiKey, project.apiSecret, { identity: 'hexactra-check', ttl: '1m' });
      token.addGrant({ room: roomName, roomJoin: true, canPublish: false, canSubscribe: false });
      room = new Room();
      await withTimeout(room.connect(project.url, await token.toJwt(), { autoSubscribe: false, dynacast: false }), timeoutMs);
      return 'ok';
    } catch (e) {
      const kind = joinErrorKind(e);
      this.logger.log('warn', 'livekit_check_join_failed', { kind, ...errorFacts(e) });
      return kind === 'tls_roots' ? 'no_certificates' : 'join_failed';
    } finally {
      await room?.disconnect().catch(() => undefined);
      await rooms.deleteRoom(roomName).catch(() => undefined);
    }
  }

  async dial(req: DialRequest, events: MediaEvents): Promise<MediaCall> {
    // The project sent with the call (the Voice page, #1591), else the worker's own environment.
    const cfg = req.livekit ?? this.config;
    if (!cfg) throw new DialError(true, 'not_configured');
    const roomName = `hexactra-call-${req.callId}`;
    const rooms = new RoomServiceClient(httpUrl(cfg.url), cfg.apiKey, cfg.apiSecret);
    const sip = new SipClient(httpUrl(cfg.url), cfg.apiKey, cfg.apiSecret);
    let closed = false;
    const close = (how: Parameters<MediaEvents['closed']>[0], detail?: EndDetail) => {
      if (closed) return;
      closed = true;
      events.closed(how, detail);
    };

    let left = false;
    // Nothing has reached the phone network until createSipParticipant below: any failure up to there is known.
    let room: Room;
    let session: voice.AgentSession;
    let model: SteadyVoiceModel;
    // Which part of the set-up is running, so a failure says where (#1595).
    let stage: EndFailure = 'livekit_room';
    try {
      // The agent, the callee, the owner on a Join and a few listeners (E64.13).
      await rooms.createRoom({ name: roomName, emptyTimeout: 60, maxParticipants: 8 });
      const token = new AccessToken(cfg.apiKey, cfg.apiSecret, { identity: AGENT, ttl: '6h' });
      token.addGrant({ room: roomName, roomJoin: true, canPublish: true, canSubscribe: true });
      stage = 'livekit_join';
      room = new Room();
      await room.connect(cfg.url, await token.toJwt(), { autoSubscribe: true, dynacast: false });

      stage = 'voice_model';
      ensureAgentsLogger();
      const delegation = req.model.options?.delegation;
      const responsesModel = req.model.options?.responsesModel;
      model = new SteadyVoiceModel({
        model: req.model.model,
        ...(req.model.voice ? { voice: req.model.voice } : {}),
        apiKey: req.model.apiKey,
        ...(delegation === 'responses' || delegation === 'client' ? { delegation } : {}),
        ...(typeof responsesModel === 'string' && responsesModel ? { responsesOptions: { model: responsesModel } } : {}),
      });
      const tools = Object.fromEntries(
        req.tools.map((t) => [
          t.name,
          llm.tool({
            description: t.description,
            parameters: t.parameters as never,
            execute: async (args: unknown) => events.toolCall(t.name, args),
          }),
        ]),
      );
      const agent = new voice.Agent({ instructions: req.instructions, tools });
      session = new voice.AgentSession({ llm: model, vad: bargeInVad() });
      session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
        if (ev.isFinal) events.turn('other', ev.transcript);
      });
      // The other party starts and stops talking (the session's VAD): the core times the start of the call by it (#1628).
      session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
        if (ev.newState === 'speaking') events.speaking(true);
        else if (ev.oldState === 'speaking') events.speaking(false);
      });
      session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
        const item = ev.item as { type?: string; role?: string; textContent?: string };
        if (item.type === 'message' && item.role === 'assistant' && item.textContent) events.turn('agent', item.textContent);
      });
      // The session closing by itself is a lost call; closing it ourselves after a transfer (`leave`) is not.
      session.on(voice.AgentSessionEventTypes.Close, () => {
        if (!left) close('lost');
      });
      // Recording is the worker's own (E64.19), never LiveKit Cloud's session recording.
      // `room` is the CommonJS build of rtc-node; the agents package names the ES module build of the same class.
      await session.start({ agent, room: room as never, record: false });
    } catch (e) {
      this.logger.log('error', 'livekit_setup_failed', { stage, ...(stage === 'livekit_join' ? { kind: joinErrorKind(e) } : stage === 'voice_model' ? { kind: voiceModelErrorKind(e) } : {}), ...errorFacts(e) });
      await rooms.deleteRoom(roomName).catch(() => undefined);
      throw new DialError(true, 'failed', { failure: stage });
    }

    let callee: ReturnType<typeof watchCallee> | null = null;
    room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
      if (p.identity === CALLEE) callee?.left();
      // After the agent left, the owner hanging up ends the call for the other party too.
      else if (p.identity === OWNER && left) close('remote_hangup');
    });

    const trunk = {
      hostname: req.telephony.trunkAddress,
      ...(req.telephony.auth.kind === 'sip_login' ? { authUsername: req.telephony.auth.username, authPassword: req.telephony.auth.password } : {}),
    };
    const headers = trunkHeaders(req.telephony);
    const dialOne = (number: string, identity: string, ringMs: number) =>
      sip.createSipParticipant('', number, roomName, { fromNumber: req.telephony.callerNumber, participantIdentity: identity, waitUntilAnswered: true, ringingTimeout: Math.ceil(ringMs / 1000), playDialtone: false, ...sipLegOptions(identity), ...(headers ? { headers } : {}) }, trunk as never);

    // THE dial. Never retried.
    events.ringing();
    const answeredAt = { t: 0 };
    const watch = watchCallee({
      answered: () => {
        answeredAt.t = Date.now();
        events.answered();
      },
      close,
      failed: (how, ms, e) => this.logger.log('warn', 'sip_dial_ended', { how, ms, login: req.telephony.auth.kind === 'sip_login', ...errorFacts(e) }),
    });
    callee = watch;
    void dialOne(req.to, CALLEE, req.ringTimeoutMs).then(
      () => {
        watch.answered();
        // LiveKit's answering-machine detection (`voice.AMD`, documented for Node): a voicemail greeting or a menu. Its failure
        // changes nothing: the core's phrase lists (`detect.ts`) still apply.
        void (async () => {
          try {
            const amd = new voice.AMD(session, { participantIdentity: CALLEE });
            const done = await amd.execute();
            const c = String(done.category);
            if (c === 'machine-vm' || c === 'machine-unavailable') events.voicemail();
            else if (c === 'machine-ivr') events.menu();
          } catch {
            this.logger.log('warn', 'amd_unavailable', {});
          }
        })();
      },
      (e: unknown) => watch.failed(e),
    );
    const usage = setInterval(() => {
      if (answeredAt.t) events.usage(Math.round((Date.now() - answeredAt.t) / 1000), null);
    }, 10_000);

    let mixer: AudioMixer | null = null;
    /** Counts starts and stops: a start still waiting for the audio gives up when the recording was stopped meanwhile (a Join). */
    let recordRun = 0;
    const stopRecording = async () => {
      recordRun += 1;
      const m = mixer;
      mixer = null;
      await m?.aclose().catch(() => undefined);
    };
    const audioTrack = (pubs: Map<string, { kind?: TrackKind; track?: Track }> | undefined): Track | null => {
      for (const p of pubs?.values() ?? []) if (p.kind === TrackKind.KIND_AUDIO && p.track) return p.track;
      return null;
    };

    // Two reasons hold the model's replies: a phone hold (`setIdle`) and the start of the call (`holdReplies`, #1628). Either one holds.
    const quiet = { idle: false, opening: false };
    const applyQuiet = () => {
      try {
        if (quiet.idle || quiet.opening) session.pauseReplyAuthorization();
        else session.resumeReplyAuthorization();
      } catch {
        // The session may be closing.
      }
    };

    let hungUp = false;
    // Every listener identity minted, with the time its token stops being accepted at connect.
    const listeners = new Map<string, number>();
    let listenSweep: NodeJS.Timeout | null = null;
    const removeListeners = () => Promise.all([...listeners.keys()].map((id) => rooms.removeParticipant(roomName, id).catch(() => undefined)));
    return {
      say: async (text) => {
        await session.generateReply({ instructions: `Say exactly this sentence and nothing else: "${text.replace(/"/g, "'")}"` }).waitForPlayout();
      },
      reply: async (instruction) => {
        await session.generateReply({ instructions: instruction }).waitForPlayout();
      },
      spoken: async () => {
        for (let quiet = 0; quiet < SPOKEN_QUIET_MS && !closed; quiet += 100) {
          await new Promise((r) => setTimeout(r, 100));
          if (session.agentState === 'speaking') quiet = -100;
        }
      },
      sendDtmf: async (digits) => {
        for (const d of digits) {
          await room.localParticipant!.publishDtmf(DTMF_CODE[d]!, d);
          await new Promise((r) => setTimeout(r, 120));
        }
      },
      transfer: async (number, timeoutMs) => {
        try {
          await dialOne(number, OWNER, timeoutMs);
        } catch (e) {
          // Not answered, declined or failed: the owner's leg is removed if it is still ringing; the agent comes back.
          await rooms.removeParticipant(roomName, OWNER).catch(() => undefined);
          throw e;
        }
      },
      leave: async () => {
        if (left) return;
        left = true;
        // Nothing is recorded once the agent leaves (the core stopped it at the transfer already; this is the backstop).
        await stopRecording();
        // The model leaves: no more transcript, no more model cost. The room (and both phone legs) stays.
        await session.close().catch(() => undefined);
        try {
          for (const p of room.remoteParticipants.values()) for (const pub of p.trackPublications.values()) pub.setSubscribed(false);
        } catch {
          // Nothing to unsubscribe from.
        }
      },
      setIdle: (idle) => {
        quiet.idle = idle;
        applyQuiet();
        try {
          if (idle) void session.interrupt({ force: true });
        } catch {
          // The session may be closing.
        }
      },
      holdReplies: (on) => {
        quiet.opening = on;
        applyQuiet();
      },
      listen: async (ttlSeconds) => {
        const { identity, token } = await mintListenToken(cfg.apiKey, cfg.apiSecret, roomName, ttlSeconds);
        const expiresAt = Date.now() + ttlSeconds * 1000;
        listeners.set(identity, expiresAt);
        return { url: cfg.url, token, expiresAt: new Date(expiresAt).toISOString() };
      },
      dropListeners: async () => {
        await removeListeners();
        // A token minted before the transfer point may still connect until it expires: it is removed again every few seconds until then.
        const last = Math.max(0, ...listeners.values());
        if (listenSweep || last <= Date.now()) return;
        listenSweep = setInterval(() => {
          if (Date.now() > last + 5_000 || hungUp) {
            if (listenSweep) clearInterval(listenSweep);
            listenSweep = null;
            return;
          }
          void removeListeners();
        }, 3_000);
        listenSweep.unref();
      },
      startRecording: async (sink) => {
        if (mixer) return;
        const run = (recordRun += 1);
        const { theirs, ours } = await waitFor(
          () => {
            const callee = [...room.remoteParticipants.values()].find((p) => p.identity === CALLEE);
            const theirs = audioTrack(callee?.trackPublications);
            const ours = audioTrack(room.localParticipant?.trackPublications);
            return theirs && ours ? { theirs, ours } : null;
          },
          () => run === recordRun,
          RECORD_TRACKS_MS,
        );
        const m = new AudioMixer(CALL_AUDIO.sampleRate, CALL_AUDIO.channels, { blocksize: CALL_AUDIO.sampleRate / 10, streamTimeoutMs: RECORD_LATE_MS });
        m.addStream(new AudioStream(theirs, CALL_AUDIO.sampleRate, CALL_AUDIO.channels));
        m.addStream(new AudioStream(ours, CALL_AUDIO.sampleRate, CALL_AUDIO.channels));
        mixer = m;
        void (async () => {
          try {
            for await (const frame of m) {
              if (mixer !== m) break;
              sink.write(Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength));
            }
          } catch {
            this.logger.log('warn', 'recording_stream_failed', {});
          }
        })();
      },
      stopRecording,
      hangUp: async () => {
        if (hungUp) return;
        hungUp = true;
        left = true;
        closed = true;
        clearInterval(usage);
        // Counts only (#1622): `dry` above 0 means the voice still broke up, because its audio reached the worker too late.
        this.logger.log('info', 'voice_pacing', { dry: model.pacing.dry, late_ms: model.pacing.lateMs, worst_ms: model.pacing.worstMs });
        await stopRecording();
        if (listenSweep) clearInterval(listenSweep);
        await rooms.deleteRoom(roomName).catch(() => undefined);
        await session.close().catch(() => undefined);
        await room.disconnect().catch(() => undefined);
      },
    };
  }
}
