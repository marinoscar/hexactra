// Listen in (E64.13, #1516), without a database: `CallJoin`'s listen side (what the route reaches through `LiveCalls`), the fake engine's
// listen access, which plays what the worker and LiveKit do (subscribe only, 2 minutes to connect, refused after the end and after the
// owner joined), and the check of the worker's answer (`parseListenAccess`).
import { CallJoin } from '../src/runner/host/voice-join';
import { LiveCalls } from '../src/voice/calls/live-calls';
import { LISTEN_CONNECT_SECONDS, type CallHandle, type ListenAccess } from '../src/voice/engine/call-engine-provider';
import { parseListenAccess } from '../src/voice/engine/providers/livekit.provider';
import { FakeCallEngine } from '../src/voice/testing/fake-call-engine';
import { conformanceAuth, CONFORMANCE_BRIEF } from '../src/voice/testing/voice-conformance';
import type { CallEvent } from '../src/voice/voice.events';

const OWNER_PHONE = '+15555550199';
const log = { warn: jest.fn(), log: jest.fn(), error: jest.fn() } as never;
const ACCESS: ListenAccess = { url: 'wss://media.example.test', token: 'aaaaaaaa.bbbbbbbb.cccccccc', expiresAt: new Date(Date.now() + 120_000).toISOString() };

function handle(listenLink: CallHandle['listenLink'] = async () => ACCESS): CallHandle & { minted: () => number } {
  let minted = 0;
  return {
    minted: () => minted,
    events: (async function* () {})(),
    hangUp: async () => undefined,
    join: async () => undefined,
    listenLink: async () => {
      minted += 1;
      return listenLink();
    },
  };
}

function setup() {
  const calls = { appendTurn: async () => null, setStatus: async () => undefined };
  const live = new LiveCalls();
  const join = new CallJoin({ calls: calls as never, live }, { userId: 'u1', runId: 'r1', log }, 'c1', { transferNumber: OWNER_PHONE, onOutOfBrief: 'transfer' });
  return { join, live };
}

describe('CallJoin: Listen in', () => {
  it('offered only when the engine can; canListen mints nothing; the access comes from the engine, once per request', async () => {
    const s = setup();
    const h = handle();
    s.join.attach(h, true);
    const live = s.live.get('u1', 'r1', 'c1')!;
    expect(live.canListen()).toBe(true);
    expect(h.minted()).toBe(0);
    expect(await live.listenLink()).toEqual(ACCESS);
    expect(h.minted()).toBe(1);
  });

  it('with capabilities.listen false: not offered and nothing is asked of the engine', async () => {
    const s = setup();
    const h = handle();
    s.join.attach(h);
    const live = s.live.get('u1', 'r1', 'c1')!;
    expect(live.canListen()).toBe(false);
    expect(await live.listenLink()).toBeNull();
    expect(h.minted()).toBe(0);
  });

  it('stops at the transfer point of a Join (the call is the owner\'s), and when the call ends', async () => {
    const s = setup();
    const h = handle();
    s.join.attach(h, true);
    const live = s.live.get('u1', 'r1', 'c1')!;
    s.join.hooks.ownerJoined!();
    expect(live.canListen()).toBe(false);
    expect(await live.listenLink()).toBeNull();
    s.join.detach();
    expect(await live.listenLink()).toBeNull();
    expect(h.minted()).toBe(0);
  });

  it('an access minted while the owner took the call is not handed out; an engine error is null, never a throw', async () => {
    const s = setup();
    s.join.attach(
      handle(async () => {
        s.join.hooks.ownerJoined!();
        return ACCESS;
      }),
      true,
    );
    expect(await s.live.get('u1', 'r1', 'c1')!.listenLink()).toBeNull();
    const t = setup();
    t.join.attach(
      handle(async () => {
        throw new Error('engine down');
      }),
      true,
    );
    expect(await t.live.get('u1', 'r1', 'c1')!.listenLink()).toBeNull();
  });
});

