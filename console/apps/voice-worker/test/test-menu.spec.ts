// The test phone menu (E64.23, #1526): its script in both languages, the worker carrying a whole call through it on the media seam (the
// choice, a saved value by keypad, the hold, the person's answer reported), and the live Telnyx driver against a fake Telnyx (signed
// webhooks, the Call Control actions it sends, the record it serves without the account digits). INVENTED data.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { AddressInfo } from 'node:net';

import type { EnvelopeItem } from '../src/contract';
import { signature, SIGNATURE_HEADER, TIME_HEADER } from '../src/signing';
import { createVoiceWorker, FakeConsole, MemoryLogger } from '../src/testing';
import { answerLine, MenuMedia, TestMenu } from '../test-menu';
import { TelnyxMenu, servedRecord, type ServedRecord } from '../test-menu/telnyx-menu';
import { KEY, request, tick, until } from './support';

const ACCOUNT = '55501234';

describe('the menu script', () => {
  it('answers, takes the choice, the account, holds, and the person answers; it records what it received', () => {
    let t = 1_000;
    const m = new TestMenu({ holdMs: 5_000, answerValue: '42.17' }, () => t++);
    const first = m.answer();
    expect(first).toEqual([expect.objectContaining({ kind: 'say', stage: 'choice', gather: { min: 1, max: 1, terminator: null } })]);
    expect(m.digits('1')[0]).toMatchObject({ kind: 'say', stage: 'choice' });
    expect(m.digits('2')[0]).toMatchObject({ kind: 'say', stage: 'account', gather: { min: 1, max: 32, terminator: '#' } });
    expect(m.digits(`${ACCOUNT}#`)).toEqual([expect.objectContaining({ kind: 'say', stage: 'hold' }), { kind: 'hold', ms: 5_000 }]);
    expect(m.holdEnded()[0]).toMatchObject({ stage: 'person' });
    expect(m.heard()[0]).toMatchObject({ stage: 'answered', text: answerLine('en', '42.17') });
    m.hungUp('caller');
    m.hungUp('menu');
    const r = m.record();
    expect(r).toMatchObject({ choice: '2', account: ACCOUNT, hangupBy: 'caller' });
    expect(r.digits.map((d) => [d.stage, d.digits])).toEqual([
      ['choice', '1'],
      ['choice', '2'],
      ['account', `${ACCOUNT}#`],
    ]);
    expect(r.stages.map((s) => s.stage)).toEqual(['choice', 'account', 'hold', 'person', 'answered', 'ended']);
  });

  it('speaks Spanish when told, and the worker hears its prompts as a menu and a hold', () => {
    const m = new TestMenu({ language: 'es' });
    expect(m.answer()[0]).toMatchObject({ text: expect.stringContaining('oprima 2') });
    m.digits('2');
    expect(m.digits('123')[0]).toMatchObject({ text: expect.stringContaining('Por favor espere') });
  });

  it('hangs up after three wrong choices', () => {
    const m = new TestMenu();
    m.answer();
    m.digits('1');
    m.digits('3');
    expect(m.digits('4').map((a) => a.kind)).toEqual(['say', 'hangup']);
    expect(m.record()).toMatchObject({ hangupBy: 'menu', choice: null });
  });
});

