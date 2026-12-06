// E62.6 (#1401) against a real database: the Jev-format backends in the administrator's decision model settings. The Test button reaches
// the right tester for each backend (`DECISION_BACKEND_TESTER` is the dispatcher); the Jev-format settings (Cloudflare's account id, a
// self-hosted address) are checked and gate the switch; a Jev-format backend's key is a service credential (`decision_model.<name>`), set
// through the service credentials routes, checked without being read, resolved into the request header and nowhere else; the port factory
// gives the chosen backend's port.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { CONFORMANCE_QUESTIONS } from '@marinoscar/hexactra-agent/testing';

import { DECISION_MODEL_SETTINGS_CHANGED_AUDIT_ACTION } from '../src/decision-model/decision-model-admin.service';
import { DecisionKeyStatusService } from '../src/decision-model/decision-key-status';
import { DecisionPortFactory } from '../src/decision-model/decision-port.factory';
import { JevFormatAdapter } from '../src/decision-model/jev-format.adapter';
import { JevFormatTester } from '../src/decision-model/jev-format.tester';
import { OpenAIDecisionsTester } from '../src/decision-model/openai-decisions.tester';
import { AgentModeService } from '../src/decision-model/resolve-agent-mode';
import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { cloudflareEnvelope, FakeJevFormat, JEV_REPLY } from './helpers/fake-jev-format';

let app: NestFastifyApplication;
let prisma: PrismaService;
let keys: DecisionKeyStatusService;
let modes: AgentModeService;
const stamp = `${Date.now()}`;
// The credential store encrypts with this key; a spec run without one gets a fixed test key.
const savedKey = process.env.SECRETS_ENCRYPTION_KEY;
process.env.SECRETS_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString('base64');
const workerMode = process.env.JOBS_WORKER_MODE;

const KEY = 'cf-PLANTED-jev-decision-token-0123456789abcdef';
const TS_KEY = 'ts-PLANTED-jev-decision-key-0123456789abcdef';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const DEFAULTS = { enabled: false, backend: 'openai', model: 'gpt-6-luna', cloudflareAccountId: '', selfHostedBaseUrl: '', selfHostedPrivate: false };

beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  prisma = app.get(PrismaService);
  keys = app.get(DecisionKeyStatusService, { strict: false });
  modes = app.get(AgentModeService, { strict: false });
});
afterAll(async () => {
  if (app) {
    const admin = await login('cleanup', 'admin');
    await call(admin, 'PUT', '/admin/decision-model', DEFAULTS);
    for (const name of ['cloudflare_clef', 'typesafe_jev']) await call(admin, 'DELETE', `/service-credentials/admin/decision_model/${name}`);
  }
  await app?.close();
  if (savedKey === undefined) delete process.env.SECRETS_ENCRYPTION_KEY;
  else process.env.SECRETS_ENCRYPTION_KEY = savedKey;
});

type Session = { token: string; userId: string };
async function login(name: string, role: 'contributor' | 'admin' = 'contributor'): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `dmj-${name}-${stamp}@example.test`, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
type Res<T> = { statusCode: number; data: T; code?: string; body: string };
async function call<T = Record<string, unknown>>(s: Session, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown): Promise<Res<T>> {
  const res = await app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${s.token}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const body = res.body ? res.json<{ data?: T; code?: string; error?: { code?: string } }>() : undefined;
  return { statusCode: res.statusCode, data: body?.data as T, code: body?.code ?? body?.error?.code, body: res.body };
}

