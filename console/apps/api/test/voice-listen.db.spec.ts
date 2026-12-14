// Listen in (E64.13, #1516) against a real database, with the fake telephony, voice model and call engine. The fake engine plays what the
// worker and LiveKit do with a listen access (subscribe only, 2 minutes to connect, refused after the end and after the owner joined).
// Proves: the owner gets a listen-only access while the call is live and it cannot publish; it stops working when the call ends; another
// user gets 404; each start is audited (who, which call, when) and the access is in no row, step, audit entry or export; nothing is
// stored by listening; after the owner's Join and with `capabilities.listen` false the route answers a clear refusal and `/live` says
// Listen in is not offered.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { RunStopSignal } from '../src/runner/stop-signal';
import { CALL_LISTEN_AUDIT_ACTION } from '../src/voice/calls/calls.service';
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
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `vl-${name}-${stamp}@example.test`, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}

const callArgs = { to: '(555) 555-0142', goal: 'Ask whether the order shipped.', facts: ['Order: 4411'], language: null };
const GOAL = 'Call the store at (555) 555-0142 and ask whether order 4411 shipped.';
const OPENING: CallEvent[] = [
  { type: 'status', status: 'dialing', at: at() },
  { type: 'status', status: 'answered', at: at() },
  { type: 'turn', speaker: 'other', text: 'Store, how can I help?', at: at() },
];

type Owner = { token: string; userId: string };
const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const listen = (token: string, runId: string, callId: string) => app.inject({ method: 'POST', url: `/api/runs/${runId}/calls/${callId}/listen`, headers: auth(token) });
const liveOf = (token: string, runId: string, callId: string) => app.inject({ method: 'GET', url: `/api/runs/${runId}/calls/${callId}/live`, headers: auth(token) });
const join = (token: string, runId: string, callId: string) => app.inject({ method: 'POST', url: `/api/runs/${runId}/calls/${callId}/join`, headers: auth(token) });

/** The fake voice; `during` runs once, while the first turn is written (the call is live: the run page could press Listen then). */
function voiceWith(during: (runId: string, callId: string) => Promise<void>): FakeVoice {
  let done = false;
  return fakeVoiceDeps(app, (calls) => ({
    ...calls,
    appendTurn: async (id, t) => {
      const out = await calls.appendTurn(id, t);
      if (!done && t.speaker !== 'system') {
        done = true;
        const row = await kit.prisma.runCall.findUniqueOrThrow({ where: { id } });
        await during(row.runId, id);
      }
      return out;
    },
  }));
}

async function runWithCall(owner: Owner, voice: FakeVoice) {
  const run = await kit.prisma.forUser({ userId: owner.userId }).run.create({ data: { userId: owner.userId, goal: GOAL, trigger: 'manual' } });
  const runner = kit.runner(scriptedModel([[['phone_call', callArgs]], [FINISH]]), fakeFabric());
  runner.voice = voice.deps;
  await runner.advance(run.id, owner.userId, null);
  const call = await kit.prisma.runCall.findFirstOrThrow({ where: { runId: run.id }, include: { turns: true } });
  return { runId: run.id, call };
}

interface Access {
  url: string;
  token: string;
  expiresAt: string;
}

