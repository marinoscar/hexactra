import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setConsoleApiFactory } from './console-api.js';
import { setFilesTargetFactory } from './files.command.js';
import { missingParameters, parseInputFlags, promptFor, promptMissing, resolveFileFlags, resolveFileInputs, type CliTaskParameter } from './task-inputs.js';

const params: CliTaskParameter[] = [
  { key: 'amount', label: 'Amount', type: 'money', required: true },
  { key: 'phone_number', label: 'Phone Number', type: 'phone', required: true, default: { value: '555-010-6020' } },
  { key: 'account', label: 'Account', type: 'choice', required: true, options: ['Checking', 'Savings'], help: 'Which account pays' },
  { key: 'code', label: 'Gift code', type: 'text', required: true, sensitive: true },
  { key: 'note', label: 'Note', type: 'text', required: false },
];

describe('--input (#552)', () => {
  it('parses name=value flags, keeping = in the value', () => {
    expect(parseInputFlags(['amount=25', 'Phone Number=555 010', 'memo=a=b'])).toEqual({ amount: '25', 'Phone Number': '555 010', memo: 'a=b' });
    expect(() => parseInputFlags(['amount'])).toThrow(/name=value/);
    expect(parseInputFlags(undefined)).toEqual({});
  });

  it('asks only for required values without a default, never a sensitive one, matching names as the server does', () => {
    expect(missingParameters(params, {}).map((p) => p.key)).toEqual(['amount', 'account']);
    expect(missingParameters(params, { Amount: '5' }).map((p) => p.key)).toEqual(['account']);
  });

  it('prompts once per missing value and leaves empty answers out', async () => {
    const asked: string[] = [];
    const answers = ['25', ''];
    const got = await promptMissing(missingParameters(params, {}), async (q) => (asked.push(q), answers.shift() ?? ''));
    expect(got).toEqual({ amount: '25' });
    expect(asked).toEqual(['Amount (amount): ', 'Account (one of Checking, Savings) – Which account pays: ']);
    expect(promptFor(params[0]!)).toBe('Amount (amount): ');
  });
});

describe('hexactra tasks run --input', () => {
  const T = '33333333-3333-4333-8333-333333333333';
  afterEach(() => setConsoleApiFactory(null));

  async function runCli(...args: string[]): Promise<{ out: string; calls: { method: string; path: string; body?: unknown }[] }> {
    const calls: { method: string; path: string; body?: unknown }[] = [];
    const reply = (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/tasks') return [{ id: T, name: 'Zelle', goal: 'Send {{Amount}}', profile: 'default', allowedDomains: [], parameters: params }];
      if (method === 'POST' && path === `/tasks/${T}/runs`) return { id: 'r1', status: 'waiting_human', goal: 'Send {{Amount}}', stepCount: 0 };
      throw new Error(`unexpected ${method} ${path}`);
    };
    setConsoleApiFactory(() => ({ get: async (p: string) => reply('GET', p), post: async (p: string, b: unknown) => reply('POST', p, b) }) as never);
    const { runsCommand } = await import('./runs.command.js');
    const program = new Command().exitOverride();
    runsCommand(program);
    let out = '';
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
    try {
      await program.parseAsync(['node', 'hexactra', ...args]);
    } finally {
      spy.mockRestore();
    }
    return { out, calls };
  }

  it('sends every --input by name and says when the run waits for values or asks for a sensitive one in the console', async () => {
    const { out, calls } = await runCli('tasks', 'run', 'Zelle', '--input', 'amount=25', '--input', 'Phone Number=555 010 6020');
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: `/tasks/${T}/runs`, body: { inputs: { amount: '25', 'Phone Number': '555 010 6020' } } });
    expect(out).toContain('run r1');
    expect(out).toContain('waiting for values');
    expect(out).toContain('Gift code: asked for in the console');
  });

  it('sends no inputs when none are given (and no terminal is attached to ask)', async () => {
    const { calls } = await runCli('tasks', 'run', 'Zelle');
    expect(calls.at(-1)?.body).toEqual({});
  });
});

// ---- A file parameter and --file (E57.6, #1140) ----------------------------------------------------------------------------------------

const fileParams: CliTaskParameter[] = [
  { key: 'invoice', label: 'Invoice', type: 'file', required: true },
  { key: 'handle', label: 'Handle', type: 'text', required: true },
];
const FILE_ID = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';

