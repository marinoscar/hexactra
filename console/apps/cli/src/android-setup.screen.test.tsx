import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCli } from '@marinoscar/platform-cli';
import { resetCliForTests } from '@marinoscar/platform-cli/testing';
import { render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PLATFORM_CORE_DIR } from './android-checkout.js';
import { AndroidSetupScreen } from './android-setup.screen.js';
import { androidSetupScreen } from './android-setup.tui.js';
import type { SetupContext } from './android-setup.js';
import { APP_CLI_OPTIONS } from './app.js';

resetCliForTests();
createCli(APP_CLI_OPTIONS);

let tree: string;
let consoleDir: string;

const ctx = (): SetupContext => ({
  cwd: consoleDir,
  env: {},
  nodeVersion: '24.0.0',
  platform: 'linux',
  isRoot: false,
  self: { file: '/usr/bin/node', args: ['/clone/cli.js'] },
  probe: (file) => (file === 'java' ? { status: 0, output: 'openjdk version "21.0.1"' } : { status: 0, output: '' }),
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  tree = mkdtempSync(join(tmpdir(), 'hexactra-android-setup-screen-'));
  consoleDir = join(tree, 'hexactra', 'console');
  mkdirSync(join(consoleDir, 'apps', 'android'), { recursive: true });
  mkdirSync(join(consoleDir, PLATFORM_CORE_DIR), { recursive: true });
  writeFileSync(join(consoleDir, PLATFORM_CORE_DIR, 'build.gradle.kts'), '');
});
afterEach(() => rmSync(tree, { recursive: true, force: true }));

describe('Android setup in the terminal UI', () => {
  it('is a menu screen of its own', () => {
    expect(androidSetupScreen).toMatchObject({ route: 'android-setup', label: 'Android: install dependencies' });
  });

  it('shows the plan, and esc goes back', async () => {
    const onDone = vi.fn();
    const screen = render(<AndroidSetupScreen onDone={onDone} ctx={ctx()} />);
    const frame = screen.lastFrame() ?? '';
    expect(frame).toContain('Android: install dependencies');
    expect(frame).toContain('✓ Console dependencies');
    expect(frame).toContain('✓ JDK 17+: JDK 21');
    expect(frame).toContain('Android SDK');
    expect(frame).toContain('enter install what is missing');
    screen.stdin.write('\u001B');
    await tick();
    expect(onDone).toHaveBeenCalled();
    screen.unmount();
  });

  it('runs the plan on enter and shows the output and the result', async () => {
    const run = vi.fn(async (_command: unknown, onLine?: (line: string) => void) => {
      onLine?.('installing the SDK');
      return 0;
    });
    const screen = render(<AndroidSetupScreen onDone={() => {}} ctx={ctx()} run={run} />);
    screen.stdin.write('\r');
    await tick();
    await tick();
    const frame = screen.lastFrame() ?? '';
    expect(run).toHaveBeenCalledTimes(2); // the SDK step and the final check
    expect(frame).toContain('installing the SDK');
    expect(frame).toContain('Ready. Next, once:');
    screen.unmount();
  });

  it('explains the wrong folder and offers no install', () => {
    const screen = render(<AndroidSetupScreen onDone={() => {}} ctx={{ ...ctx(), cwd: tree }} />);
    const frame = screen.lastFrame() ?? '';
    expect(frame).toContain('is not inside the hexactra repository');
    expect(frame).toContain('hexactra android setup');
    expect(frame).not.toContain('enter install');
    screen.unmount();
  });
});
