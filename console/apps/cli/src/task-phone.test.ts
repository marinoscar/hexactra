// The phone fields of a task on the command line (E64.16, #1519).
import { createCli } from '@marinoscar/platform-cli';
import { resetCliForTests } from '@marinoscar/platform-cli/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { APP_CLI_OPTIONS } from './app.js';
import { setConsoleApiFactory } from './console-api.js';
import { fakeApi, runCommand } from './fake-api.test-support.js';
import { runsCommand } from './runs.command.js';
import { phoneBody, phoneLine, splitNumbers } from './task-phone.js';

resetCliForTests();
createCli(APP_CLI_OPTIONS);

const ID = '99999999-9999-4999-8999-999999999999';
const TASK = { id: ID, name: 'Call the shop', goal: 'Ask when my order ships', profile: 'default', allowedDomains: [], parameters: [], recordCalls: true, phoneInstructions: 'Be brief.', allowedNumbers: ['+15550100199'] };

afterEach(() => {
  setConsoleApiFactory(null);
});

describe('task phone fields on the command line', () => {
  it('sends only the options given, numbers as written (the server stores them in E.164)', () => {
    expect(phoneBody({})).toEqual({});
    expect(phoneBody({ recordCalls: false, phoneInstructions: '  ', allowedNumbers: '' })).toEqual({ recordCalls: false, phoneInstructions: null, allowedNumbers: [] });
    expect(splitNumbers('(555) 010-0199, 555.010.0100;+1 555 010 0142')).toEqual(['(555) 010-0199', '555.010.0100', '+1 555 010 0142']);
  });

  it('tasks create and tasks update carry them', async () => {
    const calls = fakeApi({ 'POST /tasks': TASK, [`PATCH /tasks/${ID}`]: TASK });
    await runCommand(runsCommand, 'tasks', 'create', 'Call the shop', 'Ask when my order ships', '--record-calls', '--phone-instructions', 'Be brief.', '--allowed-numbers', '(555) 010-0199');
    expect(calls[0]!.body).toMatchObject({ recordCalls: true, phoneInstructions: 'Be brief.', allowedNumbers: ['(555) 010-0199'] });
    await runCommand(runsCommand, 'tasks', 'update', ID, '--no-record-calls', '--allowed-numbers', '');
    expect(calls[1]!.body).toEqual({ recordCalls: false, allowedNumbers: [] });
    await runCommand(runsCommand, 'tasks', 'create', 'Plain', 'Look at example.test');
    expect(calls[2]!.body).not.toHaveProperty('recordCalls');
    expect(calls[2]!.body).not.toHaveProperty('allowedNumbers');
  });

  it('tasks show prints one line, never the instructions themselves', async () => {
    fakeApi({ 'GET /tasks': [TASK], [`GET /tasks/${ID}`]: TASK, 'GET /connections': [], 'GET /web-search/status': { enabled: false } });
    const text = await runCommand(runsCommand, 'tasks', 'show', 'Call the shop');
    expect(text).toContain('phone calls: only +15550100199; recorded; own instructions');
    expect(text).not.toContain('Be brief.');
    expect(phoneLine({ recordCalls: false, phoneInstructions: null, allowedNumbers: [] })).toBeNull();
  });
});
