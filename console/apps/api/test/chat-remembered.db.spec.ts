// The db tier: a new chat starts with the settings its owner last chose (#1626), against a real, migrated and seeded database.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { FleetService } from '../src/fleet/fleet.service';
import { createApp } from '../src/main';

let app: NestFastifyApplication;
let fleet: { hosts: () => Promise<{ id: string }[]> };
const stamp = `${Date.now()}`;
const HOST = '0b6f6a52-3f0e-4c57-9c7b-6f1d0f3c1a11';

const workerMode = process.env.JOBS_WORKER_MODE;
beforeAll(async () => {
  process.env.JOBS_WORKER_MODE = 'off';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  if (workerMode === undefined) delete process.env.JOBS_WORKER_MODE;
  else process.env.JOBS_WORKER_MODE = workerMode;
  fleet = app.get(FleetService, { strict: false }) as unknown as typeof fleet;
});
beforeEach(() => {
  fleet.hosts = async () => [{ id: HOST }];
});
afterAll(async () => {
  await app?.close();
});

interface Chat {
  id: string;
  profile: string;
  hostId: string | null;
  hostFallback: boolean;
  policyId: string | null;
  allowedDomains: string[];
  confirmRiskyActions: boolean;
  useSavedCards: boolean;
  recordVideo: boolean;
  recordCalls: boolean;
}
async function user(name: string) {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `remember-${name}-${stamp}@example.test`, role: 'contributor' } });
  const headers = { authorization: `Bearer ${new URL(String(res.headers.location)).searchParams.get('token')!}` };
  const call = async <T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object): Promise<T> => {
    const r = await app.inject({ method, url: `/api${url}`, headers, ...(payload ? { payload } : {}) });
    expect([method, url, r.statusCode < 300, r.statusCode < 300 ? '' : r.body]).toEqual([method, url, true, '']);
    return (r.body ? r.json<{ data: T }>().data : undefined) as T;
  };
  return {
    call,
    create: (body: object = {}) => call<Chat>('POST', '/chats', body),
    change: (id: string, body: object) => call<Chat>('PATCH', `/chats/${id}`, body),
  };
}
/** The settings dialog saves every setting of the chat, not only the changed one. */
const all = (c: Chat) => ({ profile: c.profile, hostId: c.hostId, hostFallback: c.hostFallback, policyId: c.policyId, allowedDomains: c.allowedDomains, confirmRiskyActions: c.confirmRiskyActions, useSavedCards: c.useSavedCards, recordVideo: c.recordVideo, recordCalls: c.recordCalls });
const DEFAULTS = { profile: 'default', hostId: null, hostFallback: true, policyId: null, allowedDomains: [], confirmRiskyActions: true, useSavedCards: false, recordVideo: false, recordCalls: false };

it('video and call recording chosen in one chat are on in the next; off again is remembered too; another user is not affected', async () => {
  const [ana, ben] = [await user('ana'), await user('ben')];
  const first = await ana.create();
  expect(first).toMatchObject(DEFAULTS);
  await ana.change(first.id, { ...all(first), recordVideo: true, recordCalls: true });
  const second = await ana.create();
  expect(second).toMatchObject({ ...DEFAULTS, recordVideo: true, recordCalls: true });
  expect(await ben.create()).toMatchObject(DEFAULTS);

  await ana.change(second.id, { recordVideo: false });
  expect(await ana.create()).toMatchObject({ ...DEFAULTS, recordCalls: true });
  // The chats that were there did not change.
  expect(await ana.call<Chat>('GET', `/chats/${first.id}`)).toMatchObject({ recordVideo: true, recordCalls: true });
});

it('the machine, its fallback, the profile and the policy are remembered; back to the defaults is a choice too', async () => {
  const u = await user('machine');
  const chosen = { hostId: HOST, hostFallback: false, profile: 'work', policyId: 'builtin:thorough' };
  // Picked for a new chat, before it exists.
  await u.create(chosen);
  const next = await u.create();
  expect(next).toMatchObject({ ...DEFAULTS, ...chosen });
  await u.change(next.id, { policyId: null, hostId: null, hostFallback: true });
  expect(await u.create()).toMatchObject({ ...DEFAULTS, profile: 'work' });
});

it('sites, the question before a purchase and saved cards start fresh in every chat', async () => {
  const u = await user('limits');
  const c = await u.create();
  await u.change(c.id, { allowedDomains: ['shop.example.test'], confirmRiskyActions: false, useSavedCards: true, recordVideo: true });
  expect(await u.create()).toMatchObject({ ...DEFAULTS, recordVideo: true });
});

it('only what changed is remembered: saving an older chat keeps the newer choices, and a request\'s own value wins', async () => {
  const u = await user('changed');
  const old = await u.create();
  await u.change((await u.create()).id, { recordVideo: true });
  await u.change(old.id, { ...all(old), profile: 'work' });
  expect(await u.create()).toMatchObject({ recordVideo: true, profile: 'work' });
  expect(await u.create({ recordVideo: false })).toMatchObject({ recordVideo: false, profile: 'work' });
});

it('a machine or a policy that is gone does not stop a new chat; a fleet that does not answer keeps the machine', async () => {
  const u = await user('gone');
  const builtin = await u.call<{ spec: unknown }>('GET', '/agent-policies/builtin:economy');
  const policy = await u.call<{ id: string }>('POST', '/agent-policies', { name: 'Mine', spec: builtin.spec });
  await u.create({ hostId: HOST, hostFallback: false, policyId: policy.id });
  fleet.hosts = async () => {
    throw new Error('unreachable');
  };
  expect(await u.create()).toMatchObject({ hostId: HOST, hostFallback: false, policyId: policy.id });
  await u.call('DELETE', `/agent-policies/${policy.id}`);
  fleet.hosts = async () => [];
  expect(await u.create()).toMatchObject(DEFAULTS);
});

it('Record call audio on the Phone card: the last choice wins, wherever it was made', async () => {
  const u = await user('phone');
  await u.change((await u.create()).id, { recordCalls: true });
  await u.call('PUT', '/voice/settings', { recordCalls: true });
  await u.call('PUT', '/voice/settings', { recordCalls: false });
  expect(await u.create()).toMatchObject({ recordCalls: false });
  await u.change((await u.create()).id, { recordCalls: true });
  // Saving the card without touching the switch is no choice.
  await u.call('PUT', '/voice/settings', { recordCalls: false, language: 'es' });
  expect(await u.create()).toMatchObject({ recordCalls: true });
});

it('one saved field of the chat settings leaves the others alone', async () => {
  const u = await user('doc');
  await u.change((await u.create()).id, { recordVideo: true });
  const doc = await u.call<{ chat: unknown }>('PATCH', '/user-settings', { chat: { useSavedTasks: false } });
  expect(doc.chat).toEqual({ useSavedTasks: false, remembered: { recordVideo: true } });
});
