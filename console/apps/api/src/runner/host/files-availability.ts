// Whether a run gets the file tools (E57.12, #1146): the files half of the one rule (E50.17, #987). A tool that is set up and switched on is
// always available: agent files are set up when the deployment has storage (the storage slice), and switched on while the administrator's
// `files.enabled` is on (it is by default). Then every run and chat of the owner is offered the file tools. Nothing else turns them on or
// off: not a task, a chat, a task parameter, a model, a page or a file. Availability is not approval: a send or a change through a
// connection still asks, and a website upload is gated like a click (#1150). The run of a hosted AI app gets them only while the owner's
// `allowFiles` limit for that app is on (on by default, E57.24 #1158): the store is owner-wide, so that switch is how an owner keeps an app's
// runs away from the files of their other runs.
//
// Decided once, at the run's first advance, and written onto the policy snapshot (`files`), so a switch flipped mid-run never changes what
// that run is offered (the cached prompt prefix holds); the store then refuses each call with `FILES_OFF`. Absent from the snapshot: off,
// and the run is byte-identical to a run before agent files (`test/runner-characterisation.db.spec.ts`).
// The twin of `runWeb` and `runConnections`; guarded by `test/tools-always-available.db.spec.ts`.
//
// A benchmark trial (E56, #1121) is offered the file tools too (#1159), but in its own scope (`fileOwnerOf`): it sees only the files of
// that trial (the challenge's fixtures and what it stored itself), never the owner's, and the owner's runs and Files page never see a
// trial's file. The trial's files are deleted when the trial ends (`AgentFilesService.removeTrial`, called by the benchmark's grader, and
// swept by the retention job). `benchmarkIsolated` decides the scope: there is no second switch. The opt-in "Use what this account learned"
// (E56.2) never includes files.
import type { FileOwner } from '../../agent-files/agent-files.service';
import type { RunPolicySnapshot, SnapshotAppLimits } from '../../policies/policy-snapshot';
import type { HostDeps } from './deps';
import { benchmarkIsolated, type LimitedRun } from './run-limits';

/** The facts the rule reads, each as it is now. */
export interface FilesAvailabilityInputs {
  /** `files.enabled` is on and the deployment has storage (`AgentFilesService.available()`). */
  storeOn: boolean;
  /** The AI app that started the run: its owner's `allowFiles` limit. Null or absent: no app started it. */
  appAllows?: boolean | null;
}

/**
 * The rule, as a table (`test/files-host.spec.ts` has a row per line). A benchmark trial is not a line of its own: it gets the tools like
 * any run, in the trial's own scope (`fileOwnerOf`).
 */
export function filesAvailability(i: FilesAvailabilityInputs): boolean {
  return i.storeOn && i.appAllows !== false;
}

/** What the snapshot keeps (`policy_snapshot.files`); absent on a run without the file tools. */
export interface SnapshotFiles {
  on: true;
}

/** The snapshot's files field, read defensively: off when absent or malformed. */
export function readSnapshotFiles(snapshot: Pick<RunPolicySnapshot, 'files'> | null | undefined): SnapshotFiles | null {
  const f = snapshot?.files as Partial<SnapshotFiles> | null | undefined;
  return f && f.on === true ? { on: true } : null;
}

/** Whether the owner's run gets the file tools now. Null: off (and nothing is written to the snapshot). A failed read is off: files never fail a run. */
export async function runFiles(d: Pick<HostDeps, 'agentFiles' | 'log'>, run: Pick<LimitedRun, 'trigger'>, appLimits: Pick<SnapshotAppLimits, 'allowFiles'> | null = null): Promise<SnapshotFiles | null> {
  // `run` is read for nothing else: a trial is on like any run, and scoped by `fileOwnerOf`. `files.enabled` is the deployment's switch.
  void run;
  if (!d.agentFiles) return null;
  try {
    // An app whose owner switched its files off: nothing is read, nothing is offered.
    if (appLimits && appLimits.allowFiles === false) return null;
    return filesAvailability({ storeOn: await d.agentFiles.available(), appAllows: appLimits ? appLimits.allowFiles : null }) ? { on: true } : null;
  } catch (e) {
    d.log.warn(`run: agent files availability could not be read (${e instanceof Error ? e.name : 'error'}): off for this run`);
    return null;
  }
}

/**
 * Whose files a run reads and writes: its owner's, or, for a benchmark trial, the trial's own scope, which never sees the owner's files and
 * which the owner's scope never sees (#1135, #1159). The ONE place that decides it: the store port, the download port and the run-end
 * drain all take the owner from here.
 */
export function fileOwnerOf(run: { userId: string } & Pick<LimitedRun, 'trigger' | 'context'>): FileOwner {
  if (!benchmarkIsolated(run)) return { userId: run.userId };
  const entry = run.context && typeof run.context === 'object' ? (run.context as { benchmark?: { trialId?: unknown } }).benchmark : null;
  const trialId = entry && typeof entry.trialId === 'string' && entry.trialId ? entry.trialId : null;
  // A trial whose id cannot be read gets a scope nothing else has, never the owner's.
  return { userId: run.userId, trialId: trialId ?? 'unreadable-trial' };
}
