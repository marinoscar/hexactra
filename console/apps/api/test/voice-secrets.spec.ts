// Saved values on calls (E64.11, #1514) without a database: the keypad check, the second masking pass (and that it reads a line exactly as
// the voice worker's own reader does), the labels a call lists, and the `releaseSecret` hook of the run's VoicePort over the fake call
// engine and the fake source: the value goes to the engine only, bound to the number called, recorded as an intent first, and every later
// turn and reported fact that reads it back is masked before it is written.
import { join } from 'node:path';
import { BudgetTracker, computeEffectiveBudget } from '@marinoscar/hexactra-agent';
import type { CallBrief } from '@marinoscar/hexactra-voice-agent';

import type { RunVoiceDeps } from '../src/runner/host/deps';
import { bindVoice, voicePort } from '../src/runner/host/voice-port';
import { callSecretItems } from '../src/runner/host/voice-secrets';
import { SecretBytes } from '../src/secrets/secrets-provider.port';
import { callSecretLabels, isKeypadValue, ReleasedDigits, type CallSecretItem } from '../src/voice/call-secrets';
import { DIGITS_MASK, maskKeypadRuns } from '../src/voice/keypad-digits';
import { FakeCallEngine } from '../src/voice/testing/fake-call-engine';
import { FakeCallSecrets } from '../src/voice/testing/fake-call-secrets';
import { FakeTelephony } from '../src/voice/testing/fake-telephony';
import { FakeVoiceModel } from '../src/voice/testing/fake-voice-model';
import type { CallEvent } from '../src/voice/voice.events';

const NUMBER = '+15555550199';
const PIN = '4412';
const ACCOUNT = '90817243#';
const at = () => new Date().toISOString();

// The worker's reader, loaded from its source (the path is computed so the API's type check does not take the worker's files in).
const workerDigits = require(join(__dirname, '..', '..', 'voice-worker', 'src', 'digits')) as { maskKeypadRuns: typeof maskKeypadRuns; DIGITS_MASK: string };

describe('the keypad check', () => {
  it.each([
    ['4412', true],
    ['90817243#', true],
    ['*72', true],
    ['', false],
    ['12 34', false],
    ['12a4', false],
    ['hunter2', false],
    ['1'.repeat(33), false],
    ['١٢٣', false],
  ])('%s → %s', (v, ok) => {
    expect(isKeypadValue(Buffer.from(v, 'utf8'))).toBe(ok);
  });
});

describe('the second masking pass', () => {
  const lines: [string, string][] = [
    ['I have 4412 on file.', `I have ${DIGITS_MASK} on file.`],
    ['That is 4 4 1 2, right?', `That is ${DIGITS_MASK}, right?`],
    ['Let me repeat: 44-12. Is that right?', `Let me repeat: ${DIGITS_MASK}. Is that right?`],
    ['four four one two, got it', `${DIGITS_MASK}, got it`],
    ['Cuatro cuatro uno dos, perfecto.', `${DIGITS_MASK}, perfecto.`],
    ['Account 9 0 8 1 7 2 4 3 pound, thanks', `Account ${DIGITS_MASK}, thanks`],
    ['Room 12, extension 44, call 4413.', 'Room 12, extension 44, call 4413.'],
    ['PIN4412x', `PIN${DIGITS_MASK}x`],
  ];
  it.each(lines)('%s', (line, expected) => {
    const d = new ReleasedDigits();
    d.add(Buffer.from(PIN));
    d.add(Buffer.from(ACCOUNT));
    expect(d.mask(line)).toBe(expected);
  });

  it('reads a line exactly as the voice worker does', () => {
    const values = [PIN, ACCOUNT];
    const lengths = values.map((v) => v.length);
    const matches = (c: string) => values.includes(c);
    expect(workerDigits.DIGITS_MASK).toBe(DIGITS_MASK);
    for (const [line] of lines) expect(maskKeypadRuns(line, lengths, matches)).toBe(workerDigits.maskKeypadRuns(line, lengths, matches));
  });

  it('keeps no value, and masks nothing once wiped or before anything was released', () => {
    const d = new ReleasedDigits();
    expect(d.mask('4412')).toBe('4412');
    d.add(Buffer.from(PIN));
    expect(JSON.stringify(d)).not.toContain(PIN);
    d.wipe();
    expect(d.size).toBe(0);
    expect(d.mask('4412')).toBe('4412');
  });
});

