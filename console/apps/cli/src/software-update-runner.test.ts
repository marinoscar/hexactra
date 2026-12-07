// The in-app software update (#1470) runs `hexactra deploy runner process` on
// the host, which calls the platform's `runUpdate` through this CLI. These
// tests pin that the console's own deploy steps are in the plan the runner
// records, and that the runner commands exist in this CLI.
import { createCli } from '@marinoscar/platform-cli';
import { planDeploySteps } from '@marinoscar/platform-cli/deploy';
import { resetCliForTests } from '@marinoscar/platform-cli/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { APP_CLI_OPTIONS } from './app.js';

describe('software update runner', () => {
  let program: ReturnType<typeof createCli>['program'];

  beforeAll(() => {
    resetCliForTests();
    program = createCli(APP_CLI_OPTIONS).program;
  });
  afterAll(() => resetCliForTests());

  it('plans the console steps in the update pipeline the runner follows', () => {
    const ids = planDeploySteps('update').map((s) => s.id);
    expect(ids).toContain('edge-websockets');
    expect(ids).toContain('fabric-connect');
    expect(ids.indexOf('edge-websockets')).toBeGreaterThan(ids.indexOf('publish'));
    expect(ids.indexOf('fabric-connect')).toBeGreaterThan(ids.indexOf('verify'));
  });

  it('offers deploy runner install, uninstall, status and process', () => {
    const deploy = program.commands.find((c) => c.name() === 'deploy');
    const runner = deploy?.commands.find((c) => c.name() === 'runner');
    expect(runner?.commands.map((c) => c.name()).sort()).toEqual(['install', 'process', 'status', 'uninstall']);
  });
});
