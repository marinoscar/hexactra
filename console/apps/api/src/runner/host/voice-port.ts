// The phone of a run (E64.10, #1513; epic E64 #1503): `ctx.ext.voice`, its `VoicePort` bound to the voice providers the administrator chose
// (`VoiceSettingsService.forUser`: the combination; `VoiceProviderRegistry`: the three providers; `VoiceCredentials`: their keys at the moment
// of the call) and the writer of the run's calls (`CallsService`: `run_calls`, `run_call_turns`). Bound only when the run's snapshot says the
// phone is on (`voice-availability.ts`); otherwise `voice` is absent and `phone_call` is not offered.
//
// The rules this file keeps (the tool, its gate and the intent step are the package's, `@marinoscar/hexactra-voice-agent`):
//   - the numbers the owner gave are computed here, on the server, from the owner's own text only (`ownerTexts`): a task's goal as the
//     owner wrote it, its parameter values the owner gave, its allowed numbers, the owner's messages of the chat, and the goal of a run the
//     owner (or their API client) started, and what the owner typed in answer to a question of this run. Never a page, a tool result, a memory, an email, a connection's content or model text;
//   - a number of the owner's contacts is dialled only when that same text names the contact (E64.40, `contact-numbers.ts`); there the choice
//     the owner picked in a question of this run counts too;
//   - one call at a time per run;
//   - the owner's Stop hangs the call up at once (`hangUp('stopped')` from the abort listener, before any later event is handled); a Pause
//     never aborts the call: it is "after this call";
//   - the call's cost is added to the run as it arrives (`CallsService.addCost`) and to the job's budget; when the cost budget is reached the
//     engine is told `limit_reached` (the worker closes politely and hangs up). The console prices the call (E64.25, `call-pricing.ts`): a
//     usage the engine reports with no price, and an answered call it reported no cost for, is priced from the providers' per-minute
//     prices; a provider with no price makes the cost unknown (`costKnown: false`), never $0 known;
//   - a port error before anything was dialled is a `VoiceToolError` (nothing placed); anything after the engine may have dialled is a
//     result, `unknown` when the engine cannot tell. The call is never placed twice by this file.
//   - keys are wiped after the call; no key, number, instruction or provider text reaches a log line (codes and error names only);
//   - a saved value entered on the keypad (E64.11, `voice-secrets.ts`) is masked out of every later turn and reported fact before it
//     is written (the second pass; the calls service masks by pattern too), and its digest is wiped when the call ends.
import { extractGivenNumbers, VoiceToolError, type CallBrief, type CallOutcome, type CallResult, type VoiceExt, type VoicePort } from '@marinoscar/hexactra-voice-agent';
import type { BudgetTracker } from '@marinoscar/hexactra-agent';

import { briefSecretIn } from '../../voice/brief-secrets';
import { callNumberHash } from '../../voice/calls/call-number';
import type { CallBrief as EngineBrief, CallHandle } from '../../voice/engine/call-engine-provider';
import type { CallSpeaker } from '../../voice/voice.events';
import { isVoiceError, toVoiceError, type VoiceErrorCode } from '../../voice/voice.errors';
import { SIP_PASSWORD_SUFFIX } from '../../voice/telephony/telephony-provider';
import { wipeVoiceAuth, type VoiceAuth, type VoiceProviderKind } from '../../voice/voice.auth';
import type { VoiceProviderCommon } from '../../voice/voice.provider';
import { readRunInputs, type InputSource } from '../../tasks/task-params.schemas';
import type { HostDeps, RunVoiceDeps } from './deps';
import type { SnapshotVoice } from './voice-availability';
import { callSecretItems, releaseSecretHook, type CallSecretKinds } from './voice-secrets';
import { ReleasedDigits, type CallSecretItem } from '../../voice/call-secrets';
import { CallJoin, joinBinding, type JoinBinding } from './voice-join';
import { callPricesOf, type CallPrices } from '../../voice/calls/call-pricing';
import { contactNumbers } from './contact-numbers';
import type { SnapshotConnection } from '../../policies/policy-snapshot';
import { ownerAnswersOf } from './owner-answers';
import { CallCost } from './voice-cost';
import { callFailureText } from '../../voice/call-failure';


/** The sources of a task parameter value that are the owner's own (never a memory, an email or saved details). */
export const OWNER_VALUE_SOURCES: ReadonlySet<InputSource> = new Set<InputSource>(['provided', 'default', 'asked', 'schedule']);

