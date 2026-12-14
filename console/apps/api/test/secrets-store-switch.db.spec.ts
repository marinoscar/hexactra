// The built-in store is switched on and off in Administration → Saved logins for everyone (#711), never by an environment variable. With a key
// configured and no on/off variable, it is mounted but not offered until the administrator turns `secrets.store.enabled` on,
// which takes effect without a restart; turning it off again keeps the owner's choice and data but stops using the store.
import './support/secrets-store-key-only-env';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { SecretsPolicyService } from '../src/secrets/secrets-policy.service';
import { storeKeyId, StoreKeyRing } from '../src/secrets/builtin/store.keys';
import { RunSecretsService } from '../src/secrets/run-secrets.service';
import { OwnerStoreCheck } from '../src/secrets/secrets.doctor';

const stamp = `${Date.now()}`;
let app: NestFastifyApplication;
let policy: SecretsPolicyService;
let skew = 0;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  policy = app.get(SecretsPolicyService, { strict: false });
});
afterAll(async () => {
  // Leave the deployment as other specs expect it: the switch never set (the store specs that use the deprecated variable rely on it).
  await app?.get(PrismaService).$executeRawUnsafe(`UPDATE system_settings SET value = value #- '{secrets,store}'`);
  await app?.get(PrismaService).$executeRawUnsafe(`UPDATE system_settings SET value = value #- '{secrets,agentUse}'`);
  await app?.close();
});

