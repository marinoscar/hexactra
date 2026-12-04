// The run plan's settings (E60.2, #1334): the policy's `context.planning: off` takes the plan away (benchmarks), else the task's `always`
// (fixed in the run's snapshot) asks for a plan first; absent everywhere is on, the agent decides, and the run policy holds no field.
import { agentPolicySpecSchema } from '../src/policies/agent-policy.schema';
import { builtinPolicy, cloneSpec } from '../src/policies/builtin-policies';
import type { RunPolicySnapshot } from '../src/policies/policy-snapshot';
import { policySettingsOf } from '../src/benchmark/policy-settings';
import { policyPort } from '../src/runner/host/policy-port';

const balanced = builtinPolicy('builtin:balanced')!;
const snapshot = (planning?: 'on' | 'off', task?: 'always'): RunPolicySnapshot => {
  const spec = cloneSpec(balanced.spec);
  if (planning) spec.context.planning = planning;
  return { schemaVersion: 1, ref: balanced.id, name: balanced.name, version: balanced.version, builtin: true, source: 'system_default', spec, tiers: null, takenAt: '2026-12-04T00:00:00Z', ...(task ? { planning: task } : {}) };
};

describe('planning', () => {
  it('is absent from every built-in', () => {
    for (const key of ['economy', 'balanced', 'thorough', 'unlimited']) expect(builtinPolicy(`builtin:${key}`)!.spec.context.planning).toBeUndefined();
  });

  it('reaches the run policy: off from the policy wins, then the task\'s always, else nothing', () => {
    expect('planning' in policyPort(snapshot(), false).policy).toBe(false);
    expect('planning' in policyPort(snapshot('on'), false).policy).toBe(false);
    expect(policyPort(snapshot(undefined, 'always'), false).policy.planning).toBe('always');
    expect(policyPort(snapshot('on', 'always'), false).policy.planning).toBe('always');
    expect(policyPort(snapshot('off'), false).policy.planning).toBe('off');
    expect(policyPort(snapshot('off', 'always'), false).policy.planning).toBe('off');
  });

  it('accepts on and off in a policy, and refuses anything else', () => {
    const spec = cloneSpec(balanced.spec);
    for (const v of ['on', 'off']) expect(agentPolicySpecSchema.safeParse({ ...spec, context: { ...spec.context, planning: v } }).success).toBe(true);
    expect(agentPolicySpecSchema.safeParse({ ...spec, context: { ...spec.context, planning: 'always' } }).success).toBe(false);
  });

  it('a benchmark report names a policy with planning off', () => {
    expect(policySettingsOf(snapshot('off'))?.summary).toContain('no plan');
    expect(policySettingsOf(snapshot())?.summary).not.toContain('no plan');
  });
});
