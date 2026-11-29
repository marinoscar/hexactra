// The owner's secrets provider and agent-use switch are audited (#1180) against a real database: the platform's
// `PATCH /api/user-settings` writes them, and the namespace's `onWrite` hook adds one audit row per change, in the same
// transaction. What this proves: choosing the built-in store or Vault writes `secrets.provider.changed` with from/to; the
// agent-use switch writes `secrets.agent_use.changed`; a write that changes neither (the same value again, the default for new
// tasks, "Never for this site") writes none; the rows hold names and booleans only.
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../src/main';
import { PrismaService } from '../src/prisma/prisma.service';
import { SECRETS_SETTINGS_AUDIT, secretsUserSettingsAudit } from '../src/secrets/secrets.settings';

let app: NestFastifyApplication;
let prisma: PrismaService;
const stamp = `${Date.now()}`;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  prisma = app.get(PrismaService);
});
afterAll(async () => {
  await app?.close();
});

async function login(email: string): Promise<{ userId: string; token: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/test/login', payload: { email, role: 'contributor' } });
  const token = new URL(String(res.headers.location)).searchParams.get('token')!;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
  return { userId: me.json<{ data: { id: string } }>().data.id, token };
}

const patch = (token: string, secrets: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: '/api/user-settings', headers: { authorization: `Bearer ${token}` }, payload: { secrets } });

const audited = (userId: string) =>
  prisma.auditEvent.findMany({ where: { actorUserId: userId, action: { in: Object.values(SECRETS_SETTINGS_AUDIT) } }, orderBy: { createdAt: 'asc' }, select: { action: true, meta: true, targetType: true, targetId: true } });

describe('the owner\'s secrets settings are audited (#1180)', () => {
  it('a provider choice and the agent-use switch each write one row; a write that changes neither writes none', async () => {
    const { userId, token } = await login(`secrets-audit-${stamp}@example.test`);
    expect((await patch(token, { agentUse: { enabled: true } })).statusCode).toBe(200);
    expect((await patch(token, { provider: 'builtin' })).statusCode).toBe(200);
    // The same value again, the default for new tasks and a "Never" site: nothing.
    expect((await patch(token, { provider: 'builtin' })).statusCode).toBe(200);
    expect((await patch(token, { defaultUseSavedLogins: true })).statusCode).toBe(200);
    expect((await patch(token, { neverSaveLoginSites: ['example.com'] })).statusCode).toBe(200);
    expect((await patch(token, { provider: 'vault', agentUse: { enabled: false } })).statusCode).toBe(200);

    expect(await audited(userId)).toEqual([
      { action: 'secrets.agent_use.changed', meta: { enabled: true }, targetType: 'user', targetId: userId },
      { action: 'secrets.provider.changed', meta: { from: 'vault', to: 'builtin' }, targetType: 'user', targetId: userId },
      { action: 'secrets.provider.changed', meta: { from: 'builtin', to: 'vault' }, targetType: 'user', targetId: userId },
      { action: 'secrets.agent_use.changed', meta: { enabled: false }, targetType: 'user', targetId: userId },
    ]);
    // Another owner's writes are theirs alone.
    const other = await login(`secrets-audit-other-${stamp}@example.test`);
    expect(await audited(other.userId)).toEqual([]);
  });

  it('reads stored defaults as absent: no provider is Vault, no switch is off', () => {
    expect(secretsUserSettingsAudit(undefined, undefined)).toEqual([]);
    expect(secretsUserSettingsAudit(undefined, { agentUse: { enabled: false } })).toEqual([]);
    expect(secretsUserSettingsAudit({ agentUse: { enabled: true }, provider: 'builtin' }, undefined)).toEqual([
      { action: 'secrets.provider.changed', meta: { from: 'builtin', to: 'vault' } },
      { action: 'secrets.agent_use.changed', meta: { enabled: false } },
    ]);
  });
});