describe("the fake engine's listen access plays the worker", () => {
  const deps = (signal = new AbortController().signal) => ({
    telephony: { provider: 'fake_telephony', config: { trunkAddress: 'x', loginRef: 'x', callerNumber: '+15555550100', region: null, sipUsername: null }, auth: conformanceAuth('api_key') },
    voiceModel: { provider: 'fake_voice_model', config: { provider: 'fake_voice_model', kind: 'speech_to_speech' as const, model: 'm', voice: null, language: 'en' as const }, auth: conformanceAuth('api_key') },
    auth: conformanceAuth('api_key'),
    signal,
    inCall: {},
  });
  const read = async (it: AsyncIterable<CallEvent>) => {
    for await (const e of it) void e;
  };

  it('cannot publish, and stops working when the call ends', async () => {
    const engine = new FakeCallEngine();
    engine.script([{ type: 'status', status: 'answered', at: new Date().toISOString() }]);
    const h = await engine.placeCall({ ...CONFORMANCE_BRIEF }, deps() as never);
    const done = read(h.events);
    const a = (await h.listenLink())!;
    expect(a.url).toMatch(/^wss:\/\//);
    expect(Date.parse(a.expiresAt) - Date.now()).toBeLessThanOrEqual(LISTEN_CONNECT_SECONDS * 1000);
    expect(engine.calls[0]!.listens[0]).toMatchObject({ canSubscribe: true, canPublish: false, canPublishData: false, hidden: true });
    expect(engine.connectListener(a.token)).toEqual({ ok: true, canPublish: false });
    await h.hangUp('owner');
    await done;
    expect(engine.connectListener(a.token)).toEqual({ ok: false, reason: 'ended' });
    expect(await h.listenLink()).toBeNull();
  });

  it('valid 2 minutes to connect; dropped when the owner joins; none with capabilities.listen false', async () => {
    const engine = new FakeCallEngine();
    let now = Date.now();
    engine.now = () => now;
    engine.script([{ type: 'status', status: 'answered', at: new Date().toISOString() }]);
    const h = await engine.placeCall({ ...CONFORMANCE_BRIEF }, deps() as never);
    const done = read(h.events);
    const a = (await h.listenLink())!;
    now += (LISTEN_CONNECT_SECONDS + 1) * 1000;
    expect(engine.connectListener(a.token)).toEqual({ ok: false, reason: 'expired' });
    const b = (await h.listenLink())!;
    await h.join(OWNER_PHONE);
    await done;
    expect(engine.calls[0]!.ownerJoined).toBe(true);
    expect(engine.connectListener(b.token).ok).toBe(false);
    expect(engine.connectListener('made-up')).toEqual({ ok: false, reason: 'unknown' });

    const off = new FakeCallEngine('fake_quiet', { listen: false });
    const q = await off.placeCall({ ...CONFORMANCE_BRIEF }, deps() as never);
    expect(await q.listenLink()).toBeNull();
    await q.hangUp('owner');
  });
});

describe("parseListenAccess: the worker's answer, checked", () => {
  const now = Date.now();
  const ok = { url: 'wss://project.livekit.cloud', token: 'eyJhbGciOi.eyJzdWIiOiJs.c2lnbmF0dXJl', expiresAt: new Date(now + 119_000).toISOString() };
  it('keeps a media server address, a JWT and a time at most 2 minutes ahead', () => {
    expect(parseListenAccess(JSON.stringify(ok), now)).toEqual(ok);
    expect(parseListenAccess(JSON.stringify({ ...ok, extra: 'x' }), now)).toEqual(ok);
  });
  it.each([
    ['not JSON', 'nope'],
    ['an http address', JSON.stringify({ ...ok, url: 'https://project.livekit.cloud' })],
    ['an address with a path', JSON.stringify({ ...ok, url: 'wss://project.livekit.cloud/x?y' })],
    ['a token that is not a JWT', JSON.stringify({ ...ok, token: 'abc' })],
    ['an expired access', JSON.stringify({ ...ok, expiresAt: new Date(now - 1).toISOString() })],
    ['an access longer than 2 minutes', JSON.stringify({ ...ok, expiresAt: new Date(now + 10 * 60_000).toISOString() })],
  ])('refuses %s', (_what, body) => expect(parseListenAccess(body, now)).toBeNull());
});
