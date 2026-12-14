// Calls over MCP (E64.21, #1524), against a real database, with the fake telephony, voice model and call engine and a scripted OAuth app:
// a new app's run is not offered the phone and its log says why in fixed words the app can relay; with the app's `allowCalls` on, the
// numbers in its goal count as given and the run calls; run_status and run_wait then carry `calls` (masked, no audio, no link, no full
// number); and run_cancel through MCP during a call hangs it up.
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { OAuthServerSettingsReader } from '@marinoscar/platform-api/identity';
import { createOAuthTestClient, mintOAuthTestToken, type OAuthTestClient } from '@marinoscar/platform-api/identity/testing';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';

import { ConnectedAppsPreflight } from '../src/connected-apps/connected-apps.preflight';
import { createApp } from '../src/main';
import { MCP_SCOPES } from '../src/mcp/mcp.scopes';
import { CALL_TRANSFER_REASON } from '../src/mcp/run-calls';
import { APP_CALLS_OFF_NOTE } from '../src/runner/host/voice-availability';
import type { CallEvent } from '../src/voice/voice.events';
import { connectionKit, fakeFabric, scriptedModel, type Call, type Kit } from './support/connection-run-kit';
import { fakeVoiceDeps, type FakeVoice } from './support/fake-voice-deps';

let app: NestFastifyApplication;
let kit: Kit;
let appUrl: string;
let adminId: string;
let client: OAuthTestClient;
const stamp = randomUUID().slice(0, 8);
const HOST = `calls-${stamp}.example.test`;
const workerMode = process.env.JOBS_WORKER_MODE;
const DEFAULTS = MCP_SCOPES.filter((s) => s.default).map((s) => s.id);
const FINISH: Call = ['finish', { success: true, result: 'Done.' }];
const at = () => new Date().toISOString();
const callArgs = (to: string) => ({ to, goal: 'Ask whether the order is ready for pickup today.', facts: ['Order for Pat Doe'], language: null });

async function login(email: string, role: 'contributor' | 'admin' = 'contributor') {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const id = (await kit.prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true } })).id;
  return { token, id };
}

async function setOAuth(patch: Record<string, unknown>) {
  await app.get(SystemSettingsService).patchSettings({ oauthServer: patch } as never, adminId);
  app.get(OAuthServerSettingsReader).invalidate();
  app.get(ConnectedAppsPreflight).invalidate();
}

async function rpc(token: string, name: string, args: Record<string, unknown>) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/mcp',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
    payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body).result as { isError?: boolean; content: { type: string; text?: string }[]; structuredContent?: Record<string, unknown> };
}

const api = (token: string, method: 'GET' | 'PATCH' | 'POST', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as object } : {}) });

/** One advance of the app's run, with the fake phone and a scripted model. */
async function advance(userId: string, runId: string, voice: FakeVoice, calls: Call[][]) {
  const model = scriptedModel(calls);
  const runner = kit.runner(model, fakeFabric());
  runner.voice = voice.deps;
  const outcome = await runner.advance(runId, userId, null);
  const run = await kit.prisma.run.findFirstOrThrow({ where: { id: runId } });
  return { outcome, model, run };
}

const answered: CallEvent[] = [
  { type: 'status', status: 'dialing', at: at() },
  { type: 'status', status: 'answered', at: at() },
  { type: 'turn', speaker: 'other', text: 'Store, how can I help you?', at: at() },
  { type: 'turn', speaker: 'agent', text: 'Is the order for Pat Doe ready?', at: at() },
  { type: 'turn', speaker: 'other', text: 'Yes, it is ready. Call us back at 555-555-0142 if anything changes.', at: at() },
  { type: 'cost', usd: 0.04, seconds: 45 },
  { type: 'ended', outcome: 'completed', at: at() },
];

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  kit = connectionKit(app);
  appUrl = app.get(ConfigService).get<string>('appUrl')!.replace(/\/+$/, '');
  ({ id: adminId } = await login(`calls-admin-${stamp}@example.test`, 'admin'));
  client = await createOAuthTestClient(kit.prisma as never, { name: 'Scripted assistant', redirectUris: [`https://${HOST}/callback`], host: HOST, tokenEndpointAuthMethod: 'none' });
  await setOAuth({ enabled: true, allowedClientHosts: [HOST], allowAnyClientHost: false });
}, 120_000);

afterAll(async () => {
  try {
    if (app) await setOAuth({ enabled: false, allowedClientHosts: [] });
  } finally {
    await kit?.prisma.oAuthClient.deleteMany({ where: { id: client?.id } });
    await kit?.cleanup();
    await app?.close();
  }
});

