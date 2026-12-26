// The phone's host binding (E64.10, #1513) without a database: the availability rule as a table, the owner's own text the numbers are read
// from, and the VoicePort over the fake providers (telephony, voice model, call engine) and an in-memory call writer. No network, no phone.
import { BudgetTracker, computeEffectiveBudget } from '@marinoscar/hexactra-agent';
import { extractGivenNumbers, isVoiceToolError, type CallBrief } from '@marinoscar/hexactra-voice-agent';
import { defaultPhoneInstructions } from '@app/shared/phone-instructions';

import { SecretBytes } from '../src/secrets/secrets-provider.port';
import type { RunVoiceDeps } from '../src/runner/host/deps';
import { APP_CALLS_OFF_NOTE, appAllowsCalls, appCallsOffNote, phoneCallsCheck, readSnapshotVoice, runVoice, voiceAvailability } from '../src/runner/host/voice-availability';
import { bindVoice, ownerTexts, voicePort } from '../src/runner/host/voice-port';
import { FakeCallEngine } from '../src/voice/testing/fake-call-engine';
import { FakeTelephony } from '../src/voice/testing/fake-telephony';
import { FakeVoiceModel } from '../src/voice/testing/fake-voice-model';
import type { CallEvent } from '../src/voice/voice.events';
import type { CallEngineDeps } from '../src/voice/engine/call-engine-provider';

const NUMBER = '+15555550199';
const at = () => new Date().toISOString();
const log = { warn: jest.fn(), log: jest.fn(), error: jest.fn() } as never;

describe('voiceAvailability: the rule, a row per line', () => {
  const on = { deploymentOn: true, providersConfigured: true, userOn: true, isolated: false, appAllows: null };
  it.each([
    ['all on, no app', on, true],
    ['the deployment off', { ...on, deploymentOn: false }, false],
    ['no valid combination', { ...on, providersConfigured: false }, false],
    ["the owner's Phone off", { ...on, userOn: false }, false],
    ['a benchmark trial', { ...on, isolated: true }, false],
    ["an app without allowCalls (until E64.21: every app)", { ...on, appAllows: false }, false],
    ['an app with allowCalls', { ...on, appAllows: true }, true],
  ])('%s', (_name, inputs, expected) => {
    expect(voiceAvailability(inputs)).toBe(expected);
  });

  it("reads an app's allowCalls defensively: absent is off, no app is null", () => {
    expect(appAllowsCalls(null)).toBeNull();
    expect(appAllowsCalls({ clientId: 'c' } as never)).toBe(false);
    expect(appAllowsCalls({ clientId: 'c', allowCalls: true } as never)).toBe(true);
  });

  it('the snapshot field is read defensively', () => {
    expect(readSnapshotVoice({ voice: { on: true } })).toEqual({ on: true });
    expect(readSnapshotVoice({ voice: { on: 'yes' } as never })).toBeNull();
    expect(readSnapshotVoice({})).toBeNull();
  });
});

describe('ownerTexts: the numbers the owner gave come from their own text only', () => {
  const values = { a: { value: 'Call (555) 555-0101', source: 'provided', label: 'A' }, b: { value: '555-555-0102', source: 'memory', label: 'B' }, c: { value: '555-555-0103', source: 'email', label: 'C' }, d: { value: '555-555-0104', source: 'default', label: 'D' } };
  it("a task's run: the goal as written, the values the owner gave, the allowed numbers; never a memory's or an email's value", () => {
    const texts = ownerTexts({ goal: 'Call 555-555-0102 and 555-555-0103', trigger: 'manual', taskId: 't', conversationId: null, inputs: { values }, task: { goal: 'Call the pharmacy at {{A}}', allowedNumbers: ['+15555550105'] } });
    expect(extractGivenNumbers(texts)).toEqual(['+15555550101', '+15555550104', '+15555550105']);
  });
  it("a chat's run: the owner's messages, never the goal the chat model wrote", () => {
    expect(extractGivenNumbers(ownerTexts({ goal: 'Call 555-555-0106', trigger: 'chat', taskId: null, conversationId: 'c', inputs: null, task: null }, ['please call 555 555 0107']))).toEqual(['+15555550107']);
  });
  it('a one-off run: its goal', () => {
    expect(extractGivenNumbers(ownerTexts({ goal: 'Call +1 555 555 0108 about my order', trigger: 'api', taskId: null, conversationId: null, inputs: null, task: null }))).toEqual(['+15555550108']);
  });
});

