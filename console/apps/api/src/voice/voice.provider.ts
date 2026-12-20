// What every voice provider shares, whatever its kind (E64.4, #1507; epic E64 #1503, decision record `docs/decisions/voice-calls.md`).
//
// A provider is one file under `<kind>/providers/<id>.provider.ts` (`telephony/`, `voice-model/`, `engine/`), listed on one line in
// `voice.registry.ts`. A provider file imports its kind's interface, this file, the errors, the events and the shared kits; never
// another provider, the runner or Prisma (`test/architecture/voice-providers.spec.ts`).
import type { DiagnosticStage } from '../diagnostics/diagnostic-report';
import type { VoiceAuth, VoiceCredentialKind } from './voice.auth';

export type { DiagnosticStage };

export interface VoiceProviderCommon {
  /** Permanent: `telnyx`. Matches `VOICE_PROVIDER_ID_PATTERN`; unique within its kind. */
  readonly id: string;
  /** What people see: `Telnyx`. */
  readonly label: string;
  /** What it authenticates with. A secret is stored as the service credential `voice.<kind>_<id>`. */
  readonly credential: VoiceCredentialKind;
  /** The hosts it calls, for the egress list. Never empty. */
  readonly hosts: readonly string[];
  /**
   * Its own diagnostic stages (for example `credential`, `network`, `number`): codes, counts and timings only (the shape of
   * `diagnosticStageSchema`), never a key, a number, a provider's message or an address. Never throws for an answer of the provider:
   * a failure is a stage.
   */
  diagnose(auth: VoiceAuth, signal: AbortSignal): Promise<DiagnosticStage[]>;
  /** Every code `diagnose` can return; each has a remedy in `packages/shared/diagnostics.json` (a test checks). */
  readonly diagnosticCodes?: readonly string[];
  /**
   * Its non-secret settings, as the administrator's Voice page shows them and the settings route validates them (E64.15, #1518): each
   * is stored at `voice.<kind>.<id>.<name>` and read back through `VoiceSettingsReader`. A provider adds a setting here and nowhere
   * else. Never a key: a secret is a service credential.
   */
  readonly settingFields?: readonly VoiceSettingField[];
  /**
   * The label and help of its key field on the administrator's Voice page (#1589), when the key is not the provider's own API key (the
   * LiveKit engine's key is the voice worker's shared key). Absent: "The deployment's <label> API key".
   */
  readonly keyLabel?: string;
  readonly keyHelp?: string;
}

/** One non-secret setting of a provider (Telnyx's caller number, OpenAI's model and voice, LiveKit's address). */
export interface VoiceSettingField {
  /** The key under `voice.<kind>.<id>.`: lower camel case (`callerNumber`). Permanent once stored. */
  readonly name: string;
  /** What the page shows: "Caller number". */
  readonly label: string;
  /** One line under the field: what to put there. Never a value. */
  readonly help: string;
  /** A whole value must match it (a string is trimmed first). */
  readonly pattern: RegExp;
  readonly maxLength: number;
  /** The provider cannot place a call without it (the page marks it; saving it empty is allowed, Test says what is missing). */
  readonly required: boolean;
  /** An example shown in the empty field. */
  readonly placeholder?: string;
}

/** A DEFAULT estimate in USD per minute, dated in a comment where it is set; the administrator overrides it. Never shown as a fact. */
export type EstimatedCostPerMinuteUsd = number | null;
