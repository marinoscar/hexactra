// E62.15 (#1412): the one rule that resolves a run's agent mode, over every combination of the administrator's switch, the key, the user's
// switch and default, the policy's setting (E62.16) and the run's override; the readers that feed it (tolerant of a sibling key, failing to Standard);
// and the kill switch, read fresh on every call.
import { AGENT_MODES, AgentModeService, POLICY_AGENT_MODES, resolveAgentMode, type AgentMode, type ResolvedAgentMode, type PolicyAgentMode } from '../src/decision-model/resolve-agent-mode';
import { DecisionKeyStatusService } from '../src/decision-model/decision-key-status';
import { readDecisionModelSystemSettings, readDecisionModelUserSettings, DECISION_MODEL_USER_SETTINGS } from '../src/decision-model/decision-model.settings';
import { DECISION_BACKENDS, decisionBackendOf } from '../src/decision-model/backends';
import { UnavailableDecisionBackendTester } from '../src/decision-model/decision-backend-tester';

const BOOLS = [false, true] as const;
const RUNS: (AgentMode | null)[] = [null, ...AGENT_MODES];
const POLICIES: (PolicyAgentMode | null)[] = [null, ...POLICY_AGENT_MODES];

/** The rule written out the long way, case by case, to check the function against. */
function expected(adminOn: boolean, key: boolean, userOn: boolean, userDefault: AgentMode, policy: PolicyAgentMode | null, run: AgentMode | null): ResolvedAgentMode {
  if (!adminOn) return { mode: 'standard', source: 'forced_standard', reason: 'admin_off' };
  if (!key) return { mode: 'standard', source: 'forced_standard', reason: 'no_key' };
  if (!userOn) return { mode: 'standard', source: 'forced_standard', reason: 'user_off' };
  if (run) return { mode: run, source: 'run' };
  if (policy === 'standard' || policy === 'decision_model' || policy === 'compare') return { mode: policy, source: 'policy' };
  return { mode: userDefault, source: 'user', reason: 'default' };
}

describe('resolveAgentMode', () => {
  const cases: [boolean, boolean, boolean, AgentMode, PolicyAgentMode | null, AgentMode | null][] = [];
  for (const a of BOOLS) for (const k of BOOLS) for (const u of BOOLS) for (const d of AGENT_MODES) for (const t of POLICIES) for (const r of RUNS) cases.push([a, k, u, d, t, r]);

  it('covers every combination (2 x 2 x 2 x 3 user defaults x 5 policy settings x 4 run overrides)', () => {
    expect(cases).toHaveLength(2 * 2 * 2 * 3 * 5 * 4);
  });

  it.each(cases)('admin %s, key %s, user %s, default %s, policy %s, run %s', (a, k, u, d, t, r) => {
    expect(resolveAgentMode({ admin: { enabled: a, keyPresent: k }, user: { enabled: u, defaultMode: d }, policy: t, run: r })).toEqual(expected(a, k, u, d, t, r));
  });

  const on = { admin: { enabled: true, keyPresent: true }, user: { enabled: true, defaultMode: 'compare' as AgentMode } };
  it('puts the run over the policy, the policy over the user default, and the user default under "Use my default"', () => {
    expect(resolveAgentMode({ ...on, policy: 'standard', run: 'decision_model' })).toEqual({ mode: 'decision_model', source: 'run' });
    expect(resolveAgentMode({ ...on, policy: 'decision_model', run: null })).toEqual({ mode: 'decision_model', source: 'policy' });
    expect(resolveAgentMode({ ...on, policy: 'default', run: null })).toEqual({ mode: 'compare', source: 'user', reason: 'default' });
    expect(resolveAgentMode({ ...on, policy: null, run: null })).toEqual({ mode: 'compare', source: 'user', reason: 'default' });
  });

  it('forces Standard in the order administrator, key, user, whatever the run asks', () => {
    expect(resolveAgentMode({ admin: { enabled: false, keyPresent: false }, user: { enabled: false, defaultMode: 'compare' }, policy: 'compare', run: 'compare' })).toEqual({ mode: 'standard', source: 'forced_standard', reason: 'admin_off' });
    expect(resolveAgentMode({ admin: { enabled: true, keyPresent: false }, user: { enabled: false, defaultMode: 'compare' }, policy: 'compare', run: 'compare' })).toEqual({ mode: 'standard', source: 'forced_standard', reason: 'no_key' });
    expect(resolveAgentMode({ admin: { enabled: true, keyPresent: true }, user: { enabled: false, defaultMode: 'compare' }, policy: 'compare', run: 'compare' })).toEqual({ mode: 'standard', source: 'forced_standard', reason: 'user_off' });
  });
});

