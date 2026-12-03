// E59.3 (#1294): the pre-flight's checks that read other services (the saved logins, the model and its ping), with fakes.
import { AiError } from '@marinoscar/platform-api/ai';
import { AiService } from '@marinoscar/platform-api/ai';

import { ModelTiersService } from '../src/policies/model-tiers.service';
import { BuiltinSecretsProvider } from '../src/secrets/builtin/store.provider';
import { SecretsPolicyService } from '../src/secrets/secrets-policy.service';
import { PreflightService } from '../src/schedules/preflight.service';

const FIRING = new Date('2026-12-03T09:00:00Z');
const schedule = { id: 's1', userId: 'u1', taskId: 't1', nextRunAt: FIRING, policyRef: null, task: { id: 't1', name: 'Marriott keep-alive', goal: 'Keep my Marriott session active: https://www.marriott.com/loyalty', hostId: null, hostFallback: true, needsBrowser: 'never', policyRef: null } };

function make(opts: { provider?: 'vault' | 'builtin'; vault?: string; logins?: number; usable?: boolean; ping?: () => Promise<unknown>; usedSaved?: boolean }) {
  const stored: Record<string, unknown>[] = [];
  const notified: unknown[] = [];
  const prisma = {
    run: { findMany: async () => [{ id: 'r1', usedSavedLogins: opts.usedSaved ? [{ provider: 'vault', itemName: 'Marriott', origin: 'https://www.marriott.com', at: FIRING.toISOString() }] : null }] },
    runStep: { findMany: async () => [] },
    question: { findMany: async () => [{ runId: 'r1' }] },
    secretsConnection: { findFirst: async () => (opts.vault ? { status: opts.vault } : null) },
    schedulePreflight: { findUnique: async () => null, upsert: async (a: { create: Record<string, unknown> }) => void stored.push(a.create), updateMany: async () => ({ count: 1 }) },
  };
  const ping = jest.fn(opts.ping ?? (async () => ({ outputText: 'OK' })));
  const deps = new Map<unknown, unknown>([
    [SecretsPolicyService, { providerOf: async () => ({ provider: opts.provider ?? 'builtin', byDefault: true }) }],
    [BuiltinSecretsProvider, { lookup: async () => Array.from({ length: opts.logins ?? 0 }, () => ({ name: 'x' })) }],
    [ModelTiersService, { effective: async () => ({ policy: { id: 'p', name: 'Default', startTier: 'standard', maxTier: 'standard' }, tiers: { standard: { usable: opts.usable ?? true, provider: 'openai', modelId: 'gpt-x', problem: opts.usable === false ? 'No model for the standard tier.' : null } } }) }],
    [AiService, { forUser: () => ({ respond: ping }) }],
  ]);
  const modules = { get: (t: unknown) => deps.get(t) ?? null };
  const service = new PreflightService(prisma as never, { preflightFailed: async (_u: string, e: unknown) => void notified.push(e) } as never, modules as never);
  return { service, stored, notified, ping };
}

describe('pre-flight: saved logins', () => {
  it('the built-in store has no login for the site the last run signed into: one problem, the owner told once', async () => {
    const t = make({ logins: 0 });
    const r = await t.service.check(schedule, null, new Date(FIRING.getTime() - 9 * 60_000));
    expect(r.items).toEqual([expect.objectContaining({ check: 'saved_login', code: 'NO_SAVED_LOGIN', text: expect.stringContaining('marriott.com') })]);
    expect(r.status).toBe('attention');
    expect(t.notified).toEqual([expect.objectContaining({ scheduleId: 's1', fixLink: '/secrets', problems: 1 })]);
  });

  it('a saved login in the store: ready, nobody told', async () => {
    const t = make({ logins: 1 });
    const r = await t.service.check(schedule, null);
    expect(r).toMatchObject({ status: 'ready', items: [] });
    expect(r.checked).toEqual(expect.arrayContaining(['saved_login', 'model']));
    expect(t.notified).toEqual([]);
  });

  it('Vault: not connected is a problem; connected, the last run must have used a saved login', async () => {
    expect((await make({ provider: 'vault', vault: 'needs_reconnect' }).service.check(schedule, null)).items.map((i) => i.code)).toEqual(['SECRETS_PROVIDER']);
    expect((await make({ provider: 'vault', vault: 'connected' }).service.check(schedule, null)).items.map((i) => i.code)).toEqual(['NO_SAVED_LOGIN']);
    expect((await make({ provider: 'vault', vault: 'connected', usedSaved: true }).service.check(schedule, null)).items).toEqual([]);
  });
});

describe('pre-flight: the model', () => {
  it('an unusable start model is a problem, and is not pinged', async () => {
    const t = make({ logins: 1, usable: false });
    const r = await t.service.check(schedule, null);
    expect(r.items).toEqual([{ check: 'model', code: 'MODEL_UNUSABLE', text: 'No model for the standard tier.', fix: { label: 'Open Model tiers', link: '/settings/agent-model-tiers' } }]);
    expect(t.ping).not.toHaveBeenCalled();
  });

  it('a model that does not answer the ping is a problem; the answer is cached', async () => {
    const t = make({ logins: 1, ping: async () => Promise.reject(new AiError('PROVIDER_UNAVAILABLE' as never, 'down')) });
    const first = await t.service.check(schedule, null);
    expect(first.items).toEqual([expect.objectContaining({ code: 'MODEL_UNREACHABLE', text: expect.stringContaining('openai:gpt-x') })]);
    await t.service.check(schedule, null);
    expect(t.ping).toHaveBeenCalledTimes(1);
  });

  it('a check that throws is left out; it never fails the pre-flight', async () => {
    const t = make({ logins: 1 });
    (t as unknown as { service: { dep: unknown } }).service.dep = () => {
      throw new Error('boom');
    };
    const r = await t.service.check(schedule, null);
    expect(r).toMatchObject({ status: 'ready', items: [], checked: [] });
  });
});
