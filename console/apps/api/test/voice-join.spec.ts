// Join a call (E64.12, #1515), without a database: `CallJoin` (the runner host's side), `LiveCalls` (what the routes reach), the first name
// of the transfer line, the worker item `owner_joined`, and the fake engine's Join, which plays what the worker does.
import { callTransferring } from '../src/platform/notifications/hexactra.notifications';
import { CallJoin, OWNER_JOINED_TURN, ownerFirstName } from '../src/runner/host/voice-join';
import { LiveCalls } from '../src/voice/calls/live-calls';
import type { CallHandle } from '../src/voice/engine/call-engine-provider';
import { parseWorkerItem } from '../src/voice/engine/voice-worker-link';
import { VoiceError } from '../src/voice/voice.errors';
import type { CallEvent } from '../src/voice/voice.events';
import { FakeCallEngine } from '../src/voice/testing/fake-call-engine';
import { conformanceAuth, CONFORMANCE_BRIEF } from '../src/voice/testing/voice-conformance';

const OWNER_PHONE = '+15555550199';
const log = { warn: jest.fn(), log: jest.fn(), error: jest.fn() } as never;

function fakeHandle(over: Partial<CallHandle> = {}): CallHandle & { joins: string[] } {
  const joins: string[] = [];
  return {
    joins,
    events: (async function* () {})(),
    hangUp: async () => undefined,
    join: async (n: string) => void joins.push(n),
    listenLink: async () => null,
    ...over,
  };
}