/** What `ownerTexts` reads of a run. */
export interface OwnerTextsRun {
  goal: string;
  trigger: string;
  taskId: string | null;
  conversationId: string | null;
  inputs: unknown;
  task: { goal: string; allowedNumbers?: readonly string[] | null } | null;
}

/**
 * The owner's own text of a run, where the numbers they gave are found (`extractGivenNumbers`, in the package):
 *   - a task's run: the task's goal as the owner wrote it (the template, never the goal with values a memory or an email filled in), the
 *     values the owner gave (provided, a default, asked, a schedule's), and the task's allowed numbers;
 *   - a chat's run: the owner's own messages of the chat (never the chat model's words, nor the goal the chat model wrote);
 *   - any other run (the console's start form, the API, MCP, a schedule): its goal, written by the owner or their client.
 */
export function ownerTexts(run: OwnerTextsRun, chatMessages: readonly string[] = []): string[] {
  const out: string[] = [];
  const fromChat = run.trigger === 'chat' || run.conversationId !== null;
  if (run.task) {
    out.push(run.task.goal);
    for (const v of Object.values(readRunInputs(run.inputs)?.values ?? {})) if (v && OWNER_VALUE_SOURCES.has(v.source) && typeof v.value === 'string') out.push(v.value);
    out.push(...(run.task.allowedNumbers ?? []));
  } else if (!fromChat) {
    out.push(run.goal);
  }
  if (fromChat) out.push(...chatMessages);
  return out;
}

/** The owner's own messages of the run's chat (newest 200), or none. A failed read is none: fewer numbers and links, never more. */
export async function chatMessagesOf(d: Pick<HostDeps, 'prisma' | 'log'>, userId: string, conversationId: string | null): Promise<string[]> {
  if (!conversationId) return [];
  try {
    const rows = await d.prisma.chatMessage.findMany({ where: { conversationId, role: 'user', conversation: { userId } }, orderBy: { seq: 'desc' }, take: 200, select: { text: true } });
    return rows.map((r) => r.text);
  } catch (e) {
    d.log.warn(`run: the chat messages could not be read (${e instanceof Error ? e.name : 'error'})`);
    return [];
  }
}

/** What the port reads of the run while a call lasts: the step that placed the call (the intent's seq) and the job's budget. */
export interface VoiceLive {
  stepSeq(): number;
  tracker: Pick<BudgetTracker, 'add' | 'state'> | null;
}

export interface BindVoiceInput {
  userId: string;
  orgId: string | null;
  runId: string;
  voice: SnapshotVoice | null;
  run: OwnerTextsRun & { recordCalls?: boolean | null; task: (OwnerTextsRun['task'] & { phoneInstructions?: string | null }) | null };
  live: VoiceLive;
  /** The run's accounts: a contact's number is looked up in those with Contacts switched on (E64.40). Absent: none. */
  connections?: readonly SnapshotConnection[];
  /** An AI app started the run: an answer the app relayed counts, as its goal does (E64.40). Absent: no. */
  appRun?: boolean;
  /** The saved values the run allows a call to enter on the keypad (E64.11): the run's own opt-ins. Absent: none. */
  secrets?: CallSecretKinds;
}

/** The voice context of one job of a run, or null (the phone off for the run, or the module absent). Never throws. */
export async function bindVoice(d: Pick<HostDeps, 'voice' | 'prisma' | 'log' | 'notifier' | 'connections'>, s: BindVoiceInput): Promise<VoiceExt | null> {
  const v = d.voice;
  if (!s.voice || !v) return null;
  try {
    const [u, messages, answers, secretItems] = await Promise.all([
      v.settings.forUser(s.userId),
      chatMessagesOf(d, s.userId, s.run.conversationId),
      ownerAnswersOf(d, { userId: s.userId, runId: s.runId, appRun: s.appRun === true }),
      callSecretItems(v, d, { userId: s.userId, runId: s.runId, kinds: s.secrets ?? { logins: false, identity: false } }),
    ]);
    const texts = [...ownerTexts(s.run, messages), ...answers.typed];
    const contactNumber = contactNumbers(d, { userId: s.userId, runId: s.runId, connections: s.connections ?? [], texts: [...texts, ...answers.chosen] });
    const taskText = s.run.task?.phoneInstructions?.trim() || null;
    return {
      enabled: true,
      port: voicePort(v, { userId: s.userId, orgId: s.orgId, runId: s.runId, live: s.live, log: d.log, join: joinBinding(d, s.userId, { ...s.run, id: s.runId }), db: d.prisma, secretItems }),
      givenNumbers: new Set(extractGivenNumbers(texts)),
      ...(contactNumber ? { contactNumber } : {}),
      allowedNumbers: [...(s.run.task?.allowedNumbers ?? [])],
      // The instructions: the task's text for both languages, else the owner's (their own text, or the shipped text of each language, E64.14).
      instructions: taskText ?? u.instructions,
      instructionsByLanguage: taskText ? { en: taskText, es: taskText } : { ...u.instructionsByLanguage },
      limits: { ...u.limits },
      defaults: { language: u.language, onOutOfBrief: u.onOutOfBrief, voicemail: 'hang_up', record: s.run.recordCalls === true },
      // The labels of the saved values a call may send as keypad tones (E64.11): labels only, never a value.
      secretLabels: [...secretItems.keys()],
      // What a brief may not hold (E64.47, #1648): real secrets only. The owner's phone number or a reference number is what a call needs.
      secretIn: briefSecretIn,
      // A number is remembered by the call row's keyed hash, never stored (E64.24, #1576): the unknown-outcome rule and the intent step use it.
      numberKey: (e164) => callNumberHash(e164),
    };
  } catch (e) {
    d.log.warn(`run ${s.runId}: the phone could not be bound (${e instanceof Error ? e.name : 'error'}): not offered in this job`);
    return null;
  }
}