/** An in-memory writer of a run's calls: what the port wrote, in order. */
function fakeCalls() {
  const rows: { id: string; to: string; stepSeq: number; status: string; outcome: string | null; turns: { speaker: string; text: string }[]; cost: number; reported: Record<string, string> }[] = [];
  const writes: string[] = [];
  let onTurn: (() => void) | null = null;
  const calls: RunVoiceDeps['calls'] = {
    start: jest.fn(async (i) => {
      rows.push({ id: `call-${rows.length + 1}`, to: i.to, stepSeq: i.stepSeq, status: 'dialing', outcome: null, turns: [], cost: 0, reported: {} });
      writes.push('start');
      return { id: rows[rows.length - 1]!.id, toMasked: 'x', toHash: 'h' };
    }),
    setStatus: jest.fn(async (id, status) => {
      rows.find((r) => r.id === id)!.status = status;
      writes.push(`status:${status}`);
    }),
    appendTurn: jest.fn(async (id, t) => {
      rows.find((r) => r.id === id)!.turns.push({ speaker: t.speaker, text: t.text });
      writes.push(`turn:${t.speaker}`);
      onTurn?.();
      return { seq: 1, speaker: t.speaker, text: t.text, masked: 0, at: at() };
    }),
    addCost: jest.fn(async (id, c) => {
      rows.find((r) => r.id === id)!.cost += c.usd;
      writes.push(`cost:${c.usd}`);
    }),
    end: jest.fn(async (id, e) => {
      const r = rows.find((x) => x.id === id)!;
      r.outcome = e.outcome;
      r.reported = { ...(e.reported ?? {}) };
      writes.push(`end:${e.outcome}`);
      return { reported: r.reported, talkSeconds: 12, holdSeconds: 3 } as never;
    }),
  };
  return { calls, rows, writes, onTurnOnce: (fn: () => void) => void (onTurn = () => ((onTurn = null), fn())) };
}

function setup(opts: { phoneOn?: boolean; keys?: boolean; maxCostUsd?: number | null } = {}) {
  const engine = new FakeCallEngine();
  const telephony = new FakeTelephony();
  const model = new FakeVoiceModel();
  const keys: SecretBytes[] = [];
  const store = fakeCalls();
  const combination = { telephony: telephony.id, voiceModel: model.id, engine: engine.id };
  const forUser = { phoneOn: opts.phoneOn ?? true, combination, instructions: 'Say you are an AI assistant.', instructionsByLanguage: { en: defaultPhoneInstructions('en'), es: defaultPhoneInstructions('es') }, transferNumber: null, language: 'en' as const, limits: { maxMinutes: 30, maxHoldMinutes: 20 }, onOutOfBrief: 'transfer' as const, recordCalls: false };
  const v: RunVoiceDeps = {
    settings: { system: async () => ({ enabled: true, combination }) as never, combinationValid: () => true, userSettings: async () => ({ enabled: opts.phoneOn ?? true, instructions: null }) as never, forUser: async () => forUser, costPerMinuteOf: async () => null },
    registry: { getTelephony: (id) => (id === telephony.id ? telephony : null), getVoiceModel: (id) => (id === model.id ? model : null), getEngine: (id) => (id === engine.id ? engine : null) },
    credentials: {
      resolve: async () => {
        if (opts.keys === false) return null;
        const k = SecretBytes.from('fake-key-value');
        keys.push(k);
        return k;
      },
    },
    calls: store.calls,
  };
  const budget = computeEffectiveBudget({ maxActions: null, maxModelCalls: null, maxMinutes: null, maxInputTokens: null, maxOutputTokens: null, maxCostUsd: opts.maxCostUsd ?? null } as never, {}, 'hard');
  const tracker = new BudgetTracker(budget);
  const port = voicePort(v, { userId: 'u', orgId: null, runId: 'r', live: { stepSeq: () => 7, tracker }, log });
  return { engine, telephony, model, keys, store, port, v, tracker };
}