function setup(settings: { transferNumber: string | null; onOutOfBrief?: 'transfer' | 'call_back'; transfer?: boolean }) {
  const writes: string[] = [];
  const calls = {
    appendTurn: async (_id: string, t: { speaker: string; text: string }) => void writes.push(`turn:${t.speaker}:${t.text}`),
    setStatus: async (_id: string, s: string, o?: { joinedByOwner?: boolean }) => void writes.push(`status:${s}:${o?.joinedByOwner === true}`),
  };
  const live = new LiveCalls();
  const notified: string[] = [];
  const notifiedCalls: (string | undefined)[] = [];
  const join = new CallJoin({ calls: calls as never, live }, { userId: 'u1', runId: 'r1', log }, 'c1', { transferNumber: settings.transferNumber, onOutOfBrief: settings.onOutOfBrief ?? 'transfer', transfer: settings.transfer }, {
    run: { id: 'r1', goal: 'Book a table.' },
    notifier: {
      callTransferring: async (_u, run, callId) => {
        notified.push(run.id);
        notifiedCalls.push(callId);
      },
    },
    ownerName: async () => 'Pat',
  });
  return { join, live, writes, notified, notifiedCalls };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('CallJoin', () => {
  it("the owner's Join: through LiveCalls, only for the call's own user and run; to the owner's transfer number; not notified", async () => {
    const s = setup({ transferNumber: OWNER_PHONE });
    const h = fakeHandle();
    expect(s.join.state()).toEqual({ available: false, reason: 'CALL_NOT_LIVE', joining: false, joined: false, to: '(•••) •••-0199' });
    s.join.attach(h);
    expect(s.live.get('u2', 'r1', 'c1')).toBeNull();
    expect(s.live.get('u1', 'r2', 'c1')).toBeNull();
    const live = s.live.get('u1', 'r1', 'c1')!;
    expect(live.joinState()).toEqual({ available: true, reason: null, joining: false, joined: false, to: '(•••) •••-0199' });
    expect(await live.join()).toEqual({ ok: true });
    expect(live.joinState()).toMatchObject({ available: false, joining: true });
    // A second press while the phone rings is the same Join.
    expect(await live.join()).toEqual({ ok: true });
    expect(h.joins).toEqual([OWNER_PHONE]);
    await flush();
    expect(s.notified).toEqual([]);
  });

  it('the owner joined: a system turn, then joinedByOwner; Join is refused after it; the call leaves LiveCalls at the end', async () => {
    const s = setup({ transferNumber: OWNER_PHONE });
    s.join.attach(fakeHandle());
    expect(await s.join.join('owner')).toEqual({ ok: true });
    s.join.hooks.ownerJoined!();
    s.join.hooks.ownerJoined!();
    await s.join.settled();
    expect(s.join.joined).toBe(true);
    expect(s.writes).toEqual([`turn:system:${OWNER_JOINED_TURN}`, 'status:transferring:true']);
    expect(await s.join.join('owner')).toEqual({ ok: false, code: 'CALL_ALREADY_JOINED' });
    s.join.detach();
    expect(s.live.size).toBe(0);
    expect(await s.join.join('owner')).toEqual({ ok: false, code: 'CALL_NOT_LIVE' });
  });

  it("the agent's ask: transferred, and the owner is notified once", async () => {
    const s = setup({ transferNumber: OWNER_PHONE });
    const h = fakeHandle();
    s.join.attach(h);
    s.join.hooks.transferRequested!('a reason the model gave');
    s.join.hooks.transferRequested!('again');
    await flush();
    expect(h.joins).toEqual([OWNER_PHONE]);
    expect(s.notified).toEqual(['r1']);
    // The notification opens the run page at this call's live panel (E64.18).
    expect(s.notifiedCalls).toEqual(['c1']);
  });

  it('an engine that cannot transfer (E64.18): Join is not offered (CALL_TRANSFER_UNAVAILABLE), nothing is dialled', async () => {
    const s = setup({ transferNumber: OWNER_PHONE, transfer: false });
    const h = fakeHandle();
    s.join.attach(h);
    expect(s.join.state()).toEqual({ available: false, reason: 'CALL_TRANSFER_UNAVAILABLE', joining: false, joined: false, to: '(•••) •••-0199' });
    expect(await s.join.join('owner')).toEqual({ ok: false, code: 'CALL_TRANSFER_UNAVAILABLE' });
    s.join.hooks.transferRequested!('x');
    await flush();
    expect(h.joins).toEqual([]);
  });

  it("with call back, the agent's ask is not followed; the owner's Join still is", async () => {
    const s = setup({ transferNumber: OWNER_PHONE, onOutOfBrief: 'call_back' });
    const h = fakeHandle();
    s.join.attach(h);
    s.join.hooks.transferRequested!('x');
    await flush();
    expect(h.joins).toEqual([]);
    expect(await s.join.join('owner')).toEqual({ ok: true });
    expect(h.joins).toEqual([OWNER_PHONE]);
  });

  it('without a transfer number: CALL_NO_TRANSFER_NUMBER, nothing dialled', async () => {
    const s = setup({ transferNumber: null });
    const h = fakeHandle();
    s.join.attach(h);
    expect(s.join.state()).toEqual({ available: false, reason: 'CALL_NO_TRANSFER_NUMBER', joining: false, joined: false, to: null });
    expect(await s.join.join('owner')).toEqual({ ok: false, code: 'CALL_NO_TRANSFER_NUMBER' });
    s.join.hooks.transferRequested!('x');
    await flush();
    expect(h.joins).toEqual([]);
    expect(s.notified).toEqual([]);
  });

  it('an engine that refuses the transfer: CALL_TRANSFER_UNAVAILABLE, and Join can be tried again', async () => {
    const s = setup({ transferNumber: OWNER_PHONE });
    let fail = true;
    const joins: string[] = [];
    s.join.attach(
      fakeHandle({
        join: async (n) => {
          if (fail) throw new VoiceError('CALL_FAILED');
          joins.push(n);
        },
      }),
    );
    expect(await s.join.join('owner')).toEqual({ ok: false, code: 'CALL_TRANSFER_UNAVAILABLE' });
    fail = false;
    expect(await s.join.join('owner')).toEqual({ ok: true });
    expect(joins).toEqual([OWNER_PHONE]);
  });
});

describe('the transfer notification (E64.18)', () => {
  const CALL = '77777777-7777-4777-8777-777777777771';
  const render = (d: Record<string, string>) => (callTransferring as unknown as (d: Record<string, string>) => { link?: string })(d);
  it("links to the call's live panel on the run page; a chat's run opens its chat; a call id that is not a uuid is not put in a link", () => {
    expect(render({ runId: 'r1', goal: 'Book.', callId: CALL }).link).toBe(`/runs/r1#call-${CALL}`);
    expect(render({ runId: 'r1', goal: 'Book.', callId: CALL, conversationId: 'k1' }).link).toBe('/chat/k1');
    expect(render({ runId: 'r1', goal: 'Book.', callId: 'x"><b>' }).link).toBe('/runs/r1');
    expect(render({ runId: 'r1', goal: 'Book.' }).link).toBe('/runs/r1');
  });
});

describe('the transfer line names the owner by his first name only', () => {
  it.each([
    ['Pat Doe', 'Pat'],
    ['José María López', 'José'],
    ['  Ana  ', 'Ana'],
    ['Pat.', 'Pat'],
    [null, null],
    ['', null],
    ['pat@example.test', null],
    ['<<<', null],
    ['12345', null],
  ])('%p -> %p', (display, first) => expect(ownerFirstName(display)).toBe(first));
});

describe('the worker item owner_joined', () => {
  it('parses, with nothing else in it', () => {
    expect(parseWorkerItem({ kind: 'owner_joined', extra: 'ignored' })).toEqual({ kind: 'owner_joined' });
  });
});

describe("the fake engine's Join plays the worker", () => {
  const deps = (inCall: Record<string, unknown>) => ({
    telephony: { provider: 'fake_telephony', config: { trunkAddress: 'x', loginRef: 'x', callerNumber: '+15555550100', region: null, sipUsername: null }, auth: conformanceAuth('api_key') },
    voiceModel: { provider: 'fake_voice_model', config: { provider: 'fake_voice_model', kind: 'speech_to_speech' as const, model: 'm', voice: null, language: 'en' as const }, auth: conformanceAuth('api_key') },
    auth: conformanceAuth('api_key'),
    signal: new AbortController().signal,
    inCall,
  });
  const read = async (it: AsyncIterable<CallEvent>) => {
    const out: CallEvent[] = [];
    for await (const e of it) out.push(e);
    return out;
  };

  it('answered: transferring, ownerJoined, ended(transferred)', async () => {
    const engine = new FakeCallEngine();
    const order: string[] = [];
    engine.script([{ type: 'status', status: 'answered', at: new Date().toISOString() }]);
    const h = await engine.placeCall({ ...CONFORMANCE_BRIEF }, deps({ ownerJoined: () => order.push('owner_joined') }) as never);
    const all = read(h.events);
    await h.join(OWNER_PHONE);
    const events = await all;
    expect(events.map((e) => (e.type === 'status' ? e.status : e.type === 'ended' ? `ended:${e.outcome}` : e.type))).toEqual(['answered', 'transferring', 'ended', 'ended:transferred']);
    expect(order).toEqual(['owner_joined']);
  });

  it('not answered: follow_up reported, ended(completed)', async () => {
    const engine = new FakeCallEngine();
    engine.ownerAnswers = 'no_answer';
    const reported: [string, string][] = [];
    const h = await engine.placeCall({ ...CONFORMANCE_BRIEF }, deps({ reported: (k: string, v: string) => reported.push([k, v]) }) as never);
    const all = read(h.events);
    await h.join(OWNER_PHONE);
    const events = await all;
    expect(events[events.length - 1]).toMatchObject({ type: 'ended', outcome: 'completed' });
    expect(reported).toEqual([['follow_up', 'owner to call back']]);
  });
});