/** A closed code thrown before anything was dialled, as the tool reads it. */
export function toolErrorOf(code: VoiceErrorCode): VoiceToolError {
  if (code === 'LIMIT_REACHED') return new VoiceToolError('LIMIT_REACHED');
  if (code === 'NOT_CONFIGURED' || code === 'VOICE_OFF' || code === 'NUMBER_REFUSED') return new VoiceToolError('NOT_CONFIGURED');
  return new VoiceToolError('UNAVAILABLE');
}

const SPEAKER: Record<CallSpeaker, string> = { agent: 'Agent', other: 'Them', owner: 'Owner' };
/** The excerpt the model reads: the end of the masked transcript (the package caps it again). */
export const EXCERPT_CHARS = 3_900;

interface PortContext {
  userId: string;
  orgId: string | null;
  runId: string;
  live: VoiceLive;
  log: HostDeps['log'];
  /** E64.11: where a keypad release is recorded, and the saved values a call may enter (none when absent). */
  db?: HostDeps['prisma'];
  secretItems?: ReadonlyMap<string, CallSecretItem>;
  /** Join (E64.12, `voice-join.ts`). */
  join?: JoinBinding;
}

/** The `VoicePort` of one job. One call at a time. */
export function voicePort(v: RunVoiceDeps, c: PortContext): VoicePort {
  let busy = false;
  return {
    async placeCall(brief, signal) {
      if (busy) throw new VoiceToolError('UNAVAILABLE');
      busy = true;
      try {
        return await place(v, c, brief, signal);
      } finally {
        busy = false;
      }
    },
  };
}

