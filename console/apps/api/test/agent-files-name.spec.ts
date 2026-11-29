// E57.2 (#1135): the name of a file the agent holds is sanitised by one rule list, shared with the extension through a generated
// copy (packages/contracts/file-name-rules.json).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { FILE_NAME_PATTERNS, FILE_NAME_STEPS } from '@app/shared/file-name';

import { DEFAULT_FILE_NAME, FILE_NAME_CASES, FILE_NAME_RULES_VERSION, MAX_FILE_NAME_LENGTH, RESERVED_DEVICE_NAMES, fileExtension, sanitiseFileName } from '../src/agent-files/file-name';

describe('sanitiseFileName', () => {
  it('keeps only the last path segment', () => {
    expect(sanitiseFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitiseFileName('..\\..\\Windows\\System32\\cmd.exe')).toBe('cmd.exe');
    expect(sanitiseFileName('/abs/olute/statement.pdf')).toBe('statement.pdf');
    expect(sanitiseFileName('folder/')).toBe(DEFAULT_FILE_NAME);
  });

  it('keeps an executable\'s name as it is: a name is data, and nothing here runs a file', () => {
    expect(sanitiseFileName('agnp.exe')).toBe('agnp.exe');
  });

  it('prefixes a reserved device name, whatever its case and extension', () => {
    expect(sanitiseFileName('CON.txt')).toBe('_CON.txt');
    expect(sanitiseFileName('con')).toBe('_con');
    expect(sanitiseFileName('Lpt9.tar.gz')).toBe('_Lpt9.tar.gz');
    for (const device of RESERVED_DEVICE_NAMES) expect(sanitiseFileName(device)).toBe(`_${device}`);
    expect(sanitiseFileName('CONTRACT.txt')).toBe('CONTRACT.txt');
  });

  it('clips a 600-character name to 200, keeping the extension', () => {
    const long = sanitiseFileName(`${'a'.repeat(600)}.pdf`);
    expect(long).toHaveLength(MAX_FILE_NAME_LENGTH);
    expect(long.endsWith('.pdf')).toBe(true);
    expect(sanitiseFileName('b'.repeat(600))).toHaveLength(MAX_FILE_NAME_LENGTH);
    // Never through the middle of a character outside the basic plane.
    const emoji = sanitiseFileName(`${'x'.repeat(195)}\u{1F4C4}\u{1F4C4}\u{1F4C4}.pdf`);
    expect(emoji.length).toBeLessThanOrEqual(MAX_FILE_NAME_LENGTH);
    // No lone surrogate: the clip never cuts through a character outside the basic plane.
    expect(emoji).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
    expect(emoji.endsWith('.pdf')).toBe(true);
  });

  it('turns an empty name, and a name of only dots, into "file"', () => {
    for (const empty of ['', '   ', '.', '...', '. . .', '\u0000', '‮', '/', '\\']) expect(sanitiseFileName(empty)).toBe('file');
    for (const notText of [undefined, null, 42, {}, []]) expect(sanitiseFileName(notText)).toBe('file');
  });

  it('removes leading dots, control characters, bidirectional controls and invisible characters', () => {
    expect(sanitiseFileName('.bashrc')).toBe('bashrc');
    expect(sanitiseFileName('...hidden.txt')).toBe('hidden.txt');
    expect(sanitiseFileName('a\u0000b\u0007c\u009f.txt')).toBe('abc.txt');
    // U+202E makes "invoice[RLO]gpj.exe" read as "invoiceexe.jpg".
    expect(sanitiseFileName('invoice‮gpj.exe')).toBe('invoicegpj.exe');
    expect(sanitiseFileName('a​b﻿c⁦d⁩.txt')).toBe('abcd.txt');
    expect(sanitiseFileName('line one\r\nline two.txt')).toBe('line one line two.txt');
  });

  it('keeps accents, CJK characters and an emoji', () => {
    expect(sanitiseFileName('Relevé de compte – mars.pdf')).toBe('Relevé de compte – mars.pdf');
    expect(sanitiseFileName('請求書 📄.pdf')).toBe('請求書 📄.pdf');
  });

  it('passes every shared case, is idempotent, and never returns a path, a control character or more than 200 characters', () => {
    const hostile = ['a/b\\c', '..', '‮‭', 'x'.repeat(5000), 'CON', ' . ', 'a\tb\nc', '<script>.html', '..\\..\\x', 'a'.repeat(199) + '\u{1F600}', 'ok.' + 'e'.repeat(40)];
    for (const input of [...FILE_NAME_CASES.map((c) => c.input), ...hostile]) {
      const out = sanitiseFileName(input);
      expect(out.length).toBeGreaterThan(0);
      expect(out.length).toBeLessThanOrEqual(MAX_FILE_NAME_LENGTH);
      expect(out).not.toMatch(/[\\/\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩<>:"|?*]/);
      expect(out.startsWith('.')).toBe(false);
      expect(sanitiseFileName(out)).toBe(out);
    }
    for (const c of FILE_NAME_CASES) expect(sanitiseFileName(c.input)).toBe(c.output);
  });

  it('reads the extension in lowercase, without the dot', () => {
    expect(fileExtension('Report.PDF')).toBe('pdf');
    expect(fileExtension('archive.tar.gz')).toBe('gz');
    expect(fileExtension('README')).toBe('');
    expect(fileExtension('odd.name with space')).toBe('');
  });
});

describe('the extension\'s copy of the rules', () => {
  // The repository root: test/ -> api -> apps -> console -> root.
  const file = join(__dirname, '..', '..', '..', '..', 'packages', 'contracts', 'file-name-rules.json');
  const doc = JSON.parse(readFileSync(file, 'utf8')) as {
    version: number;
    maxLength: number;
    defaultName: string;
    reservedDeviceNames: string[];
    steps: string[];
    patterns: Record<string, { source: string; flags: string }>;
    cases: { input: string; output: string }[];
  };

  it('is generated from the same rules (scripts/gen-file-name-rules.mjs; CI checks it is not stale)', () => {
    expect(doc.version).toBe(FILE_NAME_RULES_VERSION);
    expect(doc.maxLength).toBe(MAX_FILE_NAME_LENGTH);
    expect(doc.defaultName).toBe(DEFAULT_FILE_NAME);
    expect(doc.reservedDeviceNames).toEqual([...RESERVED_DEVICE_NAMES]);
    expect(doc.steps).toEqual([...FILE_NAME_STEPS]);
    expect(doc.patterns).toEqual(JSON.parse(JSON.stringify(FILE_NAME_PATTERNS)));
    expect(doc.cases).toEqual(FILE_NAME_CASES.map((c) => ({ input: c.input, output: c.output })));
  });
});