describe('the worker carries a call through the menu (media seam)', () => {
  it('choice, a saved value by keypad, hold, the answer reported: the menu got the digits, nothing the worker sent holds them', async () => {
    const media = new MenuMedia({ menu: () => ({ holdMs: 60, answerValue: '42.17' }), caller: { choice: '2', secretLabel: 'Account PIN', question: 'What is the balance?', then: 'report', reportKey: 'balance' } });
    const fake = new FakeConsole();
    const logger = new MemoryLogger();
    const worker = createVoiceWorker({ media, key: Buffer.from(KEY), logger, transport: fake.transport });
    await new Promise<void>((resolve) => worker.server.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(worker.server.address() as AddressInfo).port}`;
    const post = async (path: string, body: unknown) => {
      const text = JSON.stringify(body);
      const time = String(Date.now());
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', [TIME_HEADER]: time, [SIGNATURE_HEADER]: signature(KEY, time, 'POST', path, text) }, body: text });
      return res.status;
    };
    // The console's half of `send_dtmf_secret`: the value for the label, in one answer.
    fake.onItem((i: EnvelopeItem) => {
      if (i.kind === 'secret_request') void post('/calls/call-1/secret', { requestId: i.requestId, digits: ACCOUNT });
    });
    try {
      expect(await post('/calls', request())).toBe(202);
      const ended = await fake.waitForEnd();
      expect(ended.outcome).toBe('completed');
      const rec = media.record;
      expect(rec).toMatchObject({ choice: '2', account: ACCOUNT, hangupBy: 'caller' });
      expect(rec.stages.map((s) => s.stage)).toEqual(['choice', 'account', 'hold', 'person', 'answered', 'ended']);
      expect(fake.statuses()).toEqual(expect.arrayContaining(['answered', 'menu', 'on_hold', 'talking', 'ended']));
      expect(fake.items()).toContainEqual({ kind: 'report', key: 'balance', value: '42.17' });
      await tick(20);
      expect([...fake.raw, ...logger.lines, ...media.inner.modelMessages].join('\n')).not.toContain(ACCOUNT);
      expect(media.dials).toBe(1);
    } finally {
      await worker.close();
    }
  });

  it('the transfer: the test owner answers, the agent leaves, the call ends transferred', async () => {
    const media = new MenuMedia({ menu: () => ({ holdMs: 10 }), caller: { choice: '2', secretLabel: null, question: 'Can you change the plan?', then: 'transfer' }, ownerTalkMs: 30 });
    const fake = new FakeConsole();
    const worker = createVoiceWorker({ media, key: Buffer.from(KEY), logger: new MemoryLogger(), transport: fake.transport });
    await new Promise<void>((resolve) => worker.server.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(worker.server.address() as AddressInfo).port}`;
    const post = async (path: string, body: unknown) => {
      const text = JSON.stringify(body);
      const time = String(Date.now());
      return (await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', [TIME_HEADER]: time, [SIGNATURE_HEADER]: signature(KEY, time, 'POST', path, text) }, body: text })).status;
    };
    // The console's answer to `transfer_to_owner`: Join with the brief's transfer number.
    fake.onItem((i) => {
      if (i.kind === 'transfer_request') void post('/calls/call-1/join', { number: '+15555550199' });
    });
    try {
      // No account prompt answer in this script: a menu without the account step would hang, so the brief's label is unused and the
      // caller presses the keys itself.
      expect(await post('/calls', request({ brief: { secretLabels: [] } }))).toBe(202);
      await until(() => media.calls.length === 1);
      // The caller has no saved value here: the account is pressed as ordinary keys by the test, as a person would.
      await until(() => media.calls[0]!.menu.stage === 'account');
      await media.calls[0]!.fake.callTool('send_dtmf', { digits: '1234' });
      const ended = await fake.waitForEnd();
      expect(ended.outcome).toBe('transferred');
      expect(media.record).toMatchObject({ ownerNumber: '+15555550199', hangupBy: 'menu' });
      expect(media.record.ownerAnsweredAt).not.toBeNull();
      expect(fake.items().some((i) => i.kind === 'owner_joined')).toBe(true);
    } finally {
      await worker.close();
    }
  });
});

describe('the live driver (Telnyx Call Control), against a fake Telnyx', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPublic = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
  const TOKEN = 'menu-control-token-invented-0123456789';
  const MENU = '+15555550142';
  const OWNER = '+15555550199';

  async function start() {
    const actions: { name: string; payload: Record<string, unknown> }[] = [];
    const lines: string[] = [];
    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
      const m = /\/calls\/([^/]+)\/actions\/([a-z_]+)$/.exec(String(url));
      actions.push({ name: m![2]!, payload: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const menu = new TelnyxMenu({ apiKey: 'telnyx-key-invented', publicKey: rawPublic, menuNumber: MENU, ownerNumber: OWNER, controlToken: TOKEN, holdAudioUrl: 'https://media.example.test/hold.mp3', personPauseMs: 5, ownerTalkMs: 5, fetch: fakeFetch, log: (l) => lines.push(l) });
    await new Promise<void>((resolve) => menu.server.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(menu.server.address() as AddressInfo).port}`;
    const webhook = async (event_type: string, payload: Record<string, unknown>, opts: { badSig?: boolean; ts?: number } = {}) => {
      const body = JSON.stringify({ data: { event_type, payload } });
      const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
      const sig = sign(null, Buffer.from(`${ts}|${opts.badSig ? body + ' ' : body}`), privateKey).toString('base64');
      return (await fetch(`${base}/telnyx/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'telnyx-signature-ed25519': sig, 'telnyx-timestamp': ts }, body })).status;
    };
    const control = async (method: string, path: string, body?: unknown, token = TOKEN) => {
      const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    return { menu, actions, lines, webhook, control, close: () => new Promise<void>((r) => menu.server.close(() => r())) };
  }

  it('refuses an unsigned, a tampered or a stale webhook, and a control call without the token', async () => {
    const t = await start();
    try {
      expect(await t.webhook('call.initiated', { call_control_id: 'cc-1', direction: 'incoming', to: MENU }, { badSig: true })).toBe(401);
      expect(await t.webhook('call.initiated', { call_control_id: 'cc-1', direction: 'incoming', to: MENU }, { ts: Math.floor(Date.now() / 1000) - 3_600 })).toBe(401);
      expect((await t.control('POST', '/sessions', {}, 'wrong-token-of-the-same-length-000000')).status).toBe(401);
      expect(t.actions).toEqual([]);
    } finally {
      await t.close();
    }
  });

  it('a call nobody armed is rejected; an armed one plays the whole menu and serves a record without the account digits', async () => {
    const t = await start();
    try {
      expect(await t.webhook('call.initiated', { call_control_id: 'cc-0', direction: 'incoming', to: MENU, from: '+15555550100' })).toBe(200);
      await until(() => t.actions.length === 1);
      expect(t.actions[0]!.name).toBe('reject');

      const s = await t.control('POST', '/sessions', { language: 'es', holdSeconds: 0, answerValue: '42.17' });
      expect(s.status).toBe(201);
      const id = String(s.body.sessionId);
      const cc = { call_control_id: 'cc-1' };
      await t.webhook('call.initiated', { ...cc, direction: 'incoming', to: MENU, from: '+15555550100' });
      await t.webhook('call.answered', cc);
      await until(() => t.actions.some((a) => a.name === 'gather_using_speak'));
      expect(t.actions.find((a) => a.name === 'gather_using_speak')!.payload).toMatchObject({ language: 'es-MX', maximum_digits: 1 });
      await t.webhook('call.gather.ended', { ...cc, digits: '2' });
      await t.webhook('call.gather.ended', { ...cc, digits: ACCOUNT });
      await until(() => t.actions.some((a) => a.name === 'playback_stop'));
      await t.webhook('call.speak.ended', cc);
      await until(() => t.actions.filter((a) => a.name === 'speak').length >= 3);
      // The owner leg of a transfer.
      await t.webhook('call.initiated', { call_control_id: 'cc-2', direction: 'incoming', to: OWNER });
      // The person and the owner talk, then the menu hangs up both legs.
      await until(() => t.actions.filter((a) => a.name === 'hangup').length === 2);
      await t.webhook('call.hangup', cc);
      const got = await t.control('GET', `/sessions/${id}`);
      const rec = got.body.record as ServedRecord;
      expect(rec).toMatchObject({ choice: '2', accountLength: ACCOUNT.length, accountSha256: createHash('sha256').update(ACCOUNT).digest('hex'), ownerNumber: OWNER, hangupBy: 'menu', callerNumber: '•••0100' });
      expect(rec.stages.map((x) => x.stage)).toEqual(['choice', 'account', 'hold', 'person', 'answered', 'ended']);
      expect(t.actions.map((a) => a.name)).toEqual(['reject', 'answer', 'gather_using_speak', 'gather_using_speak', 'speak', 'playback_start', 'playback_stop', 'speak', 'speak', 'answer', 'speak', 'hangup', 'hangup']);
      expect(JSON.stringify(got.body) + t.lines.join('\n')).not.toContain(ACCOUNT);
    } finally {
      await t.close();
    }
  });

  it('servedRecord keeps the choice keys and drops the account digits', () => {
    const m = new TestMenu();
    m.answer();
    m.digits('2');
    m.digits(ACCOUNT);
    expect(JSON.stringify(servedRecord(m.record(), null))).not.toContain(ACCOUNT);
  });
});