describe('the settings readers', () => {
  it('defaults the administrator to off with OpenAI Decisions and its model, salvaging a malformed field', () => {
    // E62.6 (#1401): the Jev-format backend settings default to empty.
    const jev = { cloudflareAccountId: '', selfHostedBaseUrl: '', selfHostedPrivate: false };
    expect(readDecisionModelSystemSettings(undefined)).toEqual({ enabled: false, backend: 'openai', model: 'gpt-6-luna', ...jev });
    expect(readDecisionModelSystemSettings({ enabled: 'yes', backend: 'openai', model: 42 })).toEqual({ enabled: false, backend: 'openai', model: 'gpt-6-luna', ...jev });
    expect(readDecisionModelSystemSettings({ enabled: true })).toEqual({ enabled: true, backend: 'openai', model: 'gpt-6-luna', ...jev });
    expect(readDecisionModelSystemSettings({ cloudflareAccountId: 'nope', selfHostedPrivate: true })).toEqual({ enabled: false, backend: 'openai', model: 'gpt-6-luna', ...jev, selfHostedPrivate: true });
  });

  it("defaults the user to off and Standard, reads only its own keys and tolerates a sibling's", () => {
    expect(readDecisionModelUserSettings(undefined)).toEqual({ enabled: false, defaultMode: 'standard' });
    expect(readDecisionModelUserSettings({ decisionModel: { captureRounds: true, somethingLater: { x: 1 }, enabled: true } })).toEqual({ enabled: true, defaultMode: 'standard' });
    expect(readDecisionModelUserSettings({ decisionModel: { enabled: true, defaultMode: 'compare', captureRounds: 'garbage' } })).toEqual({ enabled: true, defaultMode: 'compare' });
    expect(readDecisionModelUserSettings({ decisionModel: { enabled: 'yes', defaultMode: 'turbo' } })).toEqual({ enabled: false, defaultMode: 'standard' });
    expect(readDecisionModelUserSettings({ decisionModel: [] })).toEqual({ enabled: false, defaultMode: 'standard' });
  });

  it("merges a write into the namespace without dropping a sibling, and keeps an unknown key through the stored schema", () => {
    const current = { captureRounds: true, later: 'kept', enabled: false };
    expect(DECISION_MODEL_USER_SETTINGS.merge(current, { enabled: true })).toEqual({ captureRounds: true, later: 'kept', enabled: true });
    expect(DECISION_MODEL_USER_SETTINGS.merge(current, { defaultMode: 'compare', enabled: undefined })).toEqual({ captureRounds: true, later: 'kept', enabled: false, defaultMode: 'compare' });
    expect(DECISION_MODEL_USER_SETTINGS.merge(current, undefined)).toBe(current);
    expect(DECISION_MODEL_USER_SETTINGS.merge(current, null)).toBeUndefined();
    expect(DECISION_MODEL_USER_SETTINGS.schema.parse({ enabled: true, later: 'kept' })).toEqual({ enabled: true, later: 'kept' });
  });
});

describe('the backend catalog and the default tester', () => {
  it('has OpenAI Decisions with its decision model, paid by the OpenAI key', () => {
    expect(DECISION_BACKENDS[0]).toMatchObject({ id: 'openai', label: 'OpenAI Decisions', defaultModel: 'gpt-6-luna', keyProvider: 'openai' });
    expect(DECISION_BACKENDS[0].models.map((m) => m.id)).toContain('gpt-6-luna');
    expect(decisionBackendOf('openai')?.label).toBe('OpenAI Decisions');
    expect(decisionBackendOf('https://evil.example.test/v1')).toBeNull();
  });

  it('answers not_available until an adapter binds the tester', async () => {
    await expect(new UnavailableDecisionBackendTester().test()).resolves.toEqual({ ok: false, code: 'not_available' });
  });
});

