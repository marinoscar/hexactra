import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createCli } from '@marinoscar/platform-cli';
import { resetCliForTests } from '@marinoscar/platform-cli/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { APP_CLI_OPTIONS } from './app.js';
import { setConsoleApiFactory } from './console-api.js';
import { fakeApi, runCommand } from './fake-api.test-support.js';
import { filesCommand, setFilesTargetFactory } from './files.command.js';
import { downloadFile, downloadTarget, fileLine, formatBytes, timeLeft, uploadFile, usageLine, type FileView, type FilesTarget } from './files.js';

resetCliForTests();
createCli(APP_CLI_OPTIONS);

const ID = '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d';
const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const file = (over: Partial<FileView> = {}): FileView => ({
  id: ID,
  handle: 'file_0a1b2c3d4e',
  name: 'invoice.pdf',
  contentType: 'application/pdf',
  mismatch: false,
  size: 84 * 1024,
  sha256: null,
  source: 'download',
  runId: '11111111-1111-4111-8111-111111111111',
  chatId: null,
  originDomain: 'example.com',
  state: 'ready',
  failureCode: null,
  createdAt: '2026-11-29T11:00:00.000Z',
  expiresAt: '2026-11-30T11:00:00.000Z',
  ...over,
});

afterEach(() => {
  setConsoleApiFactory(null);
  setFilesTargetFactory(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('hexactra files: what is printed', () => {
  it('time left, in hours and minutes', () => {
    expect(timeLeft('2026-11-30T11:00:00.000Z', NOW)).toBe('23 h 0 min');
    expect(timeLeft('2026-11-29T17:12:30.000Z', NOW)).toBe('5 h 12 min');
    expect(timeLeft('2026-11-29T12:12:00.000Z', NOW)).toBe('12 min');
    expect(timeLeft('2026-11-29T12:00:30.000Z', NOW)).toBe('under a minute');
    expect(timeLeft('2026-11-29T12:00:00.000Z', NOW)).toBe('expired');
    expect(timeLeft('not a date', NOW)).toBe('expired');
  });

  it('sizes in binary units, as the web app shows them', () => {
    expect([0, 512, 1024, 84 * 1024, 310 * 1024 * 1024, 5 * 1024 ** 3, 1536 * 1024].map(formatBytes)).toEqual(['0 B', '512 B', '1 KB', '84 KB', '310 MB', '5 GB', '1.5 MB']);
  });

  it('the list line carries the handle, the size, the time left, the source and the name', () => {
    expect(fileLine(file(), NOW)).toBe('file_0a1b2c3d4e     84 KB  23 h 0 min      download   invoice.pdf');
    expect(fileLine(file({ mismatch: true }), NOW)).toMatch(/\[type mismatch\]$/);
  });

  it('the usage line', () => {
    expect(usageLine({ enabled: true, files: 12, bytes: 1, quotaUsedBytes: 310 * 1024 * 1024, quotaBytes: 5 * 1024 ** 3, maxFileBytes: 500 * 1024 * 1024, keepHours: 24 })).toBe(
      '12 files, 310 MB of 5 GB. Files are deleted 24 hours after they are stored. The largest file allowed is 500 MB.',
    );
    expect(usageLine({ enabled: false, files: 0, bytes: 0, quotaUsedBytes: 0, quotaBytes: 1, maxFileBytes: 1, keepHours: 24 })).toBe('Agent files are switched off by your administrator.');
  });
});

describe('hexactra files get: where it writes', () => {
  const HOSTILE = ['../../etc/passwd', '..\\..\\Windows\\win.ini', '/etc/shadow', 'C:\\Windows\\system32\\x.dll', '..', '.', '', '.bashrc', 'a/../../b.txt', 'sub/dir/file.txt', '~/.ssh/authorized_keys', 'CON', 'nul.txt', 'x\u0000y.txt', '\u202Egnp.exe', 'a\nb.txt'];

  it('never outside the chosen directory, whatever the stored name is', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'hx-files-cwd-'));
    const other = mkdtempSync(join(tmpdir(), 'hx-files-out-'));
    for (const name of HOSTILE) {
      for (const [output, dir] of [[undefined, cwd], [other, other], [`${other}/`, other]] as const) {
        const target = downloadTarget(name, output, cwd);
        // Directly inside the directory: one segment, no separator, not hidden.
        expect([name, resolve(target, '..')]).toEqual([name, resolve(dir)]);
        const leaf = target.slice(resolve(dir).length + 1);
        expect([name, /[/\\\u0000-\u001f]/.test(leaf), leaf.startsWith('.'), leaf.length > 0]).toEqual([name, false, false, true]);
      }
    }
    expect(downloadTarget('report.pdf', undefined, cwd)).toBe(join(cwd, 'report.pdf'));
  });

  it('-o with a file path writes exactly there: the person chose it, the stored name plays no part', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'hx-files-cwd-'));
    expect(downloadTarget('../../evil', 'mine.bin', cwd)).toBe(join(cwd, 'mine.bin'));
    expect(downloadTarget('../../evil', join(cwd, 'sub', 'mine.bin'), cwd)).toBe(join(cwd, 'sub', 'mine.bin'));
  });
});

