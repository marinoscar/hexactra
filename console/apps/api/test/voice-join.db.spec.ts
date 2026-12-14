// Join a call (E64.12, #1515) against a real database, with the fake telephony, voice model and call engine. The fake engine plays what the
// worker does on a Join (`transferring`, then the owner answers or does not). Proves: the owner's Join and the agent's `transfer_to_owner`
// both transfer (`transferring`, then `ended(transferred)`), a `system` turn marks the point and no turn after it is stored, the owner not
// answering closes the call `completed` with `follow_up`, no transfer number refuses Join with a clear code, and another user gets 404.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { RunStopSignal } from '../src/runner/stop-signal';
import { OWNER_JOINED_TURN } from '../src/runner/host/voice-join';
import { LiveCalls } from '../src/voice/calls/live-calls';
import type { CallEvent } from '../src/voice/voice.events';
import { connectionKit, fakeFabric, scriptedModel, type Call, type Kit } from './support/connection-run-kit';
import { fakeVoiceDeps, type FakeVoice } from './support/fake-voice-deps';

let app: NestFastifyApplication;
let kit: Kit;
const stamp = `${Date.now()}`;
const stopSignals: RunStopSignal[] = [];
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];
const OWNER_PHONE = '+15555550199';
const at = () => new Date().toISOString();

beforeAll(async () => {
  const start = RunStopSignal.start.bind(RunStopSignal);
  jest.spyOn(RunStopSignal, 'start').mockImplementation((source) => {
    const signal = start(source);
    stopSignals.push(signal);
    return signal;
  });
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  kit = connectionKit(app);
});
afterAll(async () => {
  await kit?.cleanup();
  await Promise.all(stopSignals.map((x) => x.dispose()));
  await app?.close();
});