describe('the labels a call lists', () => {
  const item = (label: string): CallSecretItem => ({ label, provider: 'fake', itemId: `i-${label.length}`, field: 'password' });
  it('unique, one line, at most 100 characters and 20 labels', () => {
    const labels = [...callSecretLabels([item('Account PIN'), item('Account  PIN'), item('x'.repeat(101)), item('Line\nbreak'), ...Array.from({ length: 30 }, (_, i) => item(`Label ${i}`))]).keys()];
    expect(labels[0]).toBe('Account PIN');
    expect(labels).toContain('Line break');
    expect(labels).toHaveLength(20);
    expect(labels.every((l) => l.length <= 100)).toBe(true);
  });

  it('only the kinds the run allows; none without the source; a failing provider lists none and never throws', async () => {
    const source = new FakeCallSecrets([
      { label: 'Account PIN', value: PIN, numbers: [NUMBER] },
      { label: 'Member ID', value: '777', numbers: [NUMBER], kind: 'identity' },
    ]);
    const v = { secrets: source } as unknown as RunVoiceDeps;
    const log = { warn: jest.fn() } as never;
    expect([...(await callSecretItems(v, { log }, { userId: 'u', runId: 'r', kinds: { logins: true, identity: false } })).keys()]).toEqual(['Account PIN']);
    expect([...(await callSecretItems(v, { log }, { userId: 'u', runId: 'r', kinds: { logins: true, identity: true } })).keys()]).toEqual(['Account PIN', 'Member ID']);
    expect((await callSecretItems(v, { log }, { userId: 'u', runId: 'r', kinds: { logins: false, identity: false } })).size).toBe(0);
    expect((await callSecretItems({} as RunVoiceDeps, { log }, { userId: 'u', runId: 'r', kinds: { logins: true, identity: true } })).size).toBe(0);
    source.fail = 'unavailable';
    expect((await callSecretItems(v, { log }, { userId: 'u', runId: 'r', kinds: { logins: true, identity: true } })).size).toBe(0);
  });
});

/** The activity log as rows in memory. */
function fakeActivity() {
  const rows: Record<string, unknown>[] = [];
  return {
    rows,
    db: {
      secretsActivity: {
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => void rows.push({ ...data })),
        updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          for (const r of rows) if (r.opId === where.opId) Object.assign(r, data);
        }),
      },
    },
  };
}

