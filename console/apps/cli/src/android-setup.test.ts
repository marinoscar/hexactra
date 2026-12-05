import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCli } from '@marinoscar/platform-cli';
import { resetCliForTests } from '@marinoscar/platform-cli/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { PLATFORM_CORE_DIR } from './android-checkout.js';
import { APP_CLI_OPTIONS } from './app.js';
import { androidSetupAction } from './android-setup.command.js';
import {
  formatSetupPlan,
  formatSetupResult,
  parseJavaMajor,
  sdkChecksPass,
  planAndroidSetup,
  runAndroidSetup,
  type SetupCommand,
  type SetupContext,
} from './android-setup.js';

resetCliForTests();
createCli(APP_CLI_OPTIONS);

let tree: string;
let consoleDir: string;

function clone(installed: boolean): void {
  mkdirSync(join(consoleDir, 'apps', 'android'), { recursive: true });
  if (installed) {
    mkdirSync(join(consoleDir, PLATFORM_CORE_DIR), { recursive: true });
    writeFileSync(join(consoleDir, PLATFORM_CORE_DIR, 'build.gradle.kts'), '');
  }
}

const javaOutput = (major: string) => ({ status: 0, output: `openjdk version "${major}" 2024-01-16` });
const noJava = { status: null, output: '' };

function ctx(over: Partial<SetupContext> & { java?: { status: number | null; output: string }; apt?: boolean } = {}): SetupContext {
  const { java = javaOutput('17.0.9'), apt = true, ...rest } = over;
  return {
    cwd: consoleDir,
    env: {},
    nodeVersion: '24.1.0',
    platform: 'linux',
    isRoot: false,
    self: { file: '/usr/bin/node', args: ['/clone/cli.js'] },
    probe: (file) => (file === 'java' ? java : file === 'apt-get' ? { status: apt ? 0 : null, output: '' } : { status: 0, output: '' }),
    ...rest,
  };
}

beforeEach(() => {
  tree = mkdtempSync(join(tmpdir(), 'hexactra-android-setup-'));
  consoleDir = join(tree, 'hexactra', 'console');
});
afterEach(() => rmSync(tree, { recursive: true, force: true }));

describe('parsing the JDK version', () => {
  it('reads new and old version strings', () => {
    expect(parseJavaMajor('openjdk version "17.0.9" 2023')).toBe(17);
    expect(parseJavaMajor('java version "1.8.0_392"')).toBe(8);
    expect(parseJavaMajor('openjdk version "21" 2023')).toBe(21);
    expect(parseJavaMajor('command not found')).toBeUndefined();
  });
});

describe('planning the Android setup', () => {
  it('has nothing to install in a ready machine', () => {
    clone(true);
    const plan = planAndroidSetup(ctx());
    expect(plan.steps.map((s) => [s.id, s.state])).toEqual([
      ['node', 'done'],
      ['dependencies', 'done'],
      ['jdk', 'done'],
      ['sdk', 'todo'],
      ['check', 'todo'],
    ]);
    expect(plan.steps.find((s) => s.id === 'sdk')?.command?.args).toEqual(['/clone/cli.js', 'android', 'doctor', '--fix']);
  });

  it('plans npm ci in the console when the platform library is missing', () => {
    clone(false);
    const step = planAndroidSetup(ctx()).steps.find((s) => s.id === 'dependencies');
    expect(step).toMatchObject({ state: 'todo', command: { file: 'npm', args: ['ci'], cwd: consoleDir } });
  });

  it('installs the JDK with apt-get, with sudo unless root', () => {
    clone(true);
    const user = planAndroidSetup(ctx({ java: noJava })).steps.find((s) => s.id === 'jdk');
    expect(user).toMatchObject({ state: 'todo', sudo: true, command: { file: 'sudo', args: ['apt-get', 'install', '-y', 'openjdk-17-jdk'] } });
    const root = planAndroidSetup(ctx({ java: noJava, isRoot: true })).steps.find((s) => s.id === 'jdk');
    expect(root).toMatchObject({ sudo: false, command: { file: 'apt-get' } });
  });

  it('treats an old JDK like a missing one, and gives advice without apt', () => {
    clone(true);
    expect(planAndroidSetup(ctx({ java: javaOutput('11.0.2') })).steps.find((s) => s.id === 'jdk')?.state).toBe('todo');
    const step = planAndroidSetup(ctx({ java: javaOutput('8'), apt: false })).steps.find((s) => s.id === 'jdk');
    expect(step).toMatchObject({ state: 'manual', blocking: true });
    expect(step?.note).toContain('older than 17');
  });

  it('only advises about an old Node', () => {
    clone(true);
    const step = planAndroidSetup(ctx({ nodeVersion: '22.1.0' })).steps[0];
    expect(step).toMatchObject({ id: 'node', state: 'manual', blocking: false });
  });

  it('explains the wrong folder instead of planning', () => {
    clone(true);
    const plan = planAndroidSetup(ctx({ cwd: tree }));
    expect(plan.steps).toEqual([]);
    expect(plan.problem).toContain('is not inside the hexactra repository');
    expect(formatSetupPlan(plan)).toContain('What to do:');
  });
});