const brief = (extra: Partial<CallBrief> = {}): CallBrief => ({
  to: NUMBER,
  language: 'en',
  goal: 'Ask whether the prescription is ready.',
  facts: ['Name: Pat Doe'],
  instructions: 'Say you are an AI assistant.',
  limits: { maxMinutes: 30, maxHoldMinutes: 20 },
  onOutOfBrief: 'transfer',
  voicemail: 'hang_up',
  record: false,
  secretLabels: [],
  ...extra,
});
const ended = (outcome: 'completed' | 'busy'): CallEvent => ({ type: 'ended', outcome, at: at() });

describe('the VoicePort over the fake providers', () => {
  it('places one call: the row at the intent step, every event written as it arrives, the result, the keys wiped', async () => {
    const s = setup();
    s.engine.script([{ type: 'status', status: 'dialing', at: at() }, { type: 'status', status: 'answered', at: at() }, { type: 'turn', speaker: 'other', text: 'Pharmacy, how can I help?', at: at() }, { type: 'turn', speaker: 'agent', text: 'Is the order for Pat Doe ready?', at: at() }, { type: 'cost', usd: 0.02, seconds: 30 }, { type: 'cost', usd: 0.05, seconds: 60 }, ended('completed')]);
    const result = await s.port.placeCall(brief(), new AbortController().signal);
    expect(s.engine.calls).toHaveLength(1);
    expect(s.engine.calls[0]!.brief).toMatchObject({ callId: 'call-1', to: NUMBER, facts: { 'Fact 1': 'Name: Pat Doe' }, instructions: 'Say you are an AI assistant.' });
    expect(s.store.rows[0]).toMatchObject({ stepSeq: 7, outcome: 'completed' });
    expect(s.store.writes).toEqual(['start', 'status:dialing', 'status:answered', 'turn:other', 'turn:agent', 'cost:0.02', 'cost:0.03', 'end:completed']);
    expect(result).toMatchObject({ callId: 'call-1', outcome: 'completed', durationS: 15 });
    expect(result.transcriptExcerpt).toBe('Them: Pharmacy, how can I help?\nAgent: Is the order for Pat Doe ready?');
    expect(s.tracker.used().cost).toBeCloseTo(0.05);
    expect(s.keys.length).toBe(3);
    expect(s.keys.every((k) => k.wiped)).toBe(true);
  });

  it("a SIP login set beside the telephony key (#1608) reaches the engine, read from the provider's second credential, and is wiped", async () => {
    const s = setup();
    const t = s.telephony as unknown as { sipPassword?: unknown; dialConfig: (a: never) => Promise<Record<string, unknown>> };
    t.sipPassword = { label: 'SIP password', help: '' };
    const dial = t.dialConfig.bind(s.telephony);
    t.dialConfig = async (a) => ({ ...(await dial(a)), sipUsername: 'hexactra-livekit' });
    const asked: string[] = [];
    const resolve = s.v.credentials.resolve.bind(s.v.credentials);
    s.v.credentials.resolve = async (kind, id, who) => (asked.push(`${kind}_${id}`), resolve(kind, id, who));
    let seen: CallEngineDeps['telephony'] | null = null;
    const place = s.engine.placeCall.bind(s.engine);
    s.engine.placeCall = async (b, deps) => ((seen = deps.telephony), place(b, deps));
    s.engine.script([ended('completed')]);
    await s.port.placeCall(brief(), new AbortController().signal);
    expect(asked).toContain(`telephony_${s.telephony.id}_sip`);
    expect(seen!.sipLogin).toMatchObject({ kind: 'sip_login', username: 'hexactra-livekit' });
    expect(s.keys.length).toBe(4);
    expect(s.keys.every((k) => k.wiped)).toBe(true);
  });

  it("the owner's Stop: the engine is told to hang up before any later event is handled; the outcome is stopped", async () => {
    const s = setup();
    const turns = Array.from({ length: 5 }, (_, i): CallEvent => ({ type: 'turn', speaker: 'other', text: `turn ${i}`, at: at() }));
    s.engine.script([{ type: 'status', status: 'answered', at: at() }, ...turns], 'open');
    const stop = new AbortController();
    s.store.onTurnOnce(() => stop.abort());
    const result = await s.port.placeCall(brief(), stop.signal);
    expect(s.engine.calls[0]!.hungUp).toBe('stopped');
    expect(s.store.writes.filter((w) => w.startsWith('turn:'))).toHaveLength(1);
    expect(result.outcome).toBe('stopped');
    expect(s.store.rows[0]!.outcome).toBe('stopped');
  });

  it('the cost budget reached mid-call: the engine is told limit_reached', async () => {
    const s = setup({ maxCostUsd: 0.04 });
    s.engine.script([{ type: 'status', status: 'answered', at: at() }, { type: 'cost', usd: 0.05, seconds: 60 }], 'open');
    const result = await s.port.placeCall(brief(), new AbortController().signal);
    expect(s.engine.calls[0]!.hungUp).toBe('limit_reached');
    expect(result.outcome).toBe('completed');
  });

  it('a code before dialling is a VoiceToolError, the row says no call was placed; nothing is redialled', async () => {
    const s = setup();
    s.engine.failNext('PROVIDER_UNREACHABLE');
    const e = await s.port.placeCall(brief(), new AbortController().signal).catch((x: unknown) => x);
    expect(isVoiceToolError(e) && e.code).toBe('UNAVAILABLE');
    expect(s.store.rows[0]!.outcome).toBe('failed');
    expect(s.engine.calls).toHaveLength(0);
  });

  it('an engine that cannot tell whether it dialled: an unknown outcome, never a retry', async () => {
    const s = setup();
    s.engine.failNext('OUTCOME_UNKNOWN');
    const result = await s.port.placeCall(brief(), new AbortController().signal);
    expect(result.outcome).toBe('unknown');
    expect(s.store.rows[0]!.outcome).toBe('unknown');
  });

  it('the Phone switched off since the run started, or a missing key: NOT_CONFIGURED and no row', async () => {
    for (const s of [setup({ phoneOn: false }), setup({ keys: false })]) {
      const e = await s.port.placeCall(brief(), new AbortController().signal).catch((x: unknown) => x);
      expect(isVoiceToolError(e) && e.code).toBe('NOT_CONFIGURED');
      expect(s.store.rows).toHaveLength(0);
    }
  });

  it('one call at a time', async () => {
    const s = setup();
    s.engine.script([{ type: 'status', status: 'answered', at: at() }], 'open');
    const stop = new AbortController();
    const first = s.port.placeCall(brief(), stop.signal);
    const second = await s.port.placeCall(brief(), new AbortController().signal).catch((x: unknown) => x);
    expect(isVoiceToolError(second) && second.code).toBe('UNAVAILABLE');
    while (s.engine.calls.length === 0) await new Promise((r) => setImmediate(r));
    stop.abort();
    await first;
    expect(s.engine.calls).toHaveLength(1);
  });

  it('the engine gets the brief\'s instructions', async () => {
    const s = setup();
    s.engine.script([ended('busy')]);
    await s.port.placeCall(brief({ instructions: 'Text of the call language.' }), new AbortController().signal);
    expect(s.engine.calls[0]!.brief.instructions).toBe('Text of the call language.');
  });
});

