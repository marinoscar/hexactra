// The PDF reader where the product runs it (E58.12, #1234). Every PDF an owner gave was PARSE_FAILED in production: the API image deleted
// the PDF parser (`unpdf`, once test-only) while every test ran against the full install. This spec keeps that from coming back:
//   * the Dockerfile never removes a dependency of the API;
//   * the realistic corpus (several producers, encrypted with an empty user password, object and cross-reference streams, CID fonts, a
//     700 KB bill) reads through the real extraction thread; CI reads it again on the compiled output (scripts/pdf-reader-check.sh, which
//     also takes the parser away and expects PARSER_UNAVAILABLE) and inside the built image (scripts/stack-smoke.sh);
//   * an internal failure is PARSER_UNAVAILABLE, logged with the error's name only and counted for the Doctor, never PARSE_FAILED.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { FILE_ERROR_SENTENCES, isFileToolError } from '@marinoscar/hexactra-files-agent';

import { FILES_SETTINGS_DEFAULTS } from '../src/agent-files/agent-files.settings';
import type { AgentFileMeta } from '../src/agent-files/agent-files.service';
import { parserUnavailableSinceStart, pdfSelfTest, readPdfOnce, selfTestPdf, SELF_TEST_TEXT } from '../src/agent-files/extract/self-test';
import { ExtractError, failureName } from '../src/agent-files/extract/types';
import { PdfReaderDoctorCheck } from '../src/agent-files/pdf-reader.doctor-check';

jest.setTimeout(120_000);

const CORPUS = join(__dirname, 'fixtures', 'file-read', 'pdf-corpus');
const corpus = readdirSync(CORPUS).filter((f) => f.endsWith('.pdf'));

