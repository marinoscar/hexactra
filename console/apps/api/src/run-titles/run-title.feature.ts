import type { AiFeatureDefinition } from '@marinoscar/platform-api/ai';

/** The run title writer's AI feature (E55.2, #1095). Stable id: never reuse it. */
export const RUN_TITLE_FEATURE_ID = 'run_title';

/**
 * Writes a short title for a run from its masked goal. It is not a browser-agent call (it is outside the model tiers and the
 * run's budget), drives nothing, and its answer is a label: no run reads it.
 */
export const RUN_TITLE_FEATURE: AiFeatureDefinition = {
  id: RUN_TITLE_FEATURE_ID,
  label: 'Titles: a short name for a run',
  group: 'Hexactra',
  needs: ['responses'],
  inputModalities: ['text'],
  providers: null,
};