/** Everything written to stdout and stderr while `fn` runs (the API's log lines). */
async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; output: string }> {
  let output = '';
  const write = (chunk: unknown) => {
    output += String(chunk);
    return true;
  };
  const out = jest.spyOn(process.stdout, 'write').mockImplementation(write as never);
  const err = jest.spyOn(process.stderr, 'write').mockImplementation(write as never);
  try {
    return { result: await fn(), output };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

describe('the Jev-format backends in the decision model settings', () => {
  let admin: Session;

  beforeAll(async () => {
    admin = await login('admin', 'admin');
    await call(admin, 'PUT', '/admin/decision-model', DEFAULTS);
    // OpenAI Decisions' key comes from the AI service; it is stubbed present here.
    keys.source = { sourceForSystem: async () => 'org' } as never;
  });

  it('registers each Jev-format key as a service credential (organisation and deployment tiers), and lists the backends with their settings', async () => {
    const list = await call<{ service: string; name: string; tiers: Record<string, { available: boolean }> }[]>(admin, 'GET', '/service-credentials');
    const dm = list.data.filter((c) => c.service === 'decision_model');
    expect(dm.map((c) => c.name).sort()).toEqual(['cloudflare_clef', 'jev_self_hosted', 'typesafe_jev']);
    for (const c of dm) expect(c.tiers.user!.available).toBe(false);
    const view = await call<{ backends: { id: string; keySource: string; keyRequired: boolean; settings: string[] }[]; configured: boolean }>(admin, 'GET', '/admin/decision-model');
    expect(view.data.configured).toBe(true);
    expect(view.data.backends.slice(1)).toEqual([
      expect.objectContaining({ id: 'cloudflare-clef', keySource: 'service_credential', keyRequired: true, settings: ['cloudflareAccountId'] }),
      expect.objectContaining({ id: 'typesafe-jev', keySource: 'service_credential', keyRequired: true, settings: [] }),
      expect.objectContaining({ id: 'jev-self-hosted', keySource: 'service_credential', keyRequired: false, settings: ['selfHostedBaseUrl'] }),
    ]);
  });

  it('checks the settings: an account id is 32 hex characters, an address is https (http only on a private network)', async () => {
    expect((await call(admin, 'PUT', '/admin/decision-model', { cloudflareAccountId: 'not-an-account' })).statusCode).toBe(400);
    const http = await call(admin, 'PUT', '/admin/decision-model', { selfHostedBaseUrl: 'http://10.0.0.5:8080' });
    expect([http.statusCode, http.code]).toEqual([400, 'DECISION_BASE_URL_INVALID']);
    const creds = await call(admin, 'PUT', '/admin/decision-model', { selfHostedBaseUrl: 'https://u:p@decide.example.test' });
    expect([creds.statusCode, creds.code]).toEqual([400, 'DECISION_BASE_URL_INVALID']);
    const ok = await call<Record<string, unknown>>(admin, 'PUT', '/admin/decision-model', { selfHostedBaseUrl: 'http://10.0.0.5:8080', selfHostedPrivate: true });
    expect([ok.statusCode, ok.data.selfHostedBaseUrl, ok.data.selfHostedPrivate]).toEqual([200, 'http://10.0.0.5:8080', true]);
  });

  it('Cloudflare cannot be switched on without its account id, then without its key; with both it is live, and the key never shows', async () => {
    const since = new Date();
    expect((await call(admin, 'PUT', '/admin/decision-model', { backend: 'cloudflare-clef' })).statusCode).toBe(200);
    const view = await call<Record<string, unknown>>(admin, 'GET', '/admin/decision-model');
    expect(view.data).toMatchObject({ backend: 'cloudflare-clef', model: 'clef-flash', configured: false, keyPresent: false });
    const noAccount = await call(admin, 'PUT', '/admin/decision-model', { enabled: true });
    expect([noAccount.statusCode, noAccount.code]).toEqual([409, 'DECISION_MODEL_NOT_CONFIGURED']);
    const noKey = await call(admin, 'PUT', '/admin/decision-model', { enabled: true, cloudflareAccountId: ACCOUNT });
    expect([noKey.statusCode, noKey.code]).toEqual([409, 'DECISION_MODEL_NO_KEY']);
    expect((await call(admin, 'PUT', '/admin/decision-model', { cloudflareAccountId: ACCOUNT })).statusCode).toBe(200);

    expect((await call(admin, 'PUT', '/service-credentials/admin/decision_model/cloudflare_clef', { value: KEY })).statusCode).toBe(204);
    const on = await call<Record<string, unknown>>(admin, 'PUT', '/admin/decision-model', { enabled: true });
    expect([on.statusCode, on.data.enabled, on.data.keyPresent, on.data.configured]).toEqual([200, true, true, true]);
    expect(await modes.isDecisionModelLive()).toBe(true);
    for (const r of [on, await call(admin, 'GET', '/admin/decision-model'), await call(admin, 'GET', '/system-settings'), await call(admin, 'GET', '/service-credentials')]) expect(r.body).not.toContain(KEY);

    // The audit names the backend settings that changed (not secret), never the key.
    const audit = await prisma.auditEvent.findMany({ where: { action: DECISION_MODEL_SETTINGS_CHANGED_AUDIT_ACTION, createdAt: { gte: since } }, orderBy: { createdAt: 'asc' } });
    expect(audit.map((a) => (a.meta as { changed: string[] }).changed)).toEqual([['backend', 'model'], ['cloudflareAccountId'], ['enabled']]);
    expect((audit[1]!.meta as { after: Record<string, unknown> }).after).toMatchObject({ cloudflareAccountId: ACCOUNT });
    expect(JSON.stringify(audit)).not.toContain(KEY);

    // Removing the key is the kill switch's "no key": live reads it fresh.
    expect((await call(admin, 'DELETE', '/service-credentials/admin/decision_model/cloudflare_clef')).statusCode).toBe(204);
    expect(await modes.isDecisionModelLive()).toBe(false);
    expect((await call(admin, 'PUT', '/admin/decision-model', { enabled: false })).statusCode).toBe(200);
  });

  it('a self-hosted service needs its address but no key', async () => {
    await call(admin, 'PUT', '/admin/decision-model', { backend: 'jev-self-hosted', selfHostedBaseUrl: '', selfHostedPrivate: false });
    expect((await call<Record<string, unknown>>(admin, 'GET', '/admin/decision-model')).data).toMatchObject({ model: 'clef-flash', keyPresent: true, configured: false });
    expect((await call(admin, 'PUT', '/admin/decision-model', { enabled: true })).code).toBe('DECISION_MODEL_NOT_CONFIGURED');
    const on = await call<Record<string, unknown>>(admin, 'PUT', '/admin/decision-model', { enabled: true, selfHostedBaseUrl: 'https://decide.example.test' });
    expect([on.statusCode, on.data.configured]).toEqual([200, true]);
    expect(await modes.isDecisionModelLive()).toBe(true);
    await call(admin, 'PUT', '/admin/decision-model', DEFAULTS);
  });

  it('the Test button reaches the right tester for each backend', async () => {
    const openai = jest.spyOn(app.get(OpenAIDecisionsTester, { strict: false }), 'test').mockResolvedValue({ ok: true, code: 'ok', latencyMs: 11 });
    const jev = jest.spyOn(app.get(JevFormatTester, { strict: false }), 'test').mockResolvedValue({ ok: true, code: 'ok', latencyMs: 22 });
    try {
      await call(admin, 'PUT', '/service-credentials/admin/decision_model/typesafe_jev', { value: TS_KEY });
      expect((await call(admin, 'POST', '/admin/decision-model/test', {})).data).toEqual({ ok: true, code: 'ok', latencyMs: 11, backend: 'openai', model: 'gpt-6-luna' });
      expect(openai).toHaveBeenCalledTimes(1);
      expect(jev).not.toHaveBeenCalled();

      expect((await call(admin, 'POST', '/admin/decision-model/test', { backend: 'typesafe-jev' })).data).toEqual({ ok: true, code: 'ok', latencyMs: 22, backend: 'typesafe-jev', model: 'jev-1.14.0' });
      expect(jev).toHaveBeenCalledTimes(1);
      expect(jev.mock.calls[0]![0]).toMatchObject({ backend: 'typesafe-jev', model: 'jev-1.14.0' });

      // The page's unsaved settings are what the Test uses.
      expect((await call(admin, 'POST', '/admin/decision-model/test', { backend: 'cloudflare-clef', model: 'clef', cloudflareAccountId: ACCOUNT })).data).toMatchObject({ ok: false, code: 'no_key', backend: 'cloudflare-clef', model: 'clef' });
      expect((await call(admin, 'POST', '/admin/decision-model/test', { backend: 'cloudflare-clef' })).data).toMatchObject({ ok: false, code: 'not_configured' });
      expect((await call(admin, 'POST', '/admin/decision-model/test', { backend: 'jev-self-hosted', selfHostedBaseUrl: 'https://decide.example.test' })).data).toMatchObject({ ok: true, backend: 'jev-self-hosted' });
      expect(jev.mock.calls[1]![0]).toMatchObject({ backend: 'jev-self-hosted', settings: { selfHostedBaseUrl: 'https://decide.example.test' } });
      expect(openai).toHaveBeenCalledTimes(1);
    } finally {
      openai.mockRestore();
      jev.mockRestore();
    }
  });

  it('the real Jev tester resolves the stored key into the request header only: not in the answer, a log line or the audit trail', async () => {
    const adapter = app.get(JevFormatAdapter, { strict: false });
    const fake = new FakeJevFormat(TS_KEY).stub({ status: 200, body: { model: 'jev-1.14.0', answers: { q0: { type: 'choice', choice: '2', confidence: 1, probabilities: { '1': 0, '2': 1, '3': 0, none: 0 } } }, usage: { input_tokens: 80, output_tokens: 0 } } });
    const real = (adapter as unknown as { http: unknown }).http;
    (adapter as unknown as { http: unknown }).http = fake;
    const since = new Date();
    try {
      const passed = await captureOutput(() => call<Record<string, unknown>>(admin, 'POST', '/admin/decision-model/test', { backend: 'typesafe-jev' }));
      expect(passed.result.data).toEqual({ ok: true, code: 'ok', latencyMs: expect.any(Number), backend: 'typesafe-jev', model: 'jev-1.14.0' });
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]).toMatchObject({ url: 'https://api.typesafe.ai/v1/systemone', keyPresent: true });
      fake.stub({ status: 401, body: { detail: `Invalid API key ${TS_KEY}` } });
      const refused = await captureOutput(() => call<Record<string, unknown>>(admin, 'POST', '/admin/decision-model/test', { backend: 'typesafe-jev' }));
      expect(refused.result.data).toMatchObject({ ok: false, code: 'rejected' });
      const audit = JSON.stringify(await prisma.auditEvent.findMany({ where: { createdAt: { gte: since } } }));
      for (const where of [passed.result.body, passed.output, refused.result.body, refused.output, audit]) expect(where).not.toContain(TS_KEY);
    } finally {
      (adapter as unknown as { http: unknown }).http = real;
    }
  });

  it("the port factory gives the administrator's chosen backend and model", async () => {
    await call(admin, 'PUT', '/admin/decision-model', { backend: 'cloudflare-clef', model: 'clef', cloudflareAccountId: ACCOUNT });
    await call(admin, 'PUT', '/service-credentials/admin/decision_model/cloudflare_clef', { value: KEY });
    const factory = app.get(DecisionPortFactory, { strict: false });
    const adapter = app.get(JevFormatAdapter, { strict: false });
    const fake = new FakeJevFormat(KEY).stub({ status: 200, body: cloudflareEnvelope(JEV_REPLY) });
    const real = (adapter as unknown as { http: unknown }).http;
    (adapter as unknown as { http: unknown }).http = fake;
    try {
      const port = await factory.chosenDecisionPort({ userId: admin.userId, orgId: null });
      expect(port.label()).toBe('Cloudflare Clef (Workers AI) clef');
      const r = await port.ask('Page: billing.example.test', CONFORMANCE_QUESTIONS, new AbortController().signal);
      expect(r).toMatchObject({ backend: 'cloudflare-clef', model: 'clef', modelVersion: 'jev-1.14.0' });
      expect(fake.requests[0]).toMatchObject({ url: `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/@cf/cloudflare/clef`, keyPresent: true });
      // Counted in the user's day under the backend id.
      const rows = await prisma.dmUsageDaily.findMany({ where: { userId: admin.userId } });
      expect(rows).toEqual([expect.objectContaining({ backend: 'cloudflare-clef', modelVersion: 'jev-1.14.0', calls: 1 })]);
    } finally {
      (adapter as unknown as { http: unknown }).http = real;
      await call(admin, 'PUT', '/admin/decision-model', DEFAULTS);
    }
  });
});
