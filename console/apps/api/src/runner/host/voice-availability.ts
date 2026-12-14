// Whether a run gets the phone (E64.10, #1513; epic E64 #1503): the phone half of the one rule (E50.17, #987). A tool that is set up and
// switched on is always available: the phone is set up when the administrator switched voice on with a valid combination of providers
// (`VoiceSettingsService`: `voice.enabled` and `combination`), and switched on by the owner's Phone switch. Then every run and chat's run of
// the owner is offered `phone_call`. Nothing else turns it on or off: not a task, a chat, a task parameter, a model or a page.
//
// Two exceptions, each a line of the table below:
//   - a benchmark trial (E56.1): a measurement, isolated from the owner's account; it is never offered a call;
//   - the run of a hosted AI app: only while that app's `allowCalls` limit is on. E64.21 (#1524) adds the limit; until then no app has it,
//     so an app's run is never offered a call.
//
// Decided once, at the run's first advance, and written onto the policy snapshot (`voice`), so a switch flipped mid-run never changes what
// that run is offered (the cached prompt prefix holds); the port then refuses the call with `NOT_CONFIGURED`. Absent from the snapshot: off,
// and the run is byte-identical to a run before the phone (`test/runner-characterisation.db.spec.ts`).
// The twin of `runWeb` and `runFiles`; guarded by `test/tools-always-available.db.spec.ts` and `test/benchmark-isolation.db.spec.ts`.
import type { RunPolicySnapshot, SnapshotAppLimits } from '../../policies/policy-snapshot';
import type { HostDeps, RunVoiceDeps } from './deps';
import { benchmarkIsolated, type LimitedRun } from './run-limits';

/** The facts the rule reads, each as it is now. */
export interface VoiceAvailabilityInputs {
  /** The administrator's `voice.enabled`. */
  deploymentOn: boolean;
  /** A combination of providers is chosen and valid against the providers this console has. */
  providersConfigured: boolean;
  /** The owner's Phone switch. */
  userOn: boolean;
  /** A benchmark trial (`benchmarkIsolated`). */
  isolated: boolean;
  /** The AI app that started the run: its owner's `allowCalls` limit (E64.21). Null: no app started it. */
  appAllows: boolean | null;
}

/** The rule, as a table (`test/voice-host.spec.ts` has a row per line). */
export function voiceAvailability(i: VoiceAvailabilityInputs): boolean {
  return i.deploymentOn && i.providersConfigured && i.userOn && !i.isolated && i.appAllows !== false;
}

/**
 * An app's `allowCalls` limit (E64.21, #1524), read defensively: on only when the stored limits say so. Until E64.21 adds the field, no
 * app's limits have it, so an app's run is never offered a call. Null: no app started the run.
 */
export function appAllowsCalls(appLimits: SnapshotAppLimits | null | undefined): boolean | null {
  if (!appLimits) return null;
  return (appLimits as SnapshotAppLimits & { allowCalls?: unknown }).allowCalls === true;
}

/** What the snapshot keeps (`policy_snapshot.voice`); absent on a run without the phone. */
export interface SnapshotVoice {
  on: true;
}

/** The snapshot's voice field, read defensively: off when absent or malformed. */
export function readSnapshotVoice(snapshot: Pick<RunPolicySnapshot, 'voice'> | null | undefined): SnapshotVoice | null {
  const v = snapshot?.voice as Partial<SnapshotVoice> | null | undefined;
  return v && v.on === true ? { on: true } : null;
}

/** Whether the owner can place calls now, outside a run (the MCP capability sentence, `bindPhoneCallsCheck`). Never throws: false on a failed read. */
export async function phoneOnFor(d: Pick<HostDeps, 'voice' | 'log'>, userId: string, appLimits: SnapshotAppLimits | null): Promise<boolean> {
  const v = d.voice;
  if (!v) return false;
  try {
    const appAllows = appAllowsCalls(appLimits);
    // An app without the limit: nothing is read.
    if (appAllows === false) return false;
    const s = await v.settings.system();
    const providersConfigured = v.settings.combinationValid(s);
    const userOn = s.enabled && providersConfigured ? (await v.settings.userSettings(userId)).enabled : false;
    return voiceAvailability({ deploymentOn: s.enabled, providersConfigured, userOn, isolated: false, appAllows });
  } catch (e) {
    d.log.warn(`voice availability could not be read (${e instanceof Error ? e.name : 'error'}): off`);
    return false;
  }
}

/** Whether the owner's run gets the phone now. Null: off (and nothing is written to the snapshot). A failed read is off: the phone never fails a run. */
export async function runVoice(d: Pick<HostDeps, 'voice' | 'log'>, run: { userId: string } & Pick<LimitedRun, 'trigger' | 'context'>, appLimits: SnapshotAppLimits | null): Promise<SnapshotVoice | null> {
  if (!d.voice) return null;
  // A benchmark trial is never offered a call, and nothing of the owner's voice settings is read for it.
  if (benchmarkIsolated(run)) return null;
  return (await phoneOnFor(d, run.userId, appLimits)) ? { on: true } : null;
}

/** The phone's collaborators when the voice module is mounted (all four), else none. */
export function voiceDepsOf(settings?: RunVoiceDeps['settings'], registry?: RunVoiceDeps['registry'], credentials?: RunVoiceDeps['credentials'], calls?: RunVoiceDeps['calls']): RunVoiceDeps | undefined {
  return settings && registry && credentials && calls ? { settings, registry, credentials, calls } : undefined;
}

/**
 * The check the MCP capability sentence reads (`bindPhoneCallsCheck`, E64.20): the same rule as a run's. Through an AI app (a client id) it
 * is off until E64.21 (#1524) adds the app's `allowCalls` limit and its read here; a personal access token or a session has no app limits.
 */
export function phoneCallsCheck(d: Pick<HostDeps, 'voice' | 'log'>): (userId: string, orgId: string | null, clientId: string | null) => Promise<boolean> {
  return (userId, _orgId, clientId) => (clientId ? Promise.resolve(false) : phoneOnFor(d, userId, null));
}