function setup(source: FakeCallSecrets, opts: { failIntent?: boolean } = {}) {
  const engine = new FakeCallEngine();
  const telephony = new FakeTelephony();
  const model = new FakeVoiceModel();
  const combination = { telephony: telephony.id, voiceModel: model.id, engine: engine.id };
  const turns: string[] = [];
  let reported: Record<string, string> = {};
  const logs: string[] = [];
  const log = { warn: (m: string) => logs.push(m), log: (m: string) => logs.push(m), error: (m: string) => logs.push(m) } as never;
  const forUser = { phoneOn: true, combination, instructions: 'x', instructionsByLanguage: { en: 'x', es: 'x' }, transferNumber: null, language: 'en' as const, limits: { maxMinutes: 30, maxHoldMinutes: 20 }, onOutOfBrief: 'transfer' as const, recordCalls: false };
  const v: RunVoiceDeps = {
    settings: { system: async () => ({ enabled: true, combination }) as never, combinationValid: () => true, userSettings: async () => ({ enabled: true }) as never, forUser: async () => forUser, costPerMinuteOf: async () => null },
    registry: { getTelephony: () => telephony, getVoiceModel: () => model, getEngine: () => engine },
    credentials: { resolve: async () => SecretBytes.from('fake-key-value') },
    calls: {
      start: async () => ({ id: 'call-1' }) as never,
      setStatus: async () => undefined as never,
      appendTurn: async (_id, t) => {
        turns.push(t.text);
        return { seq: 1, speaker: t.speaker, text: t.text, masked: 0, at: at() } as never;
      },
      addCost: async () => undefined as never,
      end: async (_id, e) => {
        reported = { ...(e.reported ?? {}) };
        return { reported, talkSeconds: 1, holdSeconds: 0 } as never;
      },
    },
    secrets: source,
  };
  const activity = fakeActivity();
  if (opts.failIntent) activity.db.secretsActivity.create.mockRejectedValue(new Error('db down'));
  const tracker = new BudgetTracker(computeEffectiveBudget({ maxActions: null, maxModelCalls: null, maxMinutes: null, maxInputTokens: null, maxOutputTokens: null, maxCostUsd: null } as never, {}, 'hard'));
  return { engine, v, turns, logs, activity, log, tracker, reported: () => reported };
}

const brief = (extra: Partial<CallBrief> = {}): CallBrief => ({
  to: NUMBER,
  language: 'en',
  goal: 'Check the order.',
  facts: [],
  instructions: 'x',
  limits: { maxMinutes: 30, maxHoldMinutes: 20 },
  onOutOfBrief: 'transfer',
  voicemail: 'hang_up',
  record: false,
  secretLabels: ['Account PIN'],
  ...extra,
});

async function call(s: ReturnType<typeof setup>, items: Map<string, CallSecretItem>, steps: Parameters<FakeCallEngine['script']>[0], b = brief()) {
  s.engine.script([{ type: 'status', status: 'answered', at: at() }, ...steps, { type: 'ended', outcome: 'completed', at: at() } as CallEvent], 'drop');
  const port = voicePort(s.v, { userId: 'u', orgId: null, runId: 'r', live: { stepSeq: () => 3, tracker: s.tracker }, log: s.log, db: s.activity.db as never, secretItems: items });
  return port.placeCall(b, new AbortController().signal);
}

