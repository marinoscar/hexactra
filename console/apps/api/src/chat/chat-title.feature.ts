import type { AiFeatureDefinition } from '@marinoscar/platform-api/ai';

/** The chat title writer's AI feature (E55.3, #1096). Stable id: never reuse it. */
export const CHAT_TITLE_FEATURE_ID = 'chat_title';

/** Writes a short title for a chat from its masked first message. It answers nothing in the chat and starts nothing: its answer is a label. */
export const CHAT_TITLE_FEATURE: AiFeatureDefinition = {
  id: CHAT_TITLE_FEATURE_ID,
  label: 'Titles: a short name for a chat',
  group: 'Hexactra',
  needs: ['responses'],
  inputModalities: ['text'],
  providers: null,
};
