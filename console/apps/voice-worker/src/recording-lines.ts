// The fixed recording announcement (E64.19, #1522; the wording per language is E64.14's, #1517: keep the keys). When the owner switched
// call audio recording on, the worker says this line first, as the call's first agent turn, and only then starts recording. If it
// cannot say it, nothing is recorded.
import type { VoiceLanguage } from './contract';

export const RECORDING_LINE: Readonly<Record<VoiceLanguage, string>> = {
  en: 'Before we start: this call is recorded.',
  es: 'Antes de empezar: esta llamada se graba.',
};