describe('a file parameter (#1140)', () => {
  it('uploads name=@path first and sends the id; a handle or an id is sent as it is; another parameter is never touched', async () => {
    const uploaded: string[] = [];
    const notes: string[] = [];
    const upload = async (path: string) => (uploaded.push(path), { id: FILE_ID, handle: 'file_0a1b2c3d4e', name: 'invoice.pdf' });
    expect(await resolveFileInputs(fileParams, { Invoice: '@./invoice.pdf', handle: '@acme' }, upload, (l) => notes.push(l))).toEqual({ Invoice: FILE_ID, handle: '@acme' });
    expect(uploaded).toEqual(['./invoice.pdf']);
    expect(notes).toEqual(['uploaded invoice.pdf as file_0a1b2c3d4e']);
    expect(await resolveFileInputs(fileParams, { invoice: 'file_0a1b2c3d4e' }, upload)).toEqual({ invoice: 'file_0a1b2c3d4e' });
    expect(await resolveFileInputs(fileParams, { invoice: FILE_ID }, upload)).toEqual({ invoice: FILE_ID });
    expect(uploaded).toHaveLength(1);
  });

  it('refuses a value that is neither @path nor a handle, before anything starts', async () => {
    const upload = async () => ({ id: FILE_ID, handle: 'file_0a1b2c3d4e', name: 'x' });
    await expect(resolveFileInputs(fileParams, { invoice: 'invoice.pdf' }, upload)).rejects.toThrow('Invoice is a file: pass invoice=@<path> to upload one, or a handle from `hexactra files ls`');
    await expect(resolveFileInputs(fileParams, { invoice: '@' }, upload)).rejects.toThrow(/give a path after @/);
  });

  it('asks for a file at a terminal and reads a typed path as one to upload', async () => {
    expect(promptFor(fileParams[0]!)).toBe('Invoice (file: a path to upload, or a handle from `hexactra files ls`): ');
    const answers = ['./invoice.pdf', 'acme'];
    expect(await promptMissing(fileParams, async () => answers.shift() ?? '')).toEqual({ invoice: '@./invoice.pdf', handle: 'acme' });
    expect(await promptMissing([fileParams[0]!], async () => 'file_0a1b2c3d4e')).toEqual({ invoice: 'file_0a1b2c3d4e' });
  });

  it('--file takes paths to upload and handles to pass on', async () => {
    const uploaded: string[] = [];
    const upload = async (path: string) => (uploaded.push(path), { id: FILE_ID, handle: 'file_0a1b2c3d4e', name: 'a.pdf' });
    expect(await resolveFileFlags(['./a.pdf', 'file_ffffffffff', '@./b.pdf'], upload)).toEqual([FILE_ID, 'file_ffffffffff', FILE_ID]);
    expect(uploaded).toEqual(['./a.pdf', './b.pdf']);
    expect(await resolveFileFlags(undefined, upload)).toEqual([]);
  });
});

describe('hexactra tasks run with a file (#1140)', () => {
  const T = '44444444-4444-4444-8444-444444444444';
  afterEach(() => {
    setConsoleApiFactory(null);
    setFilesTargetFactory(null);
  });

  async function runCli(...args: string[]) {
    const calls: { method: string; path: string; body?: unknown }[] = [];
    const uploads: { url: string; body: string }[] = [];
    const reply = (method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      if (method === 'GET' && path === '/tasks') return [{ id: T, name: 'Upload', goal: 'Upload {{Invoice}}', profile: 'default', allowedDomains: [], parameters: [fileParams[0]] }];
      if (method === 'POST' && (path === `/tasks/${T}/runs` || path === '/runs')) return { id: 'r1', status: 'queued', goal: 'Upload', stepCount: 0 };
      throw new Error(`unexpected ${method} ${path}`);
    };
    setConsoleApiFactory(() => ({ get: async (p: string) => reply('GET', p), post: async (p: string, b: unknown) => reply('POST', p, b) }) as never);
    // The upload is a plain fetch with the bearer token: answered here as `POST /api/files` answers.
    setFilesTargetFactory(() => ({
      apiBaseUrl: 'http://console.test/api',
      token: 'cli-token',
      fetch: (async (url: unknown, init?: { body?: ReadableStream<Uint8Array> }) => {
        uploads.push({ url: String(url), body: await new Response(init?.body).text() });
        return new Response(JSON.stringify({ data: { id: FILE_ID, handle: 'file_0a1b2c3d4e', name: 'invoice.pdf' } }), { status: 201, headers: { 'content-type': 'application/json' } });
      }) as never,
    }));
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = join(mkdtempSync(join(tmpdir(), 'hx-cli-')), 'invoice.pdf');
    writeFileSync(path, '%PDF-1.7 INVOICE');
    const { runsCommand } = await import('./runs.command.js');
    const program = new Command().exitOverride();
    runsCommand(program);
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await program.parseAsync(['node', 'hexactra', ...args.map((a) => a.replace('PATH', path))]);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    return { calls, uploads };
  }

  it('--param Name=@path uploads the file, then starts the run with its id', async () => {
    const { calls, uploads } = await runCli('tasks', 'run', 'Upload', '--param', 'Invoice=@PATH');
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.url).toBe('http://console.test/api/files');
    expect(uploads[0]!.body).toContain('filename="invoice.pdf"');
    expect(uploads[0]!.body).toContain('%PDF-1.7 INVOICE');
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: `/tasks/${T}/runs`, body: { inputs: { Invoice: FILE_ID } } });
  });

  it('--file gives the run a file by id, on a task run and on an ad-hoc run', async () => {
    const task = await runCli('tasks', 'run', 'Upload', '--input', 'invoice=file_0a1b2c3d4e', '--file', 'PATH');
    expect(task.calls.at(-1)?.body).toEqual({ inputs: { invoice: 'file_0a1b2c3d4e' }, fileIds: [FILE_ID] });
    const adhoc = await runCli('runs', 'start', 'Upload the invoice', '--file', 'PATH', '--file', 'file_ffffffffff');
    expect(adhoc.calls.at(-1)).toMatchObject({ method: 'POST', path: '/runs', body: { goal: 'Upload the invoice', fileIds: [FILE_ID, 'file_ffffffffff'] } });
    expect(adhoc.uploads).toHaveLength(1);
  });
});
