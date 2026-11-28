// The element identification setting (E55, #1105): `context.elements` is optional; `inspector` reaches the run's policy, `basic` and absent
// leave it out (every built-in, every policy written before), and anything else is refused.
import { agentPolicySpecSchema } from '../src/policies/agent-policy.schema';
import { builtinPolicy, cloneSpec } from '../src/policies/builtin-policies';
import type { RunPolicySnapshot } from '../src/policies/policy-snapshot';
import { policyPort } from '../src/runner/host/policy-port';

const balanced = builtinPolicy('builtin:balanced')!;
const snapshot = (elements?: 'basic' | 'inspector'): RunPolicySnapshot => {
  const spec = cloneSpec(balanced.spec);
  if (elements) spec.context.elements = elements;
  else delete spec.context.elements;
  return { schemaVersion: 1, ref: balanced.id, name: balanced.name, version: balanced.version, builtin: true, source: 'system_default', spec, tiers: null, takenAt: '2026-11-28T00:00:00Z' };
};

describe('context.elements', () => {
  it('is absent from every built-in', () => {
    for (const key of ['economy', 'balanced', 'thorough', 'unlimited']) expect(builtinPolicy(`builtin:${key}`)!.spec.context.elements).toBeUndefined();
  });

  it('reaches the run policy only as inspector', () => {
    expect(policyPort(snapshot('inspector'), false).policy.elements).toBe('inspector');
    expect('elements' in policyPort(snapshot('basic'), false).policy).toBe(false);
    expect('elements' in policyPort(snapshot(), false).policy).toBe(false);
  });

  it('accepts basic and inspector, and refuses anything else', () => {
    const spec = cloneSpec(balanced.spec);
    expect(agentPolicySpecSchema.safeParse({ ...spec, context: { ...spec.context, elements: 'inspector' } }).success).toBe(true);
    expect(agentPolicySpecSchema.safeParse({ ...spec, context: { ...spec.context, elements: 'basic' } }).success).toBe(true);
    expect(agentPolicySpecSchema.safeParse({ ...spec, context: { ...spec.context, elements: 'xray' } }).success).toBe(false);
  });
});
