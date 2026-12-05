import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { CLI_NAME } from '@app/shared';

import {
  PLATFORM_CORE_DIR,
  applyAndroidCheckout,
  cloneOfThisCli,
  missingDependenciesMessage,
  noCheckoutMessage,
  type AndroidCheckoutContext,
} from './android-checkout.js';

// =============================================================================
// `hexactra android setup`: check and install everything the Android build needs
// =============================================================================
//
// The build needs four things, and until now a person met them one failure at a
// time: the console's `node_modules` (the platform's Android library), a JDK,
// the Android SDK pieces, and a keystore. `setup` checks all of them in order,
// prints the plan, and runs what can be run:
//
//   node          Node 24 (checked, never installed: a version manager's job)
//   dependencies  `npm ci` in the console, when the platform library is missing
//   jdk           JDK 17+: installed with apt-get on Debian/Ubuntu, advice elsewhere
//   sdk           the platform's own `android doctor --fix` (idempotent)
//   check         `android doctor`, for the final report
//
// The keystore is a signing identity, never created for the person: the closing
// line names `android keystore init`.
// =============================================================================

export const REQUIRED_NODE_MAJOR = 24;
export const REQUIRED_JDK_MAJOR = 17;

export type SetupStepId = 'node' | 'dependencies' | 'jdk' | 'sdk' | 'check';
/** `done`: nothing to do. `todo`: runs. `manual`: only advice, the person acts. */
export type SetupStepState = 'done' | 'todo' | 'manual';

export interface SetupCommand {
  file: string;
  args: string[];
  cwd?: string | undefined;
}

export interface SetupStep {
  id: SetupStepId;
  title: string;
  state: SetupStepState;
  /** What is found, or what to do for a manual step. */
  note: string;
  command?: SetupCommand | undefined;
  /** The command needs `sudo`: a terminal can ask for a password, the TUI cannot. */
  sudo?: boolean | undefined;
  /** A failure of this step stops the setup (the check at the end only reports). */
  blocking: boolean;
  /**
   * When the command exits non-zero, decide by this instead: `doctor --fix` exits non-zero
   * for any failed check, a missing keystore included, though the SDK it installed is complete.
   */
  recheck?: { command: SetupCommand; passes: (stdout: string) => boolean } | undefined;
}

/** The doctor checks the SDK step is responsible for. */
const SDK_CHECK_IDS = ['sdk', 'cmdline-tools', 'platform', 'build-tools', 'licenses'];

/** Whether `android doctor --json` reports every SDK check as passing. */
export function sdkChecksPass(stdout: string): boolean {
  const start = stdout.indexOf('{');
  if (start < 0) return false;
  try {
    const report = JSON.parse(stdout.slice(start)) as { checks?: { id: string; status: string }[] };
    const checks = report.checks ?? [];
    return SDK_CHECK_IDS.every((id) => checks.find((check) => check.id === id)?.status === 'pass');
  } catch {
    return false;
  }
}

export interface SetupContext extends AndroidCheckoutContext {
  /** The running CLI as a command: how the setup calls `android doctor`. */
  self?: { file: string; args: string[] } | undefined;
  nodeVersion?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  isRoot?: boolean | undefined;
  /** Runs a command and returns its exit code and output; seam for tests. */
  probe?: ((file: string, args: string[]) => { status: number | null; output: string }) | undefined;
}

export interface SetupPlan {
  /** Set when there is no checkout: nothing else can be planned. */
  problem?: string | undefined;
  root?: string | undefined;
  steps: SetupStep[];
}

