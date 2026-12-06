// What a benchmark's trials can attempt on the node and the deployment they run on (#1159). The agent can download and upload files
// (`AGENT_CAPABILITIES`); a file challenge also needs agent files switched on with storage, and a node whose agent and extension know the
// file actions. A challenge that cannot be attempted for one of those reasons is reported `unsupported` with the reason, never run and
// never failed, exactly like a capability the agent lacks.
//
// Two places decide it:
//   - at the start (`BenchmarksService.start`): the store's switch, and the chosen node's reported version when the benchmark names one;
//   - at grading (`BenchmarkGrader`): a trial whose file tool was answered "the node needs an update" (`node_outdated` steps, the fabric's
//     `unsupported` action) is `unsupported`, not `fail`, because the node, not the agent, could not do it.
import type { FabricHost } from '../fabric/fabric.client';
import { AGENT_CAPABILITIES, missingCapabilities } from './suite/registry';
import { isInputCheck, type Capability, type Challenge, type Check } from './suite/types';

/** The capabilities that need agent files and a node that moves files. */
export const FILE_CAPABILITIES: readonly Capability[] = ['file_download', 'file_upload'];

/**
 * The oldest node agent that may know the file actions. A node that reports an older version cannot move files; a newer one may still
 * lack them (the version was not bumped with them), which the grader catches from the node's own answer.
 */
export const FILES_MIN_NODE_VERSION = '0.2.0';

/** The check an unsupported trial keeps, and its detail sentences. */
export const CAPABILITY_CHECK = 'capability';
export const NODE_NEEDS_UPDATE = 'The node needs an update (hexactra agent update): its agent or extension cannot move files.';
export const FILES_OFF_REASON = 'Agent files are switched off, or the deployment has no storage: the challenge needs them.';

/** What the capabilities are derived from. `host`: the benchmark's chosen node as the fabric reports it; absent when the fabric picks. */
export interface CapabilityFacts {
  filesAvailable: boolean;
  host?: Pick<FabricHost, 'version'> | null;
}

const parse = (v: string): number[] | null => {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null;
};

/** Whether a reported node version is older than `min`. An unreadable version is not taken as old: the grader still catches an old node. */
export function versionBefore(version: string | null | undefined, min: string = FILES_MIN_NODE_VERSION): boolean {
  const a = parse(version ?? '');
  const b = parse(min)!;
  if (!a) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

/** The capabilities a trial has here, and why each missing file capability is missing. */
export function trialCapabilities(f: CapabilityFacts): { has: ReadonlySet<Capability>; reason: string | null } {
  const reason = !f.filesAvailable ? FILES_OFF_REASON : f.host && versionBefore(f.host.version) ? NODE_NEEDS_UPDATE : null;
  const has = new Set<Capability>([...AGENT_CAPABILITIES].filter((c) => reason === null || !FILE_CAPABILITIES.includes(c)));
  return { has, reason };
}

/**
 * Why a challenge cannot be attempted here, or null when it can: the capabilities it misses and the sentence that says why. A capability
 * the agent itself lacks names it; a file capability lost to the deployment or the node gives that reason.
 */
export function unsupportedBecause(challenge: Pick<Challenge, 'requires'>, f: CapabilityFacts): { missing: Capability[]; check: Check } | null {
  const { has, reason } = trialCapabilities(f);
  const missing = missingCapabilities(challenge, has);
  if (missing.length === 0) return null;
  const agentLacks = missing.filter((c) => !AGENT_CAPABILITIES.has(c));
  const detail = agentLacks.length > 0 || !reason ? `The agent cannot ${agentLacks.concat(missing).filter((c, i, a) => a.indexOf(c) === i).join(', ')} yet.` : reason;
  return { missing, check: { name: CAPABILITY_CHECK, pass: false, detail } };
}

/**
 * E61.7 (#1392): the node types a sign-in and clicks after it with its own keyboard and mouse (E59.13, `os_signin.rs`), not through the
 * browser's debugger. Only an unattended node does, on its own desktop: the fabric reports it as `mode: unattended` with `desktop: true`.
 * A benchmark that names no node (the fabric picks one) cannot know it, so it has no `os_input`.
 */
export const OS_INPUT_CAPABILITY = 'os_input';
export const osInputOf = (host: Pick<FabricHost, 'mode' | 'desktop'> | null | undefined): boolean => host?.mode === 'unattended' && host.desktop === true;
export const OS_INPUT_MISSING = "Not checked: this benchmark's node cannot type with its own keyboard and mouse (only an unattended node, on its own desktop, can).";

/** The checks as recorded: without `os_input`, every `input:` check is `unsupported`, neither passed nor failed (E61.7). */
export function gateInputChecks(checks: readonly Check[], osInput: boolean): Check[] {
  if (osInput) return [...checks];
  return checks.map((c) => (isInputCheck(c) ? { name: c.name, pass: true, unsupported: true, detail: OS_INPUT_MISSING } : c));
}

/** Whether a challenge needs the node to move files. */
export const needsFiles = (challenge: Pick<Challenge, 'requires'>): boolean => (challenge.requires ?? []).some((c) => FILE_CAPABILITIES.includes(c));

/** A run step's summary that says the node could not do a file action (`node_outdated: ...`, the files package's fixed step text). */
export const isNodeOutdatedStep = (summary: string | null | undefined): boolean => /^node_outdated\b/.test(summary ?? '');