async function session(name: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `vj-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}

const callArgs = { to: '(555) 555-0142', goal: 'Book a table for two at 7 pm tonight.', facts: ['Name: Pat Doe'], language: null };
const GOAL = 'Call the restaurant at (555) 555-0142 and book a table for two at 7 pm tonight.';
const OPENING: CallEvent[] = [
  { type: 'status', status: 'dialing', at: at() },
  { type: 'status', status: 'answered', at: at() },
  { type: 'turn', speaker: 'other', text: 'We only have 9 pm, and it needs a deposit.', at: at() },
];

type Owner = { token: string; userId: string };

/** Runs one job of a run whose goal places a call, with the fake voice `voiceWith` built. */
async function runWithCall(owner: Owner, voice: FakeVoice, statuses: string[]) {
  const run = await kit.prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal: GOAL, trigger: 'manual' } });
  const model = scriptedModel([[['phone_call', callArgs]], [FINISH]]);
  const runner = kit.runner(model, fakeFabric());
  const notified: string[] = [];
  (runner as unknown as { notifier: Record<string, unknown> }).notifier.callTransferring = async (_u: string, r: { id: string }) => void notified.push(r.id);
  runner.voice = voice.deps;
  const outcome = await runner.advance(run.id, owner.userId, null);
  const call = await kit.prisma.runCall.findFirstOrThrow({ where: { runId: run.id }, include: { turns: { orderBy: { seq: 'asc' } } } });
  const steps = await kit.prisma.runStep.findMany({ where: { runId: run.id }, orderBy: { seq: 'asc' } });
  return { runId: run.id, outcome, call, steps, notified, statuses };
}

/**
 * The fake voice; `during` runs once, while the first turn of the call is being written (the call is live: the run page could press Join
 * then). The calls writer records every status it is given, in order.
 */
function voiceWith(during: (callId: string) => Promise<void>): { voice: FakeVoice; statuses: string[] } {
  const statuses: string[] = [];
  let done = false;
  const voice = fakeVoiceDeps(app, (calls) => ({
    ...calls,
    setStatus: async (id, s, o) => {
      statuses.push(s);
      return calls.setStatus(id, s, o);
    },
    appendTurn: async (id, t) => {
      const out = await calls.appendTurn(id, t);
      if (!done && t.speaker !== 'system') {
        done = true;
        await during(id);
      }
      return out;
    },
  }));
  return { voice, statuses };
}

const join = (token: string, runId: string, callId: string) => app.inject({ method: 'POST', url: `/api/runs/${runId}/calls/${callId}/join`, headers: { authorization: `Bearer ${token}` } });
const liveOf = (token: string, runId: string, callId: string) => app.inject({ method: 'GET', url: `/api/runs/${runId}/calls/${callId}/live`, headers: { authorization: `Bearer ${token}` } });

describe('Join a call (E64.12)', () => {
  let owner: Owner;
  let other: Owner;
  beforeAll(async () => {
    owner = await session('owner');
    other = await session('other');
  });

  it("the owner's Join: transferring, then ended(transferred); a system turn marks the point and nothing after it is stored; another user gets 404", async () => {
    const answers: Record<string, { status: number; code?: string; live?: unknown }> = {};
    const { voice, statuses } = voiceWith(async (callId) => {
      const call = await kit.prisma.runCall.findUniqueOrThrow({ where: { id: callId } });
      const o = await join(other.token, call.runId, callId);
      answers.other = { status: o.statusCode, code: o.json<{ code?: string }>().code };
      const l = await liveOf(owner.token, call.runId, callId);
      answers.live = { status: l.statusCode, live: l.json<{ data: unknown }>().data };
      const r = await join(owner.token, call.runId, callId);
      answers.owner = { status: r.statusCode, live: r.json<{ data: unknown }>().data };
    });
    voice.setTransfer(OWNER_PHONE);
    voice.engine.afterJoin = [{ type: 'turn', speaker: 'other', text: 'Owner and restaurant talk: tomorrow at 8 is fine.', at: at() }, { type: 'turn', speaker: 'owner', text: 'Great, see you then.', at: at() }];
    voice.engine.script(OPENING, 'open');
    const r = await runWithCall(owner, voice, statuses);
    expect(answers.other).toEqual({ status: 404, code: 'RUN_NOT_FOUND' });
    expect(answers.live).toEqual({ status: 200, live: { live: true, join: { available: true, reason: null, joining: false, joined: false, to: '(•••) •••-0199' }, listen: true } });
    expect(answers.owner).toEqual({ status: 200, live: { status: 'transferring' } });
    expect(voice.engine.calls[0]!.joined).toEqual([OWNER_PHONE]);
    // The order of the call: transferring, then the end, transferred.
    expect(statuses.indexOf('transferring')).toBeGreaterThan(statuses.indexOf('answered'));
    expect(r.call).toMatchObject({ outcome: 'transferred', joinedByOwner: true, status: 'ended' });
    expect(r.call.turns.map((t) => t.speaker)).toEqual(['other', 'system']);
    expect(r.call.turns[1]!.text).toBe(OWNER_JOINED_TURN);
    expect(JSON.stringify(r.call.turns)).not.toContain('tomorrow at 8');
    // The owner's own Join is not notified (he pressed it).
    expect(r.notified).toEqual([]);
    expect(r.steps.find((s) => s.action === 'phone_call')!.summary).toContain('transferred');
    // After the end: not live, Join refused; another user still 404.
    expect((await liveOf(owner.token, r.runId, r.call.id)).json<{ data: unknown }>().data).toEqual({ live: false, join: null, listen: false });
    const after = await join(owner.token, r.runId, r.call.id);
    expect([after.statusCode, after.json<{ code?: string }>().code]).toEqual([409, 'CALL_NOT_LIVE']);
    expect((await join(other.token, r.runId, r.call.id)).statusCode).toBe(404);
    expect(app.get(LiveCalls).size).toBe(0);
  });

  it("the agent's transfer_to_owner: the owner is notified, the call transfers and ends transferred", async () => {
    let voiceRef: FakeVoice | null = null;
    const { voice, statuses } = voiceWith(async () => {
      voiceRef!.engine.calls[0]!.inCall!.transferRequested!('Decision needed, marker quartz-heron-7.');
    });
    voiceRef = voice;
    voice.setTransfer(OWNER_PHONE);
    voice.engine.script(OPENING, 'open');
    const r = await runWithCall(owner, voice, statuses);
    expect(voice.engine.calls[0]!.joined).toEqual([OWNER_PHONE]);
    expect(r.notified).toEqual([r.runId]);
    expect(r.call).toMatchObject({ outcome: 'transferred', joinedByOwner: true });
    expect(statuses).toContain('transferring');
    // The reason the model gave is data: never stored.
    expect(JSON.stringify(r.call) + JSON.stringify(r.steps)).not.toContain('quartz-heron-7');
  });

  it('the owner does not answer: the agent says he will call back, the call ends completed with follow_up', async () => {
    const { voice, statuses } = voiceWith(async (callId) => {
      const call = await kit.prisma.runCall.findUniqueOrThrow({ where: { id: callId } });
      expect((await join(owner.token, call.runId, callId)).statusCode).toBe(200);
    });
    voice.setTransfer(OWNER_PHONE);
    voice.engine.ownerAnswers = 'no_answer';
    voice.engine.script(OPENING, 'open');
    const r = await runWithCall(owner, voice, statuses);
    expect(r.call).toMatchObject({ outcome: 'completed', joinedByOwner: false });
    expect(r.call.reported).toEqual({ follow_up: 'owner to call back' });
    expect(statuses).toContain('transferring');
    expect(r.call.turns.some((t) => t.speaker === 'system')).toBe(false);
  });

  it('no transfer number: Join is refused with CALL_NO_TRANSFER_NUMBER, the agent is told to call back, its ask is not followed', async () => {
    const answers: { status?: number; code?: string; live?: unknown } = {};
    let voiceRef: FakeVoice | null = null;
    const { voice, statuses } = voiceWith(async (callId) => {
      const call = await kit.prisma.runCall.findUniqueOrThrow({ where: { id: callId } });
      answers.live = (await liveOf(owner.token, call.runId, callId)).json<{ data: unknown }>().data;
      const res = await join(owner.token, call.runId, callId);
      answers.status = res.statusCode;
      answers.code = res.json<{ code?: string }>().code;
      voiceRef!.engine.calls[0]!.inCall!.transferRequested!('anything');
    });
    voiceRef = voice;
    voice.engine.script([...OPENING, { type: 'status', status: 'ended', at: at() }, { type: 'ended', outcome: 'completed', at: at() }], 'drop');
    const r = await runWithCall(owner, voice, statuses);
    expect(answers.status).toBe(409);
    expect(answers.code).toBe('CALL_NO_TRANSFER_NUMBER');
    expect(answers.live).toEqual({ live: true, join: { available: false, reason: 'CALL_NO_TRANSFER_NUMBER', joining: false, joined: false, to: null }, listen: true });
    expect(voice.engine.calls[0]!.brief.transferNumber).toBeNull();
    expect(voice.engine.calls[0]!.brief.ownerName ?? null).toBeNull();
    expect(voice.engine.calls[0]!.joined).toEqual([]);
    expect(r.notified).toEqual([]);
    expect(r.call).toMatchObject({ outcome: 'completed', joinedByOwner: false });
  });

  it("with the out-of-brief setting call back, the agent's ask is not followed, but the owner's own Join still works", async () => {
    let voiceRef: FakeVoice | null = null;
    const { voice, statuses } = voiceWith(async (callId) => {
      voiceRef!.engine.calls[0]!.inCall!.transferRequested!('anything');
      expect(voiceRef!.engine.calls[0]!.joined).toEqual([]);
      const call = await kit.prisma.runCall.findUniqueOrThrow({ where: { id: callId } });
      expect((await join(owner.token, call.runId, callId)).statusCode).toBe(200);
    });
    voiceRef = voice;
    voice.setTransfer(OWNER_PHONE, 'call_back');
    voice.engine.script(OPENING, 'open');
    const r = await runWithCall(owner, voice, statuses);
    expect(voice.engine.calls[0]!.brief.onOutOfBrief).toBe('call_back');
    expect(voice.engine.calls[0]!.joined).toEqual([OWNER_PHONE]);
    expect(r.notified).toEqual([]);
    expect(r.call.outcome).toBe('transferred');
  });
});