describe('hexactra files: the transfers', () => {
  const bytes = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 253));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const linked = (body: BodyInit | null, init: ResponseInit = {}) => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, req?: RequestInit) => {
      calls.push({ url: String(input), headers: (req?.headers ?? {}) as Record<string, string> });
      return new Response(body, { status: 200, ...init });
    });
    const target: FilesTarget = { apiBaseUrl: 'https://console.example.test/api', token: 'pat_secret', fetch: fetch as never };
    return { target, calls };
  };

  it('get streams the link to disk, sends it no token, and checks the size and the hash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hx-files-get-'));
    const { target, calls } = linked(bytes);
    const done = await downloadFile(target, { size: bytes.length, sha256 }, '/api/files/content/tok.sig', join(dir, 'data.bin'));
    expect(done).toEqual({ path: join(dir, 'data.bin'), bytes: bytes.length });
    expect(readFileSync(join(dir, 'data.bin')).equals(bytes)).toBe(true);
    expect(readdirSync(dir)).toEqual(['data.bin']);
    // The link is same-origin and carries its own authority.
    expect(calls[0]!.url).toBe('https://console.example.test/api/files/content/tok.sig');
    expect(JSON.stringify(calls[0]!.headers)).not.toMatch(/pat_secret|authorization/i);
  });

  it('get refuses to replace a file without --force, and replaces it with it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hx-files-get-'));
    const path = join(dir, 'data.bin');
    writeFileSync(path, 'mine');
    const { target, calls } = linked(bytes);
    await expect(downloadFile(target, { size: bytes.length, sha256 }, '/api/files/content/t', path)).rejects.toThrow(/already exists.*--force/);
    expect(readFileSync(path, 'utf8')).toBe('mine');
    expect(calls).toHaveLength(0);
    await downloadFile(target, { size: bytes.length, sha256 }, '/api/files/content/t', path, { force: true });
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  it('get leaves nothing behind when the bytes are short or are not the stored file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hx-files-get-'));
    const path = join(dir, 'data.bin');
    await expect(downloadFile(linked(bytes.subarray(0, 1000)).target, { size: bytes.length, sha256 }, '/api/files/content/t', path)).rejects.toThrow(/broke off: 1000 of 300000/);
    await expect(downloadFile(linked(Buffer.alloc(bytes.length, 7)).target, { size: bytes.length, sha256 }, '/api/files/content/t', path)).rejects.toThrow(/do not match/);
    expect(readdirSync(dir)).toEqual([]);
    // A kept file is not harmed by a failed replace.
    writeFileSync(path, 'mine');
    await expect(downloadFile(linked(bytes.subarray(0, 10)).target, { size: bytes.length, sha256 }, '/api/files/content/t', path, { force: true })).rejects.toThrow(/broke off/);
    expect(readdirSync(dir)).toEqual(['data.bin']);
    expect(readFileSync(path, 'utf8')).toBe('mine');
  });

  it('get says an expired file or link in plain words', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hx-files-get-'));
    for (const [code, status, words] of [['FILE_EXPIRED', 410, /expired and was removed/], ['FILE_LINK_INVALID', 404, /link expired/], ['FILES_OFF', 409, /switched off/]] as const) {
      const { target } = linked(JSON.stringify({ code, message: 'x' }), { status, headers: { 'content-type': 'application/json' } });
      await expect(downloadFile(target, { size: 1, sha256: null }, '/api/files/content/t', join(dir, 'x'))).rejects.toThrow(words);
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it('put sends the file as one multipart part, streamed, with the bearer token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hx-files-put-'));
    const path = join(dir, 'my "quoted" report.pdf');
    writeFileSync(path, bytes);
    let seen: { url: string; headers: Record<string, string>; body: Buffer; duplex?: string } | undefined;
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const chunks: Buffer[] = [];
      for await (const c of init!.body as unknown as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(c));
      seen = { url: String(input), headers: init!.headers as Record<string, string>, body: Buffer.concat(chunks), duplex: (init as { duplex?: string }).duplex };
      return new Response(JSON.stringify({ data: file({ name: 'my _quoted_ report.pdf', source: 'owner', size: bytes.length }) }), { status: 201, headers: { 'content-type': 'application/json' } });
    });
    const progress: number[] = [];
    const stored = await uploadFile({ apiBaseUrl: 'https://console.example.test/api', token: 'pat_secret', fetch: fetch as never }, path, { onProgress: (sent) => progress.push(sent) });
    expect(stored.source).toBe('owner');
    expect(seen!.url).toBe('https://console.example.test/api/files');
    expect(seen!.headers.authorization).toBe('Bearer pat_secret');
    expect(seen!.duplex).toBe('half');
    const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(seen!.headers['content-type']!)![1]!;
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="my _quoted_ report.pdf"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    const tail = `\r\n--${boundary}--\r\n`;
    expect(seen!.body.subarray(0, head.length).toString()).toBe(head);
    expect(seen!.body.subarray(seen!.body.length - tail.length).toString()).toBe(tail);
    expect(seen!.body.subarray(head.length, seen!.body.length - tail.length).equals(bytes)).toBe(true);
    expect(progress.at(-1)).toBe(bytes.length);
  });

  it('put says FILE_TOO_LARGE and QUOTA_EXCEEDED in plain words, and refuses a directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hx-files-put-'));
    writeFileSync(join(dir, 'a.bin'), 'x');
    for (const [code, status, words] of [['FILE_TOO_LARGE', 413, /larger than the largest file allowed/], ['QUOTA_EXCEEDED', 409, /no room left/]] as const) {
      const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        await init!.body;
        return new Response(JSON.stringify({ code, message: 'x' }), { status, headers: { 'content-type': 'application/json' } });
      });
      await expect(uploadFile({ apiBaseUrl: 'https://console.example.test/api', token: 't', fetch: fetch as never }, join(dir, 'a.bin'))).rejects.toThrow(words);
    }
    await expect(uploadFile({ apiBaseUrl: 'https://console.example.test/api', token: 't', fetch: (async () => new Response()) as never }, dir)).rejects.toThrow(/is not a file/);
  });
});