const defaultProbe: NonNullable<SetupContext['probe']> = (file, args) => {
  const result = spawnSync(file, args, { encoding: 'utf8' });
  return { status: result.error ? null : result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
};

/** `17` from `openjdk version "17.0.9"`, `8` from `"1.8.0_392"`; `undefined` when no version is found. */
export function parseJavaMajor(output: string): number | undefined {
  const match = /version "(\d+)(?:\.(\d+))?/.exec(output);
  if (!match) return undefined;
  const first = Number(match[1]);
  return first === 1 && match[2] !== undefined ? Number(match[2]) : first;
}

function selfCommand(ctx: SetupContext): { file: string; args: string[] } {
  return ctx.self ?? { file: process.execPath, args: process.argv[1] ? [process.argv[1]] : [] };
}

function nodeStep(ctx: SetupContext): SetupStep {
  const version = ctx.nodeVersion ?? process.versions.node;
  const major = Number(version.split('.')[0]);
  return major >= REQUIRED_NODE_MAJOR
    ? { id: 'node', title: `Node ${REQUIRED_NODE_MAJOR}`, state: 'done', note: `Node ${version}`, blocking: false }
    : {
        id: 'node',
        title: `Node ${REQUIRED_NODE_MAJOR}`,
        state: 'manual',
        note: `Node ${version} is older than the console's ${REQUIRED_NODE_MAJOR}. Install it (for example \`nvm install ${REQUIRED_NODE_MAJOR}\`) and run this again.`,
        blocking: false,
      };
}

function jdkStep(ctx: SetupContext): SetupStep {
  const probe = ctx.probe ?? defaultProbe;
  const found = probe('java', ['-version']);
  const major = found.status === 0 ? parseJavaMajor(found.output) : undefined;
  const title = `JDK ${REQUIRED_JDK_MAJOR}+`;
  if (major !== undefined && major >= REQUIRED_JDK_MAJOR) return { id: 'jdk', title, state: 'done', note: `JDK ${major}`, blocking: true };

  const what = major === undefined ? 'No JDK found' : `JDK ${major} is older than ${REQUIRED_JDK_MAJOR}`;
  const platform = ctx.platform ?? process.platform;
  const apt = platform === 'linux' && probe('apt-get', ['--version']).status === 0;
  if (apt) {
    const root = ctx.isRoot ?? process.getuid?.() === 0;
    const install = ['apt-get', 'install', '-y', `openjdk-${REQUIRED_JDK_MAJOR}-jdk`];
    return {
      id: 'jdk',
      title,
      state: 'todo',
      note: `${what}: installing openjdk-${REQUIRED_JDK_MAJOR}-jdk with apt-get${root ? '' : ' (asks for your sudo password)'}.`,
      command: root ? { file: install[0]!, args: install.slice(1) } : { file: 'sudo', args: install },
      sudo: !root,
      blocking: true,
    };
  }
  const advice = platform === 'darwin' ? `\`brew install openjdk@${REQUIRED_JDK_MAJOR}\`` : `your package manager's OpenJDK ${REQUIRED_JDK_MAJOR} (or newer) package`;
  return { id: 'jdk', title, state: 'manual', note: `${what}. Install ${advice}, then run this again.`, blocking: true };
}

/** What the setup would do in this checkout; runs nothing but read-only probes. */
export function planAndroidSetup(ctx: SetupContext = {}): SetupPlan {
  const checkout = applyAndroidCheckout(ctx);
  if (checkout.root === undefined) {
    return { problem: noCheckoutMessage(checkout, ctx.cwd ?? process.cwd(), cloneOfThisCli(ctx)), steps: [] };
  }
  const root = checkout.root;
  const self = selfCommand(ctx);
  const missing = missingDependenciesMessage(root, ctx);
  const steps: SetupStep[] = [
    nodeStep(ctx),
    missing === undefined
      ? { id: 'dependencies', title: 'Console dependencies', state: 'done', note: join(root, PLATFORM_CORE_DIR), blocking: true }
      : {
          id: 'dependencies',
          title: 'Console dependencies',
          state: 'todo',
          note: `The platform's Android library is not installed: running \`npm ci\` in ${root}.`,
          command: { file: 'npm', args: ['ci'], cwd: root },
          blocking: true,
        },
    jdkStep(ctx),
    {
      id: 'sdk',
      title: 'Android SDK',
      state: 'todo',
      note: 'Installing what is missing: command-line tools, licences, platform and build-tools (nothing when they are there).',
      command: { file: self.file, args: [...self.args, 'android', 'doctor', '--fix'], cwd: root },
      blocking: true,
      recheck: { command: { file: self.file, args: [...self.args, 'android', 'doctor', '--json'], cwd: root }, passes: sdkChecksPass },
    },
    {
      id: 'check',
      title: 'Final check',
      state: 'todo',
      note: 'Running `android doctor` to show what is left.',
      command: { file: self.file, args: [...self.args, 'android', 'doctor'], cwd: root },
      blocking: false,
    },
  ];
  return { root, steps };
}

const MARK: Record<SetupStepState, string> = { done: '✓', todo: '•', manual: '!' };

/** The plan as text: one line per step, then its note. */
export function formatSetupPlan(plan: SetupPlan): string {
  if (plan.problem !== undefined) return `${plan.problem}\n`;
  const lines = [`Android setup for ${plan.root}`, ''];
  for (const step of plan.steps) {
    lines.push(`  ${MARK[step.state]} ${step.title}: ${step.note}`);
    if (step.state === 'todo' && step.command) lines.push(`      ${[step.command.file, ...step.command.args].join(' ')}`);
  }
  return `${lines.join('\n')}\n`;
}

export interface SetupRunOptions {
  dryRun?: boolean | undefined;
  /** Receives every output line; without it the command inherits the terminal (a sudo prompt works). */
  onLine?: ((line: string) => void) | undefined;
  /** Whether `sudo` can run without asking (cached credentials); the TUI cannot answer a prompt. */
  sudoWithoutPassword?: boolean | undefined;
  run?: ((command: SetupCommand, onLine?: (line: string) => void) => Promise<number>) | undefined;
  /** Runs a command and returns its stdout (for a recheck). */
  capture?: ((command: SetupCommand) => Promise<string>) | undefined;
}

export interface SetupStepResult {
  id: SetupStepId;
  outcome: 'done' | 'ran' | 'failed' | 'manual' | 'skipped';
  /** Why a step failed or was skipped. */
  detail?: string | undefined;
}

export interface SetupResult {
  ok: boolean;
  steps: SetupStepResult[];
}

const defaultRun: NonNullable<SetupRunOptions['run']> = (command, onLine) =>
  new Promise((resolve) => {
    const child = spawn(command.file, command.args, { cwd: command.cwd, stdio: onLine ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
    if (onLine) {
      for (const stream of [child.stdout, child.stderr]) {
        let pending = '';
        stream?.setEncoding('utf8');
        stream?.on('data', (chunk: string) => {
          const parts = (pending + chunk).split(/\r?\n/);
          pending = parts.pop() ?? '';
          for (const part of parts) if (part.trim() !== '') onLine(part);
        });
        stream?.on('end', () => pending.trim() !== '' && onLine(pending));
      }
    }
    child.on('error', () => resolve(127));
    child.on('close', (code) => resolve(code ?? 1));
  });

const defaultCapture: NonNullable<SetupRunOptions['capture']> = async (command) =>
  spawnSync(command.file, command.args, { cwd: command.cwd, encoding: 'utf8' }).stdout ?? '';

/** Whether `sudo` is usable without a password prompt. */
export function sudoWithoutPassword(probe: NonNullable<SetupContext['probe']> = defaultProbe): boolean {
  return probe('sudo', ['-n', 'true']).status === 0;
}

/**
 * Run the plan in order. A blocking step that is manual, or that fails, stops
 * the setup and names the step; the final check only reports. A `sudo` step the
 * caller cannot answer is not run: it says to use the terminal command.
 */
export async function runAndroidSetup(plan: SetupPlan, options: SetupRunOptions = {}): Promise<SetupResult> {
  const run = options.run ?? defaultRun;
  const results: SetupStepResult[] = [];
  let stopped: string | undefined;
  for (const step of plan.steps) {
    if (stopped !== undefined) {
      results.push({ id: step.id, outcome: 'skipped', detail: stopped });
      continue;
    }
    if (step.state === 'done') {
      results.push({ id: step.id, outcome: 'done' });
      continue;
    }
    if (step.state === 'manual' || step.command === undefined) {
      results.push({ id: step.id, outcome: 'manual', detail: step.note });
      if (step.blocking) stopped = `${step.title} needs you first`;
      continue;
    }
    if (options.dryRun === true) {
      results.push({ id: step.id, outcome: 'skipped', detail: 'dry run' });
      continue;
    }
    if (step.sudo === true && options.onLine !== undefined && options.sudoWithoutPassword !== true) {
      results.push({ id: step.id, outcome: 'manual', detail: `Needs your sudo password: run \`${CLI_NAME} android setup\` in a terminal.` });
      stopped = `${step.title} needs a terminal`;
      continue;
    }
    options.onLine?.(`$ ${[step.command.file, ...step.command.args].join(' ')}`);
    const code = await run(step.command, options.onLine);
    if (code === 0) {
      results.push({ id: step.id, outcome: 'ran' });
    } else if (step.recheck !== undefined && step.recheck.passes(await (options.capture ?? defaultCapture)(step.recheck.command))) {
      // The checks this step owns pass; the non-zero exit was another check (a keystore not made yet).
      results.push({ id: step.id, outcome: 'ran', detail: `complete (doctor exited with ${code} for a check outside this step)` });
    } else if (!step.blocking) {
      // The final check reports what is left; its exit code is not a failure of the setup.
      results.push({ id: step.id, outcome: 'ran', detail: 'reported items to fix above' });
    } else {
      results.push({ id: step.id, outcome: 'failed', detail: `exited with code ${code}` });
      stopped = `${step.title} failed`;
    }
  }
  const blocking = (id: SetupStepId) => plan.steps.find((s) => s.id === id)?.blocking === true;
  const ok = results.every((r) => !((r.outcome === 'failed' || r.outcome === 'manual') && blocking(r.id)));
  return { ok, steps: results };
}

/** The line after a run: what happened, and the keystore reminder. */
export function formatSetupResult(plan: SetupPlan, result: SetupResult): string {
  const lines: string[] = [''];
  for (const r of result.steps) {
    const title = plan.steps.find((s) => s.id === r.id)?.title ?? r.id;
    const mark = r.outcome === 'failed' || r.outcome === 'manual' ? '✗' : r.outcome === 'skipped' ? '–' : '✓';
    lines.push(`  ${mark} ${title}${r.detail ? `: ${r.detail}` : ''}`);
  }
  lines.push('');
  lines.push(
    result.ok
      ? `Ready. Next, once: \`${CLI_NAME} android keystore init\`, then \`${CLI_NAME} android release --bump patch --notes "..."\`.`
      : `Not ready yet: fix the step above, then run \`${CLI_NAME} android setup\` again.`,
  );
  return `${lines.join('\n')}\n`;
}