describe('the API image keeps its PDF parser', () => {
  it('the Dockerfile removes no dependency of the API (it once removed unpdf)', () => {
    const docker = readFileSync(join(__dirname, '..', 'Dockerfile'), 'utf8').replace(/\\\n/g, ' ');
    const deps = Object.keys((JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { dependencies: Record<string, string> }).dependencies);
    expect(deps).toContain('unpdf');
    const removed = [...docker.matchAll(/^RUN\s+rm\s+-rf\s+(.*)$/gm)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean);
    expect(removed.length).toBeGreaterThan(0);
    // A whole package (`node_modules/<name>` or `node_modules/@scope/<name>`, nothing after it) is removed only if the API does not depend on it.
    const whole = removed.map((p) => /^node_modules\/((?:@[^/]+\/)?[^/*]+)\/?$/.exec(p)?.[1]).filter((n): n is string => !!n);
    expect(whole.filter((n) => deps.includes(n))).toEqual([]);
    expect(removed.some((p) => p.includes('unpdf'))).toBe(false);
  });
});

describe('the PDF reader in its thread', () => {
  it('reads its own self-test PDF', async () => {
    expect(Buffer.from(selfTestPdf()).toString('latin1')).toMatch(/^%PDF-1\.4\n[\s\S]*%%EOF\n$/);
    expect(await pdfSelfTest()).toMatchObject({ ok: true, pages: 1 });
  });

  it('reads the realistic corpus: every producer, encryption with an empty user password, object streams, CID fonts, 700 KB', async () => {
    expect(corpus.length).toBeGreaterThanOrEqual(10);
    expect(corpus).toEqual(expect.arrayContaining(['bill-700k.pdf', 'enc-aes256-empty-user.pdf', 'enc-rc4-empty-user.pdf', 'objstm-xrefstm.pdf', 'cid-truetype.pdf', 'cid-objstm-enc.pdf', 'fpdf2-truetype.pdf']));
    for (const name of corpus) {
      const r = await readPdfOnce(new Uint8Array(readFileSync(join(CORPUS, name))), 'Total amount due: $142.37');
      expect({ name, ...r }).toMatchObject({ name, ok: true });
    }
  });

  it('a PDF with bytes before its header is read (the header may start anywhere in the first 1 KB)', async () => {
    const shifted = Buffer.concat([Buffer.from('X'.repeat(300)), Buffer.from(selfTestPdf())]);
    expect(await readPdfOnce(new Uint8Array(shifted), SELF_TEST_TEXT)).toMatchObject({ ok: true });
  });

  it('a file that is not a PDF is still PARSE_FAILED: the file, not the reader', async () => {
    expect(await readPdfOnce(new Uint8Array(Buffer.from('%PDF-1.7\nnothing here at all')))).toMatchObject({ ok: false, code: 'PARSE_FAILED' });
  });
});

describe('PARSER_UNAVAILABLE', () => {
  it('names an internal error by its code or name, never its message', () => {
    expect(failureName(Object.assign(new Error('Cannot find module /secret/path/statement.pdf'), { code: 'MODULE_NOT_FOUND' }))).toBe('MODULE_NOT_FOUND');
    expect(failureName(new TypeError('the text of a file'))).toBe('TypeError');
    expect(failureName('a string with words')).toBe('unknown');
    expect(new ExtractError('PARSER_UNAVAILABLE', 'MODULE_NOT_FOUND')).toMatchObject({ code: 'PARSER_UNAVAILABLE', failure: 'MODULE_NOT_FOUND', message: 'PARSER_UNAVAILABLE' });
  });

  it('has its own sentence for the agent: not the file, do not fetch it again', () => {
    expect(FILE_ERROR_SENTENCES.PARSER_UNAVAILABLE).toContain('not a problem with the file');
    expect(FILE_ERROR_SENTENCES.PARSER_UNAVAILABLE).not.toBe(FILE_ERROR_SENTENCES.PARSE_FAILED);
  });

  it('the reader port answers PARSER_UNAVAILABLE, logs the error name only and counts it', async () => {
    jest.resetModules();
    jest.doMock('../src/agent-files/extract/file-text', () => ({
      extractFileText: async () => {
        throw new (jest.requireActual('../src/agent-files/extract/types') as typeof import('../src/agent-files/extract/types')).ExtractError('PARSER_UNAVAILABLE', 'MODULE_NOT_FOUND');
      },
    }));
    const { readerPort } = jest.requireActual('../src/runner/host/files/reader-port') as typeof import('../src/runner/host/files/reader-port');
    const selfTest = jest.requireActual('../src/agent-files/extract/self-test') as typeof import('../src/agent-files/extract/self-test');
    const before = selfTest.parserUnavailableSinceStart().count;
    const warn = jest.fn();
    const store = {
      settings: async () => FILES_SETTINGS_DEFAULTS,
      open: async () => ({ meta: { contentType: 'application/pdf', size: 4 } as AgentFileMeta, stream: Readable.from([Buffer.from('%PDF')]) }),
    };
    const err = await readerPort(store, { userId: 'u1' }, { warn })
      .extract('f1', { pageFrom: null, pageTo: null, sheet: null, maxRows: null, offset: 0, maxChars: 100 }, { signal: new AbortController().signal })
      .catch((e: unknown) => e);
    expect(isFileToolError(err)).toBe(true);
    expect((err as { code: string }).code).toBe('PARSER_UNAVAILABLE');
    expect(warn).toHaveBeenCalledWith('file_read: the file reader is unavailable (MODULE_NOT_FOUND)');
    expect(selfTest.parserUnavailableSinceStart()).toEqual({ count: before + 1, last: 'MODULE_NOT_FOUND' });
    jest.dontMock('../src/agent-files/extract/file-text');
  });
});

describe('the Doctor check files.pdf_reader', () => {
  it('registers itself and passes when the reader reads its self-test PDF', async () => {
    const registry = { register: jest.fn() };
    const check = new PdfReaderDoctorCheck(registry as never);
    check.onModuleInit();
    expect(registry.register).toHaveBeenCalledWith(check);
    expect(check.id).toBe('files.pdf_reader');
    const out = await check.run();
    expect(parserUnavailableSinceStart().count).toBe(0);
    expect(out).toMatchObject({ status: 'pass', data: { parserUnavailableSinceStart: 0 } });
  });
});