describe("the releaseSecret hook of a run's call", () => {
  const source = () => new FakeCallSecrets([{ label: 'Account PIN', value: PIN, numbers: [NUMBER] }, { label: 'Password', value: 'hunter2', numbers: [NUMBER] }]);
  const itemsOf = async (src: FakeCallSecrets) => callSecretLabels(await src.items({ userId: 'u', logins: true, identity: true }));

  it('releases the value to the engine only, bound to the number called; the read-back and a reported fact are masked; the activity shows the release', async () => {
    const src = source();
    const s = setup(src);
    const result = await call(s, await itemsOf(src), [
      { type: 'fake_secret', label: 'Account PIN' },
      { type: 'turn', speaker: 'other', text: `Thank you, I have ${PIN} on file.`, at: at() },
      { type: 'turn', speaker: 'other', text: 'So that was four four one two.', at: at() },
      { type: 'fake_report', key: 'pin_used', value: `4-4-1-2` },
    ]);
    expect(s.engine.calls[0]!.secrets).toEqual([{ label: 'Account PIN', outcome: 'entered', digits: 4 }]);
    expect(src.asked).toEqual([{ label: 'Account PIN', number: NUMBER, callId: 'call-1' }]);
    expect(s.turns).toEqual([`Thank you, I have ${DIGITS_MASK} on file.`, `So that was ${DIGITS_MASK}.`]);
    expect(s.reported()).toEqual({ pin_used: DIGITS_MASK });
    expect(s.activity.rows).toEqual([expect.objectContaining({ userId: 'u', runId: 'r', event: 'release', provider: 'fake', itemId: 'fake-account-pin', field: 'password', site: null, purpose: 'phone_call', outcome: 'ok', released: true })]);
    const everything = JSON.stringify(result) + JSON.stringify(s.activity.rows) + s.logs.join('\n') + s.turns.join('\n') + JSON.stringify(s.engine.calls[0]!.brief);
    expect(everything).not.toContain(PIN);
  });

  it('records the intent before the provider is asked: without the record nothing is released', async () => {
    const src = source();
    const s = setup(src, { failIntent: true });
    await call(s, await itemsOf(src), [{ type: 'fake_secret', label: 'Account PIN' }]);
    expect(s.engine.calls[0]!.secrets).toEqual([{ label: 'Account PIN', outcome: 'refused', digits: 0 }]);
    expect(src.asked).toEqual([]);
  });

  it('a value that is not only digits is refused for keypad entry, and the activity says so', async () => {
    const src = source();
    const s = setup(src);
    await call(s, await itemsOf(src), [{ type: 'fake_secret', label: 'Password' }], brief({ secretLabels: ['Password'] }));
    expect(s.engine.calls[0]!.secrets).toEqual([{ label: 'Password', outcome: 'not_keypad', digits: 0 }]);
    expect(s.activity.rows).toEqual([expect.objectContaining({ outcome: 'not_keypad', released: false })]);
  });

  it('another number than the one the owner bound: refused (origin_mismatch); an unreachable provider: refused (unavailable); the call goes on', async () => {
    const src = source();
    const s = setup(src);
    const r = await call(s, await itemsOf(src), [{ type: 'fake_secret', label: 'Account PIN' }], brief({ to: '+15555550100' }));
    expect(r.outcome).toBe('completed');
    expect(s.engine.calls[0]!.secrets[0]!.outcome).toBe('refused');
    expect(s.activity.rows[0]).toMatchObject({ outcome: 'origin_mismatch', released: false });
    src.fail = 'unavailable';
    const s2 = setup(src);
    const r2 = await call(s2, await itemsOf(source()), [{ type: 'fake_secret', label: 'Account PIN' }]);
    expect(r2.outcome).toBe('completed');
    expect(s2.activity.rows[0]).toMatchObject({ outcome: 'unavailable', released: false });
  });

  it('a label the brief does not list, or no saved values bound: nothing is asked', async () => {
    const src = source();
    const s = setup(src);
    await call(s, await itemsOf(src), [{ type: 'fake_secret', label: 'Password' }]);
    expect(s.engine.calls[0]!.secrets[0]!.outcome).toBe('refused');
    const s2 = setup(src);
    await call(s2, new Map(), [{ type: 'fake_secret', label: 'Account PIN' }]);
    expect(s2.engine.calls[0]!.secrets[0]!.outcome).toBe('refused');
    expect(src.asked).toEqual([]);
    expect(s.activity.rows).toEqual([]);
  });

  it('bindVoice lists the labels of the kinds the run allows, never a value', async () => {
    const src = new FakeCallSecrets([{ label: 'Account PIN', value: PIN, numbers: [NUMBER] }, { label: 'Member ID', value: '777', numbers: [NUMBER], kind: 'identity' }]);
    const s = setup(src);
    const d = { voice: s.v, prisma: { chatMessage: { findMany: async () => [] } } as never, log: s.log };
    const run = { goal: 'Call 555-555-0199', trigger: 'manual', taskId: null, conversationId: null, inputs: null, task: null };
    const ext = await bindVoice(d, { userId: 'u', orgId: null, runId: 'r', voice: { on: true }, run, live: { stepSeq: () => 1, tracker: null }, secrets: { logins: true, identity: false } });
    expect(ext!.secretLabels).toEqual(['Account PIN']);
    expect(JSON.stringify(ext)).not.toContain(PIN);
    const none = await bindVoice(d, { userId: 'u', orgId: null, runId: 'r', voice: { on: true }, run, live: { stepSeq: () => 1, tracker: null } });
    expect(none!.secretLabels).toEqual([]);
  });
});
