import type { AiFeatureDefinition } from '@marinoscar/platform-api/ai';

/** The pre-flight's model ping (E59.3, #1294). Stable id: never reuse it. */
export const TASK_PREFLIGHT_FEATURE_ID = 'task_preflight';

/**
 * Ten minutes before a scheduled run, one short call to the policy's start model checks it answers (cached an hour per owner and
 * model). It is not a browser-agent call: outside the model tiers and any run's budget; its answer is read for nothing but success.
 */
export const TASK_PREFLIGHT_FEATURE: AiFeatureDefinition = {
  id: TASK_PREFLIGHT_FEATURE_ID,
  label: 'Pre-flight: a test call before a scheduled run',
  group: 'Hexactra',
  needs: ['responses'],
  inputModalities: ['text'],
  providers: null,
};