describe('calls over MCP (E64.21)', () => {
  it("a new app's run gets no phone and says why; with allowCalls on it calls, and run_status and run_wait carry calls without the full number", async () => {
    const u = await login(`calls-app-${stamp}@example.test`);
    const token = (await mintOAuthTestToken(kit.prisma as never, { userId: u.id, resourceId: 'mcp', scopes: DEFAULTS, appUrl, client: { id: client.id } })).token;
    const goal = 'Call the store at (555) 555-0142 and ask whether my order is ready.';

    // A new app: allowCalls is off by default.
    const limits = await api(u.token, 'GET', `/connected-apps/${client.id}`);
    expect(limits.json().data.limits.allowCalls).toBe(false);
    const first = await rpc(token, 'run_goal', { goal, wait_s: 0 });
    expect(first.isError).toBeFalsy();
    const off = await advance(u.id, String(first.structuredContent!.id), fakeVoiceDeps(app), [[['phone_call', callArgs('(555) 555-0142')]], [FINISH]]);
    expect(off.model.offered[0]).not.toContain('phone_call');
    expect(off.model.outputs).toContain('(not offered: phone_call)');
    // The run's log says why, in fixed words the app can pass on.
    expect(off.model.inputs.join('\n')).toContain(APP_CALLS_OFF_NOTE.slice(0, 60));
    expect((off.run.policySnapshot as { voice?: unknown; appLimits?: { allowCalls?: boolean } }).voice).toBeUndefined();
    expect((off.run.policySnapshot as { appLimits?: { allowCalls?: boolean } }).appLimits?.allowCalls).toBe(false);
    expect(await kit.prisma.runCall.count({ where: { runId: off.run.id } })).toBe(0);
    // A run without a call: no `calls` in the results.
    const noCalls = await rpc(token, 'run_status', { run_id: off.run.id });
    expect(JSON.stringify(noCalls)).not.toMatch(/"calls"/);

    // The owner switches it on for this app: the numbers in its goal count as given.
    const patched = await api(u.token, 'PATCH', `/connected-apps/${client.id}/settings`, { allowCalls: true });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().data.allowCalls).toBe(true);
    const second = await rpc(token, 'run_goal', { goal, wait_s: 0 });
    const voice = fakeVoiceDeps(app);
    voice.engine.script(answered, 'drop');
    const on = await advance(u.id, String(second.structuredContent!.id), voice, [[['phone_call', callArgs('(555) 555-0142')]], [FINISH]]);
    expect(on.model.offered[0]).toContain('phone_call');
    expect(on.model.inputs.join('\n')).not.toContain(APP_CALLS_OFF_NOTE.slice(0, 60));
    expect(voice.engine.calls).toHaveLength(1);
    expect(on.outcome).toBe('succeeded');

    for (const [name, args] of [
      ['run_status', { run_id: on.run.id }],
      ['run_wait', { run_id: on.run.id, wait_s: 0 }],
    ] as const) {
      const r = await rpc(token, name, args);
      const s = r.structuredContent as Record<string, unknown>;
      const calls = (name === 'run_wait' ? s.calls : (s.progress as Record<string, unknown>).calls) as Record<string, unknown>[];
      expect([name, calls?.length]).toEqual([name, 1]);
      expect(calls[0]).toMatchObject({ outcome: 'completed', live: false, status: 'ended', language: 'en', to: '(•••) •••-0142' });
      expect(String(calls[0]!.transcriptExcerpt)).toContain('Them: Yes, it is ready.');
      // No audio, link, hash or the full number in the calls, and no number the other party said.
      const callText = JSON.stringify(calls);
      expect([name, /5550142|555-0142|https?:|audio|listen|toHash/i.test(callText.replace('(•••) •••-0142', ''))]).toEqual([name, false]);
      const row = await kit.prisma.runCall.findFirstOrThrow({ where: { runId: on.run.id } });
      expect([name, JSON.stringify(r).includes(row.toHash)]).toEqual([name, false]);
      expect([name, JSON.stringify(r).includes('+15555550142')]).toEqual([name, false]);
      // The whole result, steps and activity included: the number in any form only as its last 4 digits (the goal is masked too).
      expect([name, JSON.stringify(r).replace(/\(•••\) •••-0142/g, '').match(/\+?1?\D{0,2}555\D{0,2}555\D?0142/g)]).toEqual([name, null]);
    }
  });

  it('run_cancel through MCP during a call hangs it up: the call ends stopped and the run is cancelled', async () => {
    const u = await login(`calls-cancel-${stamp}@example.test`);
    const token = (await mintOAuthTestToken(kit.prisma as never, { userId: u.id, resourceId: 'mcp', scopes: DEFAULTS, appUrl, client: { id: client.id } })).token;
    expect((await api(u.token, 'PATCH', `/connected-apps/${client.id}/settings`, { allowCalls: true })).statusCode).toBe(200);
    const started = await rpc(token, 'run_goal', { goal: 'Call 555-555-0142 and ask about my order.', wait_s: 0 });
    const runId = String(started.structuredContent!.id);
    let cancelled: Promise<unknown> | null = null;
    const voice = fakeVoiceDeps(app, (calls) => ({
      ...calls,
      appendTurn: async (id, t) => {
        const out = await calls.appendTurn(id, t);
        // The app's user says "stop it" while the call is on the line; its first turn is being written.
        if (!cancelled) {
          cancelled = rpc(token, 'run_cancel', { run_id: runId });
          await cancelled;
        }
        return out;
      },
    }));
    const turns: CallEvent[] = Array.from({ length: 4 }, (_, i) => ({ type: 'turn', speaker: 'other', text: `Please hold, turn ${i}.`, at: at() }));
    voice.engine.script([{ type: 'status', status: 'answered', at: at() }, ...turns], 'open');
    const r = await advance(u.id, runId, voice, [[['phone_call', callArgs('555-555-0142')]], [FINISH]]);
    expect(voice.engine.calls[0]!.hungUp).toBe('stopped');
    const call = await kit.prisma.runCall.findFirstOrThrow({ where: { runId } });
    expect(call.outcome).toBe('stopped');
    expect(r.run.status).toBe('cancelled');
    const after = await rpc(token, 'run_wait', { run_id: runId, wait_s: 0 });
    expect(((after.structuredContent as Record<string, unknown>).calls as Record<string, unknown>[])[0]).toMatchObject({ outcome: 'stopped', live: false });
    // No transfer: nothing says the user must take a call.
    expect(JSON.stringify(after)).not.toContain(CALL_TRANSFER_REASON);
  });
});
