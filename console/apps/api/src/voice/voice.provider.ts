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
}

/** A DEFAULT estimate in USD per minute, dated in a comment where it is set; the administrator overrides it. Never shown as a fact. */
export type EstimatedCostPerMinuteUsd = number | null;
