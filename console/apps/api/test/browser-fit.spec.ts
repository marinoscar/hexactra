// Whether a model can drive a browser (E59.6, #1297): the facts, the capable model a stalled run moves to, and the run's policy port. The case
// is the owner's local-model run (runfda38e58): every tier pinned to one model averaging ~17 s per call, which looped for 38 minutes.
import { builtinPolicy, cloneSpec } from '../src/policies/builtin-policies';
import { browserFitOf, fitReasons, pickCapable, readBrowserFit, type CapableModel } from '../src/policies/browser-fit';
import type { ResolvedTier, ResolvedTiers } from '../src/policies/model-tiers.schema';
import type { RunPolicySnapshot } from '../src/policies/policy-snapshot';
import { policyPort } from '../src/runner/host/policy-port';

const tier = (model: string, extra: Partial<ResolvedTier> = {}): ResolvedTier => ({
  model,
  provider: model.split(':')[0]!,
  modelId: model.split(':')[1]!,
  modelSource: 'pin',
  borrowedFrom: null,
  reasoningEffort: null,
  effortSource: null,
  maxOutputTokens: null,
  maxOutputTokensSource: null,
  fallbackModel: null,
  fallbackProvider: null,
  fallbackSource: null,
  vision: true,
  tools: true,
  reasoning: false,
  usable: true,
  problem: null,
  ...extra,
});
const LOCAL = 'openai-compatible:qwen3.8-flash-next-iq4xs';
const allLocal: ResolvedTiers = { fast: tier(LOCAL), standard: tier(LOCAL), frontier: tier(LOCAL) };
const speeds = [{ model: LOCAL, slow: true }];
const spec = cloneSpec(builtinPolicy('builtin:balanced')!.spec);
const capable: CapableModel = { model: 'openai:gpt-big', provider: 'openai', modelId: 'gpt-big', reasoningEffort: 'medium', maxOutputTokens: 4000, source: 'deployment' };

describe('fitReasons', () => {
  it('names what a model lacks, and a slow average', () => {
    expect(fitReasons(tier('a:b'), [])).toEqual([]);
    expect(fitReasons(tier('a:b', { tools: false, vision: false }), [{ model: 'a:b', slow: true }])).toEqual(['no_tools', 'no_images', 'slow']);
    // A bare id matches a measured model on its model part.
    expect(fitReasons(tier('b', { provider: null, modelId: null }), [{ model: 'a:b', slow: true }])).toEqual(['slow']);
  });

  it('is unknown (null) without a model, or when nothing is known about it', () => {
    expect(fitReasons(tier('a:b', { model: null }), [])).toBeNull();
    expect(fitReasons(tier('a:b', { tools: null, vision: null }), [])).toBeNull();
  });
});

describe('browserFitOf: what the run snapshot keeps', () => {
  it("the owner's local run: every tier in range is slow, and the capable model is kept", () => {
    expect(browserFitOf(spec, allLocal, speeds, capable)).toEqual({ tiers: { standard: ['slow'], frontier: ['slow'] }, capable });
  });

  it('absent when every tier in range is fit or unknown: the run is exactly as before', () => {
    expect(browserFitOf(spec, allLocal, [], capable)).toBeNull();
    // Fast is out of the range of Balanced (standard to frontier): its model does not count.
    expect(browserFitOf(spec, { ...allLocal, fast: tier('x:y', { tools: false }) }, [], capable)).toBeNull();
  });

  it('never offers one of the policy unfit models as the capable one', () => {
    expect(browserFitOf(spec, allLocal, speeds, { ...capable, model: LOCAL })!.capable).toBeNull();
  });
});

describe('pickCapable: the deployment tiers first, then the owner own', () => {
  const catalogue = [
    { provider: 'openai-compatible', modelId: 'qwen3.8-flash-next-iq4xs', capabilities: ['tools', 'vision_input'] },
    { provider: 'openai', modelId: 'text-only', capabilities: ['tools'] },
    { provider: 'openai', modelId: 'gpt-big', capabilities: ['tools', 'vision_input', 'reasoning'] },
  ];

  it('skips a slow model, one without images, one not in the catalogue and an excluded one', () => {
    const picked = pickCapable(
      [
        { model: LOCAL, source: 'deployment' },
        { model: 'openai:text-only', source: 'deployment' },
        { model: 'gone:model', source: 'deployment' },
        { model: 'openai:gpt-big', reasoningEffort: 'medium', maxOutputTokens: 4000, source: 'user' },
      ],
      catalogue,
      speeds,
    );
    expect(picked).toEqual({ ...capable, source: 'user' });
    expect(pickCapable([{ model: 'openai:gpt-big', source: 'deployment' }], catalogue, [], new Set(['openai:gpt-big']))).toBeNull();
    expect(pickCapable([{ model: 'openai:gpt-big', source: 'deployment' }], null, [])).toBeNull();
  });
});

describe("the run's policy port", () => {
  const snapshot = (browserFit?: unknown): RunPolicySnapshot => ({ schemaVersion: 1, ref: 'x', name: 'Local AI', version: 4, builtin: false, source: 'task', spec, tiers: null, resolvedTiers: allLocal, takenAt: '2026-12-01T00:00:00Z', ...(browserFit ? { browserFit: browserFit as never } : {}) });

  it('answers fit and capable only when the snapshot noted an unfit model', () => {
    const port = policyPort(snapshot({ tiers: { standard: ['slow'], frontier: [] }, capable }), true);
    expect(port.routing.fit!('standard')).toBe(false);
    expect(port.routing.fit!('frontier')).toBe(true);
    expect(port.routing.fit!('fast')).toBeNull();
    expect(port.routing.capable!()).toEqual({ label: 'openai:gpt-big', params: { provider: 'openai', model: 'gpt-big', reasoning: { effort: 'medium' }, maxOutputTokens: 4000 } });
    const before = policyPort(snapshot(), true);
    expect('fit' in before.routing).toBe(false);
    expect('capable' in before.routing).toBe(false);
  });

  it('reads a damaged snapshot defensively', () => {
    expect(readBrowserFit({ tiers: { standard: ['slow', 'bogus'] }, capable: { model: 1 } })).toEqual({ tiers: { standard: ['slow'] }, capable: null });
    expect(readBrowserFit('nope')).toBeNull();
  });
});