describe('running the Android setup', () => {
  const runner = (failing: string[] = []) => {
    const calls: string[] = [];
    const run = async (command: SetupCommand) => {
      const text = [command.file, ...command.args].join(' ');
      calls.push(text);
      return failing.some((part) => text.includes(part)) ? 1 : 0;
    };
    return { calls, run };
  };

  it('runs what is missing, in order', async () => {
    clone(false);
    const { calls, run } = runner();
    const plan = planAndroidSetup(ctx({ java: noJava }));
    const result = await runAndroidSetup(plan, { run });
    expect(calls).toEqual(['npm ci', 'sudo apt-get install -y openjdk-17-jdk', '/usr/bin/node /clone/cli.js android doctor --fix', '/usr/bin/node /clone/cli.js android doctor']);
    expect(result.ok).toBe(true);
    expect(formatSetupResult(plan, result)).toContain('android keystore init');
  });

  it('stops at a failed blocking step and skips the rest', async () => {
    clone(false);
    const { calls, run } = runner(['npm ci']);
    const plan = planAndroidSetup(ctx());
    const result = await runAndroidSetup(plan, { run });
    expect(calls).toEqual(['npm ci']);
    expect(result.ok).toBe(false);
    expect(result.steps.map((s) => s.outcome)).toEqual(['done', 'failed', 'skipped', 'skipped', 'skipped']);
    expect(formatSetupResult(plan, result)).toContain('Not ready yet');
  });

  it('judges the SDK step by the SDK checks, not by doctor exiting non-zero for the keystore', async () => {
    clone(true);
    const plan = planAndroidSetup(ctx());
    const report = (keystore: string, buildTools = 'pass') =>
      JSON.stringify({
        checks: [
          ...['sdk', 'cmdline-tools', 'platform', 'licenses'].map((id) => ({ id, status: 'pass' })),
          { id: 'build-tools', status: buildTools },
          { id: 'keystore', status: keystore },
        ],
      });
    const exit6 = async () => 6;
    const ok = await runAndroidSetup(plan, { run: exit6, capture: async () => report('fail') });
    expect(ok.steps.find((s) => s.id === 'sdk')).toMatchObject({ outcome: 'ran' });
    expect(ok.steps.find((s) => s.id === 'check')).toMatchObject({ outcome: 'ran', detail: 'reported items to fix above' });
    expect(ok.ok).toBe(true);
    const bad = await runAndroidSetup(plan, { run: exit6, capture: async () => report('fail', 'fail') });
    expect(bad.ok).toBe(false);
    expect(bad.steps.find((s) => s.id === 'sdk')?.outcome).toBe('failed');
    expect(sdkChecksPass('no json here')).toBe(false);
  });

  it('does not fail the setup when only the final check reports problems', async () => {
    clone(true);
    const { run } = runner(['android doctor']);
    const plan = planAndroidSetup(ctx());
    expect((await runAndroidSetup(plan, { run: async (c) => (c.args.at(-1) === 'doctor' ? 1 : 0) })).ok).toBe(true);
    expect(run).toBeTypeOf('function');
  });

  it('stops at a manual blocking step', async () => {
    clone(true);
    const { calls, run } = runner();
    const result = await runAndroidSetup(planAndroidSetup(ctx({ java: noJava, apt: false })), { run });
    expect(calls).toEqual([]);
    expect(result.ok).toBe(false);
  });

  it('runs nothing in a dry run', async () => {
    clone(false);
    const { calls, run } = runner();
    const result = await runAndroidSetup(planAndroidSetup(ctx({ java: noJava })), { run, dryRun: true });
    expect(calls).toEqual([]);
    expect(result.steps.filter((s) => s.outcome === 'skipped').length).toBe(4);
  });

  it('does not start a sudo step the screen cannot answer', async () => {
    clone(true);
    const { calls, run } = runner();
    const plan = planAndroidSetup(ctx({ java: noJava }));
    const lines: string[] = [];
    const result = await runAndroidSetup(plan, { run, onLine: (line) => lines.push(line) });
    expect(calls).toEqual([]);
    expect(result.ok).toBe(false);
    expect(result.steps.find((s) => s.id === 'jdk')?.detail).toContain('android setup');
    const allowed = await runAndroidSetup(plan, { run, onLine: () => {}, sudoWithoutPassword: true });
    expect(calls[0]).toBe('sudo apt-get install -y openjdk-17-jdk');
    expect(allowed.ok).toBe(true);
  });
});

describe('hexactra android setup', () => {
  it('prints the plan and a dry run changes nothing', async () => {
    clone(false);
    const out: string[] = [];
    await androidSetupAction({ dryRun: true }, { ...ctx({ java: noJava }), write: (text) => out.push(text) });
    const text = out.join('');
    expect(text).toContain(`Android setup for ${consoleDir}`);
    expect(text).toContain('npm ci');
    expect(text).toContain('Dry run: nothing was changed');
  });

  it('fails with the folder instructions outside a clone', async () => {
    const out: string[] = [];
    const before = process.exitCode;
    await androidSetupAction({}, { ...ctx({ cwd: tree }), write: (text) => out.push(text) });
    expect(out.join('')).toContain('What to do:');
    expect(process.exitCode).toBe(1);
    process.exitCode = before;
  });
});