describe('binding', () => {
  it('off in the snapshot, or no voice module: nothing is bound', async () => {
    const s = setup();
    const run = { goal: 'Call 555-555-0199', trigger: 'manual', taskId: null, conversationId: null, inputs: null, task: null };
    expect(await bindVoice({ voice: s.v, prisma: {} as never, log }, { userId: 'u', orgId: null, runId: 'r', voice: null, run, live: { stepSeq: () => 1, tracker: null } })).toBeNull();
    expect(await bindVoice({ prisma: {} as never, log }, { userId: 'u', orgId: null, runId: 'r', voice: { on: true }, run, live: { stepSeq: () => 1, tracker: null } })).toBeNull();
    const bound = await bindVoice({ voice: s.v, prisma: {} as never, log }, { userId: 'u', orgId: null, runId: 'r', voice: { on: true }, run: { ...run, recordCalls: true, task: null }, live: { stepSeq: () => 1, tracker: null } });
    expect(bound).toMatchObject({ enabled: true, allowedNumbers: [], defaults: { language: 'en', record: true, voicemail: 'hang_up' }, secretLabels: [] });
    // E64.47 (#1648): a brief is checked for real secrets, not with the trace mask.
    expect([bound!.secretIn!('Account phone 555-010-0142, estimate #855480683'), bound!.secretIn!('PIN: 4821')]).toEqual([null, 'key']);
    expect([...bound!.givenNumbers]).toEqual([NUMBER]);
  });

  it('instructions per language: the owner\'s (shipped text of each language), or the task\'s text for both (E64.14)', async () => {
    const s = setup();
    const run = { goal: 'Call 555-555-0199', trigger: 'manual', taskId: null, conversationId: null, inputs: null, task: null };
    const at = { userId: 'u', orgId: null, runId: 'r', voice: { on: true as const }, live: { stepSeq: () => 1, tracker: null } };
    const owner = await bindVoice({ voice: s.v, prisma: {} as never, log }, { ...at, run });
    expect(owner!.instructionsByLanguage).toEqual({ en: defaultPhoneInstructions('en'), es: defaultPhoneInstructions('es') });
    const task = { goal: 'Call {{Number}}', allowedNumbers: [], phoneInstructions: 'Ask for the billing desk.' };
    const own = await bindVoice({ voice: s.v, prisma: {} as never, log }, { ...at, run: { ...run, taskId: 't', task } as never });
    expect(own!.instructionsByLanguage).toEqual({ en: 'Ask for the billing desk.', es: 'Ask for the billing desk.' });
    expect(own!.instructions).toBe('Ask for the billing desk.');
  });

  it("a benchmark trial is never offered the phone; an app's run only with its allowCalls on (E64.21)", async () => {
    const s = setup();
    expect(await runVoice({ voice: s.v, log }, { userId: 'u', trigger: 'benchmark', context: { benchmark: { trialId: 't' } } }, null)).toBeNull();
    expect(await runVoice({ voice: s.v, log }, { userId: 'u', trigger: 'manual', context: null }, null)).toEqual({ on: true });
    // A run started before the limit existed has none: off.
    expect(await runVoice({ voice: s.v, log }, { userId: 'u', trigger: 'mcp', context: null }, { clientId: 'app' } as never)).toBeNull();
    expect(await runVoice({ voice: s.v, log }, { userId: 'u', trigger: 'mcp', context: null }, { clientId: 'app', allowCalls: false } as never)).toBeNull();
    expect(await runVoice({ voice: s.v, log }, { userId: 'u', trigger: 'mcp', context: null }, { clientId: 'app', allowCalls: true } as never)).toEqual({ on: true });
    // The owner's half of the rule: the MCP capabilities service applies the app's limit itself.
    const check = phoneCallsCheck({ voice: s.v, log });
    expect(await check('u', null, null)).toBe(true);
    expect(await check('u', null, 'app')).toBe(true);
  });

  it("an app's run without the phone only because of its allowCalls gets one log line saying why; otherwise none", async () => {
    const s = setup();
    const mcp = { userId: 'u', trigger: 'mcp', context: null };
    expect(await appCallsOffNote({ voice: s.v, log }, mcp, { clientId: 'app', allowCalls: false } as never)).toBe(APP_CALLS_OFF_NOTE);
    expect(APP_CALLS_OFF_NOTE).toMatch(/Phone calls are off for the AI app/);
    expect(APP_CALLS_OFF_NOTE).not.toMatch(/\d{3}/);
    expect(await appCallsOffNote({ voice: s.v, log }, mcp, { clientId: 'app', allowCalls: true } as never)).toBeNull();
    expect(await appCallsOffNote({ voice: s.v, log }, { ...mcp, trigger: 'manual' }, null)).toBeNull();
    expect(await appCallsOffNote({ voice: undefined, log }, mcp, { clientId: 'app', allowCalls: false } as never)).toBeNull();
    expect(await appCallsOffNote({ voice: s.v, log }, { userId: 'u', trigger: 'benchmark', context: { benchmark: { trialId: 't' } } }, { clientId: 'app', allowCalls: false } as never)).toBeNull();
  });
});
