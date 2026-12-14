// A voice model provider (E64.4, #1507; epic E64 #1503): the model that hears and speaks on the call (OpenAI first, E64.8). It does
// not connect itself: it tells the call engine which model, voice and language to open a session with (`sessionConfig`), and checks
// its own set-up (`diagnose`). Do not trust a model name in an issue: the provider file reads the current documentation (epic, §2).
//
// One file per provider under `voice-model/providers/`, one line in `voice.registry.ts`. Throws nothing but `VoiceError`.
import type { VoiceAuth } from '../voice.auth';
import type { EstimatedCostPerMinuteUsd, VoiceProviderCommon } from '../voice.provider';
import type { InCallToolDefinition } from './in-call-tools';

/** The languages of the first release (owner's requirement). */
export const VOICE_LANGUAGES = ['en', 'es'] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

/** `speech_to_speech` hears and speaks directly; `chained` is speech-to-text, a text model and text-to-speech. */
export type VoiceModelKind = 'speech_to_speech' | 'chained';

export interface VoiceSessionRequest {
  language: VoiceLanguage;
  auth: VoiceAuth;
  /**
   * The in-call tools the engine gives the model (E64.8, #1511): a subset of the fixed list `IN_CALL_TOOLS`. Absent: the whole list.
   * A provider refuses a tool outside the fixed list (`NOT_CONFIGURED`, reason `unknown_tool`).
   */
  tools?: readonly InCallToolDefinition[];
}

/** Who decides that the other party finished speaking, and whether they may interrupt the model (E64.8, #1511). */
export interface VoiceTurnDetection {
  /** `model`: the model itself; `server_vad`: the provider's silence detector; `semantic_vad`: the provider's meaning-based detector. */
  mode: 'model' | 'server_vad' | 'semantic_vad';
  /** The other party may talk over the model (barge-in). */
  interruptions: boolean;
  /** For `server_vad`: the silence that ends a turn, in ms; null otherwise. */
  silenceMs: number | null;
}

/** What the engine opens a session with. DATA ONLY: no secret, no function, no instructions (the brief carries them). */
export interface VoiceSessionConfig {
  /** The provider's id (`openai`). */
  provider: string;
  kind: VoiceModelKind;
  /** The model id the provider's documentation names today. */
  model: string;
  /** The provider's voice name, or null for its default. */
  voice: string | null;
  language: VoiceLanguage;
  /** Turn-taking (E64.8). Absent: the engine's default. */
  turnDetection?: VoiceTurnDetection;
  /** The in-call tool definitions the model is given, in the order given (E64.8). Absent: none. */
  tools?: readonly InCallToolDefinition[];
  /** Provider-specific, non-secret settings the engine passes through (for example the API surface). Plain values only. */
  options?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface VoiceModelProvider extends VoiceProviderCommon {
  readonly kind: VoiceModelKind;
  /** The languages it can hold a call in; at least one. */
  readonly languages: readonly VoiceLanguage[];
  readonly credential: 'api_key' | 'ai_service';
  /** USD per minute of a call, an estimate (time on hold included). */
  readonly estimatedCostPerMinuteUsd: EstimatedCostPerMinuteUsd;
  /**
   * The session for one call. Throws (or rejects with) `VoiceError` (`NOT_CONFIGURED` without a usable credential or for a language it
   * lacks). A provider that reads its settings answers asynchronously (E64.8); the caller always awaits.
   */
  sessionConfig(req: VoiceSessionRequest): VoiceSessionConfig | Promise<VoiceSessionConfig>;
}