async function login(name: string, role: 'contributor' | 'admin'): Promise<{ token: string; userId: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email: `switch-${name}-${stamp}@example.test`, role } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { token, userId: me.json<{ data: { id: string } }>().data.id };
}
const call = (method: 'GET' | 'PATCH' | 'PUT', url: string, token: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${token}`, ...headers }, ...(payload !== undefined ? { payload: payload as object } : {}) });

async function setSwitch(admin: string, enabled: boolean, patch: Record<string, unknown> = { store: { enabled } }) {
  const doc = (await call('GET', '/system-settings', admin)).json<{ data: { version: number } }>().data;
  const res = await call('PATCH', '/system-settings', admin, { secrets: patch }, { 'if-match': String(doc.version) });
  expect(res.statusCode).toBe(200);
  // The policy caches the settings a few seconds: move its clock past that each time, as time would.
  skew += 60_000;
  const now = Date.now() + skew;
  policy.clock = () => now;
}

describe('the built-in store switch (#711)', () => {
  it('is mounted by its key, offered only once the administrator switches it on, without a restart, and stops when switched off', async () => {
    const admin = await login('admin', 'admin');
    const owner = await login('owner', 'contributor');

    // Mounted (a key), not offered: the owner's status route answers 404, the administrator sees why.
    expect((await call('GET', '/secrets/store/status', owner.token)).statusCode).toBe(404);
    const state = (await call('GET', '/secrets/store/state', admin.token)).json<{ data: Record<string, unknown> }>().data;
    expect(state).toEqual({ keyConfigured: true, mounted: true, enabled: false, keyId: StoreKeyRing.fromEnv().current.id, legacyEnv: false });
    expect(state.keyId).toBe(storeKeyId(Buffer.from(process.env.SECRETS_STORE_KEY!, 'base64')));
    // The owner cannot read it, and nothing in it is a key.
    expect((await call('GET', '/secrets/store/state', owner.token)).statusCode).toBe(403);
    expect(JSON.stringify(state)).not.toContain(process.env.SECRETS_STORE_KEY!);

    // The owner chose the store earlier: while it is off, their provider is the Vault path (nothing goes through the store).
    expect((await call('PATCH', '/user-settings', owner.token, { secrets: { provider: 'builtin' } })).statusCode).toBeLessThan(300);
    expect(await policy.activeProvider(owner.userId)).toBe('vault');
    expect((await call('GET', '/secrets/status', owner.token)).json<{ data: { active: { provider: string } } }>().data.active.provider).toBe('vault');

    // On in the admin panel: offered at once.
    await setSwitch(admin.token, true);
    expect((await call('GET', '/secrets/store/state', admin.token)).json<{ data: { enabled: boolean } }>().data.enabled).toBe(true);
    const status = await call('GET', '/secrets/store/status', owner.token);
    expect(status.statusCode).toBe(200);
    expect(status.json<{ data: { provider: string } }>().data.provider).toBe('builtin');
    expect(await policy.activeProvider(owner.userId)).toBe('builtin');
    // The status the web reads (E58.7, #1218): the built-in store is the active provider and ready with no Vault configured, and it
    // holds logins only (no identity, no cards), so the task form's saved-logins switch is enabled.
    const secrets = (await call('GET', '/secrets/status', owner.token)).json<{ data: { active: unknown; providers: { vault: { status: string } } } }>().data;
    expect(secrets.active).toEqual({ provider: 'builtin', ready: true, identity: false, cards: false });
    expect(secrets.providers.vault.status).toBe('not_configured');

    // Off again: the owner's choice is kept, the store is not used.
    await setSwitch(admin.token, false);
    expect((await call('GET', '/secrets/store/status', owner.token)).statusCode).toBe(404);
    expect(await policy.activeProvider(owner.userId)).toBe('vault');
    // The Vault path again, not connected: not ready, so the switch says "Connect a secrets provider first."
    expect((await call('GET', '/secrets/status', owner.token)).json<{ data: { active: unknown } }>().data.active).toEqual({ provider: 'vault', ready: false, identity: false, cards: false });
  });
});

describe('the built-in store by default (E58.19, #1251)', () => {
  it('is the provider of an owner who never chose and has no Vault, so the first sign-in can be saved; a Vault or a choice wins', async () => {
    const admin = await login('admin2', 'admin');
    const fresh = await login('fresh', 'contributor');
    const withVault = await login('withvault', 'contributor');
    const choseVault = await login('chosevault', 'contributor');
    const prisma = app.get(PrismaService);
    const secrets = app.get(RunSecretsService, { strict: false });
    const doctor = app.get(OwnerStoreCheck, { strict: false });
    await prisma.secretsConnection.create({ data: { userId: withVault.userId, provider: 'vault', status: 'connected', scopes: ['vault:items_read'] } });
    expect((await call('PATCH', '/user-settings', choseVault.token, { secrets: { provider: 'vault' } })).statusCode).toBeLessThan(300);

    // The store not offered: everyone is on the Vault path.
    await setSwitch(admin.token, false);
    await setSwitch(admin.token, true, { agentUse: { enabled: true } });
    expect(await policy.providerOf(fresh.userId)).toEqual({ provider: 'vault', byDefault: true });
    expect(await secrets.saveLoginSupported(fresh.userId)).toBe(false);
    const off = await doctor.run();
    expect(off.status).toBe('warn');
    expect((off.data as { withoutStore: number }).withoutStore).toBeGreaterThanOrEqual(2);

    // Offered: the owner with no Vault has the store, with no choice, and the sign-in card offers "Save this sign-in".
    await setSwitch(admin.token, true);
    expect(await policy.providerOf(fresh.userId)).toEqual({ provider: 'builtin', byDefault: true });
    expect((await call('GET', '/secrets/store/status', fresh.token)).json<{ data: unknown }>().data).toEqual({ enabled: true, provider: 'builtin', byDefault: true, logins: 0, openToAgent: 0 });
    expect((await call('GET', '/secrets/status', fresh.token)).json<{ data: { active: unknown } }>().data.active).toEqual({ provider: 'builtin', ready: true, identity: false, cards: false });
    expect(await secrets.saveWhyNot(fresh.userId)).toBeNull();
    expect(await secrets.saveLoginSupported(fresh.userId)).toBe(true);
    // Nothing was written for the owner: it is a default, not a choice.
    expect(((await prisma.userSettings.findUnique({ where: { userId: fresh.userId } }))?.value as { secrets?: unknown } | undefined)?.secrets).toBeUndefined();

    // A connected Vault stays the provider; an explicit choice of Vault is kept (and stored).
    expect(await policy.providerOf(withVault.userId)).toEqual({ provider: 'vault', byDefault: true });
    expect(await policy.providerOf(choseVault.userId)).toEqual({ provider: 'vault', byDefault: false });
    expect((await call('GET', '/secrets/store/status', choseVault.token)).json<{ data: { byDefault: boolean } }>().data.byDefault).toBe(false);

    // The Doctor counts users with no ready store: the one who chose Vault and has none. Counts only.
    const on = await doctor.run();
    expect(on.status).toBe('warn');
    expect(on.data).toMatchObject({ storeOffered: true, agentUseEnabled: true });
    expect((on.data as { withoutStore: number }).withoutStore).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(on)).not.toContain(choseVault.userId);
    expect(JSON.stringify(on)).not.toContain('chosevault');

    // Saved logins off for the deployment: nobody needs a store.
    await setSwitch(admin.token, true, { agentUse: { enabled: false } });
    expect((await doctor.run()).status).toBe('pass');
  });
});