async function place(v: RunVoiceDeps, c: PortContext, brief: CallBrief, signal: AbortSignal): Promise<CallResult> {
  const who = { userId: c.userId, orgId: c.orgId };
  let u;
  try {
    u = await v.settings.forUser(c.userId);
  } catch {
    throw new VoiceToolError('UNAVAILABLE');
  }
  // Switched off since the run started (or the combination no longer valid): the tool stays offered and the call is refused.
  if (!u.phoneOn || !u.combination) throw new VoiceToolError('NOT_CONFIGURED');
  const tel = v.registry.getTelephony(u.combination.telephony);
  const model = v.registry.getVoiceModel(u.combination.voiceModel);
  const engine = v.registry.getEngine(u.combination.engine);
  if (!tel || !model || !engine) throw new VoiceToolError('NOT_CONFIGURED');
  const auths: VoiceAuth[] = [];
  const authOf = async (kind: VoiceProviderKind, p: VoiceProviderCommon): Promise<VoiceAuth> => {
    if (p.credential === 'ai_service') return { kind: 'ai_service', userId: c.userId, orgId: c.orgId };
    if (p.credential === 'none') return { kind: 'none' };
    let key;
    try {
      key = await v.credentials.resolve(kind, p.id, who);
    } catch {
      throw new VoiceToolError('UNAVAILABLE');
    }
    if (!key) throw new VoiceToolError('NOT_CONFIGURED');
    // A SIP login's user name is the provider's setting: the provider reads it itself; the password is the stored secret.
    const auth: VoiceAuth = p.credential === 'api_key' ? { kind: 'api_key', key } : { kind: 'sip_login', username: '', password: key };
    auths.push(auth);
    return auth;
  };
  try {
    const telAuth = await authOf('telephony', tel);
    const modelAuth = await authOf('voice_model', model);
    const engineAuth = await authOf('engine', engine);
    let dial, session;
    try {
      dial = await tel.dialConfig(telAuth);
      session = await model.sessionConfig({ language: brief.language, auth: modelAuth });
    } catch (e) {
      throw toolErrorOf(toVoiceError(e).code);
    }
    // The trunk's SIP login (#1608): the user name is the provider's setting, the password its second credential. Without the
    // password the call goes out without a login (the trunk may accept the engine by address), and the step's refusal names it.
    let sipLogin: Extract<VoiceAuth, { kind: 'sip_login' }> | undefined;
    if (dial.sipUsername && tel.sipPassword) {
      let password;
      try {
        password = await v.credentials.resolve('telephony', `${tel.id}${SIP_PASSWORD_SUFFIX}`, who);
      } catch {
        throw new VoiceToolError('UNAVAILABLE');
      }
      if (password) {
        sipLogin = { kind: 'sip_login', username: dial.sipUsername, password };
        auths.push(sipLogin);
      }
    }
    // Stop before anything was dialled: nothing is placed (the tool reads the owner's Stop).
    if (signal.aborted) throw new Error('stopped before dialling');
    // The prices are read once, before the call: the console prices the seconds the engine reports without a price (E64.25).
    const prices = await callPricesOf((kind, id) => v.settings.costPerMinuteOf(kind, id), { telephony: tel.id, voice_model: model.id, engine: engine.id });
    let callId: string;
    try {
      callId = (await v.calls.start({ userId: c.userId, runId: c.runId, stepSeq: c.live.stepSeq(), to: brief.to, language: brief.language, telephonyProvider: tel.id, voiceModelProvider: model.id, engineProvider: engine.id, voiceModel: session.model, recorded: brief.record })).id;
    } catch (e) {
      c.log.warn(`run ${c.runId}: the call row could not be written (${e instanceof Error ? e.name : 'error'}): no call placed`);
      throw new VoiceToolError('UNAVAILABLE');
    }
    const engineBrief: EngineBrief = {
      callId,
      to: brief.to,
      language: brief.language,
      goal: brief.goal,
      facts: Object.fromEntries(brief.facts.map((f, i) => [`Fact ${i + 1}`, f])),
      instructions: brief.instructions,
      limits: { ...brief.limits },
      transferNumber: u.transferNumber,
      record: brief.record,
      voicemail: brief.voicemail,
      onOutOfBrief: brief.onOutOfBrief,
      secretLabels: [...brief.secretLabels],
      openingLine: null,
      ownerName: u.transferNumber ? ((await c.join?.ownerName()) ?? null) : null,
    };
    const join = new CallJoin(v, c, callId, { transferNumber: u.transferNumber, onOutOfBrief: brief.onOutOfBrief, transfer: engine.capabilities.transfer }, c.join);
    const reported: Record<string, string> = {};
    // The values released on this call (digests only), for the second masking pass of every later turn and reported fact.
    const released = new ReleasedDigits();
    let handle: CallHandle;
    try {
      handle = await engine.placeCall(engineBrief, {
        telephony: { provider: tel.id, config: dial, auth: telAuth, ...(sipLogin ? { sipLogin } : {}) },
        voiceModel: { provider: model.id, config: session, auth: modelAuth },
        auth: engineAuth,
        signal,
        inCall: {
          reported: (key, value) => void (reported[key] = released.mask(value)),
          ...join.hooks,
          ...(c.secretItems?.size && c.db ? { releaseSecret: releaseSecretHook(v, { userId: c.userId, runId: c.runId, items: c.secretItems, db: c.db, log: c.log }, { callId, number: brief.to, labels: engineBrief.secretLabels ?? [], released }) } : {}),
        },
      });
    } catch (e) {
      released.wipe();
      return refusedByEngine(v, c, callId, e);
    }
    join.attach(handle, engine.capabilities.listen);
    try {
      return await follow(v, c, handle, callId, signal, reported, released, prices, join);
    } finally {
      join.detach();
      released.wipe();
    }
  } finally {
    for (const a of auths) wipeVoiceAuth(a);
  }
}