describe('Listen in (E64.13)', () => {
  let owner: Owner;
  let other: Owner;
  beforeAll(async () => {
    owner = await session('owner');
    other = await session('other');
  });

  it('the owner hears the live call with a listen-only access; it stops at the end; another user gets 404; audited; nothing stored', async () => {
    const seen: { other?: [number, string | undefined]; otherLive?: number; live?: unknown; status?: number; access?: Access; cacheControl?: unknown } = {};
    const voice = voiceWith(async (runId, callId) => {
      const o = await listen(other.token, runId, callId);
      seen.other = [o.statusCode, o.json<{ code?: string }>().code];
      seen.otherLive = (await liveOf(other.token, runId, callId)).statusCode;
      seen.live = (await liveOf(owner.token, runId, callId)).json<{ data: unknown }>().data;
      const r = await listen(owner.token, runId, callId);
      seen.status = r.statusCode;
      seen.cacheControl = r.headers['cache-control'];
      seen.access = r.json<{ data: Access }>().data;
    });
    voice.engine.script([...OPENING, { type: 'turn', speaker: 'agent', text: 'Has order 4411 shipped?', at: at() }], 'drop');
    const before = new Date();
    const r = await runWithCall(owner, voice);
    expect(seen.other).toEqual([404, 'RUN_NOT_FOUND']);
    expect(seen.otherLive).toBe(404);
    expect(seen.live).toMatchObject({ live: true, listen: true });
    expect(seen.status).toBe(200);
    expect(seen.cacheControl).toBe('no-store');
    const access = seen.access!;
    expect(Object.keys(access).sort()).toEqual(['expiresAt', 'token', 'url']);
    expect(access.url).toMatch(/^wss:\/\//);
    const ms = Date.parse(access.expiresAt) - before.getTime();
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(125_000);
    // The access hears and cannot publish.
    const grant = voice.engine.calls[0]!.listens[0]!;
    expect(grant).toMatchObject({ roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false, hidden: true });
    // The call ended: the access stops working, and the route refuses a new one.
    expect(voice.engine.connectListener(access.token)).toEqual({ ok: false, reason: 'ended' });
    const after = await listen(owner.token, r.runId, r.call.id);
    expect([after.statusCode, after.json<{ code?: string }>().code]).toEqual([409, 'CALL_NOT_LIVE']);
    expect((await listen(other.token, r.runId, r.call.id)).statusCode).toBe(404);
    expect(voice.engine.calls[0]!.listens).toHaveLength(1);
    expect(app.get(LiveCalls).size).toBe(0);

    // Audited: who, which call, when. Never the access.
    const audits = await kit.prisma.auditEvent.findMany({ where: { action: CALL_LISTEN_AUDIT_ACTION, targetId: r.call.id } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: owner.userId, targetType: 'run_call', meta: { runId: r.runId } });
    expect(audits[0]!.createdAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);

    // Nothing stored by listening, and the access is nowhere: the call, its turns, the run, its steps, the audit trail, the export.
    expect(r.call.recorded).toBe(false);
    expect(await kit.prisma.runRecording.count({ where: { runId: r.runId } })).toBe(0);
    const run = await kit.prisma.run.findUniqueOrThrow({ where: { id: r.runId } });
    const steps = await kit.prisma.runStep.findMany({ where: { runId: r.runId } });
    const exported = (await app.inject({ method: 'GET', url: `/api/runs/${r.runId}/export?format=json&screenshots=none`, headers: auth(owner.token) })).body;
    const everything = JSON.stringify([r.call, run, steps, audits]) + exported;
    expect(everything).not.toContain(access.token);
    expect(everything).not.toContain(access.url);
  });

  it("stops at the transfer point of a Join: the access is dropped, the route refuses, /live offers no Listen in", async () => {
    const seen: { first?: Access; firstAtJoin?: boolean; afterJoin?: [number, string | undefined]; live?: unknown } = {};
    let voiceRef: FakeVoice | null = null;
    let ids: { runId: string; callId: string } | null = null;
    // The transfer point: the owner answered (the call row gets joinedByOwner); the call is still live, the owner talks now.
    const voice = fakeVoiceDeps(app, (calls) => ({
      ...calls,
      appendTurn: async (id, t) => {
        const out = await calls.appendTurn(id, t);
        if (!ids && t.speaker !== 'system') {
          const row = await kit.prisma.runCall.findUniqueOrThrow({ where: { id } });
          ids = { runId: row.runId, callId: id };
          seen.first = (await listen(owner.token, row.runId, id)).json<{ data: Access }>().data;
          expect((await join(owner.token, row.runId, id)).statusCode).toBe(200);
        }
        return out;
      },
      setStatus: async (id, st, o) => {
        await calls.setStatus(id, st, o);
        if (o?.joinedByOwner && ids) {
          seen.firstAtJoin = voiceRef!.engine.connectListener(seen.first!.token).ok;
          seen.live = (await liveOf(owner.token, ids.runId, ids.callId)).json<{ data: unknown }>().data;
          const r = await listen(owner.token, ids.runId, ids.callId);
          seen.afterJoin = [r.statusCode, r.json<{ code?: string }>().code];
        }
      },
    }));
    voiceRef = voice;
    voice.setTransfer(OWNER_PHONE);
    voice.engine.script(OPENING, 'open');
    const r = await runWithCall(owner, voice);
    expect(r.call).toMatchObject({ outcome: 'transferred', joinedByOwner: true });
    expect(seen.firstAtJoin).toBe(false);
    expect(seen.live).toMatchObject({ live: true, listen: false, join: { joined: true } });
    expect(seen.afterJoin).toEqual([409, 'CALL_LISTEN_UNAVAILABLE']);
    expect(voice.engine.calls[0]!.listens).toHaveLength(1);
  });

  it('with capabilities.listen false: /live says no Listen in, the route answers CALL_LISTEN_UNAVAILABLE, nothing is minted or audited', async () => {
    const seen: { live?: unknown; res?: [number, string | undefined, string | undefined] } = {};
    const voice = voiceWith(async (runId, callId) => {
      seen.live = (await liveOf(owner.token, runId, callId)).json<{ data: unknown }>().data;
      const r = await listen(owner.token, runId, callId);
      const body = r.json<{ code?: string; message?: string }>();
      seen.res = [r.statusCode, body.code, body.message];
    });
    Object.assign(voice.engine.capabilities, { listen: false });
    voice.engine.script([...OPENING, { type: 'status', status: 'ended', at: at() }, { type: 'ended', outcome: 'completed', at: at() }], 'drop');
    const r = await runWithCall(owner, voice);
    expect(seen.live).toMatchObject({ live: true, listen: false });
    expect(seen.res).toEqual([409, 'CALL_LISTEN_UNAVAILABLE', 'Listen in is not available for this call.']);
    expect(voice.engine.calls[0]!.listens).toEqual([]);
    expect(await kit.prisma.auditEvent.count({ where: { action: CALL_LISTEN_AUDIT_ACTION, targetId: r.call.id } })).toBe(0);
  });
});
