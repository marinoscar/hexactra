// The context the voice tool is written against (E64.5): the harness context with `ext.voice`. A host that offers the phone adds `voice` to its
// own `ext` (E64.10); a host that does not leaves it out, and `phone_call` is not offered.
import type { HarnessMemory, RunContext } from '@marinoscar/hexactra-agent';
import type { CallLanguage } from './brief';
import type { VoicePort } from './ports';

export type ContactNumberVerdict = { kind: 'named' } | { kind: 'ask'; choices: string[] } | { kind: 'unnamed' } | { kind: 'none' };

export interface VoiceExt {
  /** The phone is set up and switched on for this run's owner (and not a benchmark trial). False: `phone_call` is not offered. */
  enabled: boolean;
  /** The bound voice service. Null: `phone_call` is not offered. */
  port: VoicePort | null;
  /**
   * The numbers the owner gave, in E.164 (`extractGivenNumbers` over the goal, the task's values and the owner's messages; E64.10). Only
   * these are dialled, and a number `contactNumber` allows. Entries that are not E.164 are normalised by the gate.
   */
  givenNumbers: ReadonlySet<string>;
  /**
   * Whether a number the owner did not write may be dialled because it belongs to a contact the owner's own text names (E64.40, owner decision
   * 2026-12-22). The host decides from the owner's contacts, which it reads itself, and the owner's text; never from the model's words.
   * `ask`: somebody else or another number fits too. Absent: no contacts, so only `givenNumbers` are dialled.
   */
  contactNumber?: (e164: string) => Promise<ContactNumberVerdict>;
  /** The task's allowed numbers (opt-in). Empty: any number the owner gave. Not empty: the number must also be in this list. */
  allowedNumbers: readonly string[];
  /** The owner's free-text instructions for the phone agent (the task's override, else the owner's, else the shipped text). */
  instructions: string;
  /**
   * The instructions per call language (E64.14), when the host has them: the owner's own text for both when they wrote one, else the shipped
   * text of each language. A call uses its language's entry over `instructions`. Absent: `instructions` for every call.
   */
  instructionsByLanguage?: Readonly<Partial<Record<CallLanguage, string>>>;
  limits: { maxMinutes: number; maxHoldMinutes: number };
  defaults: { language: CallLanguage; onOutOfBrief: 'transfer' | 'call_back'; voicemail: 'hang_up' | 'leave_message'; record: boolean };
  /** The labels of saved secrets the worker may send as keypad tones (E64.11). Labels only: never a value. */
  secretLabels: readonly string[];
  /**
   * The kind of secret a brief's goal or fact holds (`BRIEF_SECRET_KINDS`), or null (E64.47, #1648). Never the text. A phone number, an email,
   * an address or a reference number is not a secret: a call needs them. Absent: the run's mask, stricter (it also refuses those).
   */
  secretIn?: (text: string) => string | null;
  /**
   * The keyed hash a run remembers a number by (E64.24, #1576): the unknown-outcome rule compares numbers by it, and it is what an intent
   * step's gate target and a redial question hold, never the number. The host binds the call row's own hash (`callNumberHash`). Absent: the
   * masked number, stricter (two numbers with the same last 4 digits count as one).
   */
  numberKey?: (e164: string) => string;
}

export interface VoiceHostExt {
  voice?: VoiceExt | null;
}

export type VoiceContext = RunContext<HarnessMemory, VoiceHostExt>;

/** The limits a host uses when it has none of its own (epic E64: 30 minutes a call, 20 on hold). */
export const DEFAULT_VOICE_LIMITS: VoiceExt['limits'] = { maxMinutes: 30, maxHoldMinutes: 20 };

/** The defaults a host uses when the owner set none. */
export const DEFAULT_VOICE_DEFAULTS: VoiceExt['defaults'] = { language: 'en', onOutOfBrief: 'transfer', voicemail: 'hang_up', record: false };