/** The engine threw: nothing was dialled (a closed code the tool reads), or it cannot tell (`unknown`, never redialled). */
async function refusedByEngine(v: RunVoiceDeps, c: PortContext, callId: string, e: unknown): Promise<CallResult> {
  const code: VoiceErrorCode = isVoiceError(e) ? e.code : 'OUTCOME_UNKNOWN';
  const outcome: CallOutcome | null = code === 'OUTCOME_UNKNOWN' ? 'unknown' : code === 'CALL_FAILED' ? 'failed' : code === 'STOPPED' ? 'stopped' : null;
  await safe(c, 'end', () => v.calls.end(callId, { outcome: outcome ?? 'failed', summary: outcome ? null : 'No call was placed.' }));
  if (!outcome) throw toolErrorOf(code);
  return { callId, outcome, summary: '', reported: {}, durationS: 0, transcriptExcerpt: '' };
}

/** The call's events, written as they arrive; Stop hangs up at once; the cost counts toward the run's budget. */
async function follow(v: RunVoiceDeps, c: PortContext, handle: CallHandle, callId: string, signal: AbortSignal, reported: Record<string, string>, released: ReleasedDigits, prices: CallPrices, join?: CallJoin): Promise<CallResult> {
  let hungUp = false;
  const hang = (reason: 'stopped' | 'limit_reached') => {
    if (hungUp) return;
    hungUp = true;
    void handle.hangUp(reason).catch(() => undefined);
  };
  // The owner's Stop: the engine is told before any later event is handled.
  const onAbort = () => hang('stopped');
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const lines: string[] = [];
  const cost = new CallCost(prices, c.live.tracker, (usd, known) => safe(c, 'cost', () => v.calls.addCost(callId, { usd, ...(known ? {} : { known: false }) })));
  let outcome: CallOutcome = 'unknown';
  // Why a failed call failed (#1595): one sentence from the worker's closed code, for the call row and the agent.
  let failureText: string | null = null;
  const started = Date.now();
  // The run's cost budget is reached mid-call: the worker closes politely and hangs up (never after the owner joined: the call is theirs).
  const overBudget = () => {
    if (c.live.tracker?.state().exhausted === 'cost' && !join?.joined) hang('limit_reached');
  };
  try {
    for await (const ev of handle.events) {
      if (signal.aborted) hang('stopped');
      if (ev.type === 'status') {
        if (ev.status !== 'ended') await safe(c, 'status', () => v.calls.setStatus(callId, ev.status, { at: new Date(ev.at) }));
      } else if (ev.type === 'turn') {
        // After the owner joined nothing of the call is kept (E64.12).
        if (join?.joined) continue;
        // The second pass: a value released on this call is masked before the write, read back in any form (E64.11).
        const t = await safe(c, 'turn', () => v.calls.appendTurn(callId, { speaker: ev.speaker, text: released.mask(ev.text), at: new Date(ev.at) }));
        if (t) lines.push(`${SPEAKER[ev.speaker]}: ${t.text}`);
      } else if (ev.type === 'cost') {
        if (await cost.report(ev.usd, ev.seconds)) overBudget();
      } else if (ev.type === 'ended') {
        outcome = ev.outcome;
        if (ev.outcome === 'failed') failureText = callFailureText(ev.failure, ev.sipStatus);
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  await join?.settled();
  const all = Object.fromEntries(Object.entries({ ...(handle.reported?.() ?? {}), ...reported }).map(([k, val]) => [k, released.mask(val)]));
  const view = await safe(c, 'end', () => v.calls.end(callId, { outcome, reported: all, ...cost.endInput(), ...(join?.joined ? { joinedByOwner: true } : {}), ...(failureText ? { summary: failureText } : {}) }));
  // The seconds the call used, as the calls service counted them, priced by the console when the engine gave no price.
  if (view) await cost.settle(view.talkSeconds + view.holdSeconds);
  const text = lines.join('\n');
  return {
    callId,
    outcome,
    summary: '',
    ...(failureText ? { failure: failureText } : {}),
    // What the other party said is masked by the calls service before it is stored; the tool masks and caps it again.
    reported: view?.reported ?? {},
    durationS: view ? view.talkSeconds + view.holdSeconds : Math.round((Date.now() - started) / 1000),
    transcriptExcerpt: text.length > EXCERPT_CHARS ? text.slice(text.length - EXCERPT_CHARS) : text,
  };
}

/** A write of the call that failed never ends the call: logged with the error's name only. */
async function safe<T>(c: PortContext, what: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    c.log.warn(`run ${c.runId}: the call's ${what} could not be written (${e instanceof Error ? e.name : 'error'})`);
    return null;
  }
}