describe('AgentModeService', () => {
  function service(state: { system: unknown; user: unknown; source: 'org' | null | Error }) {
    const prisma = { userSettings: { findUnique: jest.fn(async () => ({ value: state.user })) } };
    const keys = new DecisionKeyStatusService();
    keys.source = { sourceForSystem: jest.fn(async () => { if (state.source instanceof Error) throw state.source; return state.source; }) } as never;
    const settings = { getNamespace: jest.fn(async () => state.system) };
    return { svc: new AgentModeService(prisma as never, keys, settings as never), settings };
  }

  it('isDecisionModelLive flips with the administrator switch, reading it fresh on every call', async () => {
    const state: { system: unknown; user: unknown; source: 'org' | null | Error } = { system: { enabled: true, backend: 'openai', model: 'gpt-6-luna' }, user: {}, source: 'org' };
    const { svc, settings } = service(state);
    expect(await svc.isDecisionModelLive()).toBe(true);
    state.system = { enabled: false, backend: 'openai', model: 'gpt-6-luna' };
    expect(await svc.isDecisionModelLive()).toBe(false);
    state.system = { enabled: true, backend: 'openai', model: 'gpt-6-luna' };
    expect(await svc.isDecisionModelLive({ orgId: 'org-1' })).toBe(true);
    expect(settings.getNamespace).toHaveBeenCalledTimes(3);
  });

  it('isDecisionModelLive is false with no key, with an unknown backend, and on any error', async () => {
    expect(await service({ system: { enabled: true, backend: 'openai', model: 'gpt-6-luna' }, user: {}, source: null }).svc.isDecisionModelLive()).toBe(false);
    expect(await service({ system: { enabled: true, backend: 'gone', model: 'x' }, user: {}, source: 'org' }).svc.isDecisionModelLive()).toBe(false);
    expect(await service({ system: { enabled: true, backend: 'openai', model: 'gpt-6-luna' }, user: {}, source: new Error('boom') }).svc.isDecisionModelLive()).toBe(false);
    const broken = service({ system: {}, user: {}, source: 'org' });
    broken.settings.getNamespace.mockRejectedValueOnce(new Error('db down'));
    expect(await broken.svc.isDecisionModelLive()).toBe(false);
  });

  it('resolveFor reads the switches and applies the rule', async () => {
    const on = { enabled: true, backend: 'openai', model: 'gpt-6-luna' };
    expect(await service({ system: on, user: { decisionModel: { enabled: true, defaultMode: 'decision_model', captureRounds: true } }, source: 'org' }).svc.resolveFor({ userId: 'u', policy: 'default', run: null })).toEqual({ mode: 'decision_model', source: 'user', reason: 'default' });
    expect(await service({ system: on, user: { decisionModel: { enabled: true } }, source: 'org' }).svc.resolveFor({ userId: 'u', policy: 'compare', run: 'standard' })).toEqual({ mode: 'standard', source: 'run' });
    expect(await service({ system: on, user: {}, source: 'org' }).svc.resolveFor({ userId: 'u', policy: 'compare', run: null })).toEqual({ mode: 'standard', source: 'forced_standard', reason: 'user_off' });
    expect(await service({ system: on, user: { decisionModel: { enabled: true } }, source: null }).svc.resolveFor({ userId: 'u', policy: 'compare', run: null })).toEqual({ mode: 'standard', source: 'forced_standard', reason: 'no_key' });
    expect(await service({ system: undefined, user: { decisionModel: { enabled: true } }, source: 'org' }).svc.resolveFor({ userId: 'u', policy: 'compare', run: 'compare' })).toEqual({ mode: 'standard', source: 'forced_standard', reason: 'admin_off' });
  });
});