describe('hexactra files: the commands', () => {
  it('ls lists every page with the time left, and filters by run', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const calls = fakeApi({ 'GET /files': { items: [file(), file({ id: 'x', handle: 'file_ffffffffff', name: 'notes.txt', source: 'owner', size: 12, expiresAt: '2026-11-29T12:30:00.000Z' })], nextCursor: null } });
    const out = await runCommand(filesCommand, 'files', 'ls', '--run', '11111111-1111-4111-8111-111111111111');
    expect(out.split('\n').filter(Boolean)).toEqual(['file_0a1b2c3d4e     84 KB  23 h 0 min      download   invoice.pdf', 'file_ffffffffff      12 B  30 min          owner      notes.txt']);
    expect(calls[0]!.query).toEqual({ limit: '200', runId: '11111111-1111-4111-8111-111111111111' });
    fakeApi({ 'GET /files': { items: [], nextCursor: null } });
    expect(await runCommand(filesCommand, 'files', 'ls')).toBe('No files.\n');
  });

  it('show, rm and usage', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const calls = fakeApi({
      [`GET /files/file_0a1b2c3d4e`]: file(),
      [`DELETE /files/${ID}`]: null,
      'GET /files/usage': { enabled: true, files: 2, bytes: 100, quotaUsedBytes: 100, quotaBytes: 5 * 1024 ** 3, maxFileBytes: 500 * 1024 * 1024, keepHours: 24 },
    });
    const shown = await runCommand(filesCommand, 'files', 'show', 'file_0a1b2c3d4e');
    expect(shown).toContain('invoice.pdf\n');
    expect(shown).toContain(`id: ${ID}  (file_0a1b2c3d4e)`);
    expect(shown).toContain('source: download from example.com, run 11111111-1111-4111-8111-111111111111');
    expect(shown).toContain('deleted in: 23 h 0 min');
    expect(await runCommand(filesCommand, 'files', 'rm', 'file_0a1b2c3d4e')).toBe('deleted invoice.pdf  file_0a1b2c3d4e\n');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /files/file_0a1b2c3d4e', 'GET /files/file_0a1b2c3d4e', `DELETE /files/${ID}`]);
    expect(await runCommand(filesCommand, 'files', 'usage')).toBe('2 files, 100 B of 5 GB. Files are deleted 24 hours after they are stored. The largest file allowed is 500 MB.\n');
  });

  it('get asks for a link and writes the sanitised name in the current directory, even when the console sends a path', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'hx-files-cmd-'));
    mkdirSync(join(cwd, 'work'));
    vi.spyOn(process, 'cwd').mockReturnValue(join(cwd, 'work'));
    const content = Buffer.from('the file');
    const calls = fakeApi({ [`GET /files/${ID}`]: file({ name: '../../outside.txt', size: content.length }), [`POST /files/${ID}/link`]: { url: '/api/files/content/tok', expiresAt: 'x' } });
    setFilesTargetFactory(() => ({ apiBaseUrl: 'http://console.example.test/api', token: 'pat_test', fetch: (async () => new Response(content)) as never }));
    const out = await runCommand(filesCommand, 'files', 'get', ID);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET /files/${ID}`, `POST /files/${ID}/link`]);
    expect(readdirSync(join(cwd, 'work'))).toEqual(['outside.txt']);
    expect(readdirSync(cwd)).toEqual(['work']);
    expect(existsSync(join(cwd, '..', 'outside.txt'))).toBe(false);
    expect(out).toMatch(/^wrote .*outside\.txt \(8 B\)\n$/);
  });

  it('a missing file is said in plain words', async () => {
    fakeApi({}, { [`GET /files/${ID}`]: { status: 404, body: { code: 'FILE_NOT_FOUND', message: 'There is no such file.' } } });
    await expect(runCommand(filesCommand, 'files', 'rm', ID)).rejects.toThrow(/No file of yours has this id or handle/);
  });
});
