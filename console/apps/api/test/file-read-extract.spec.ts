// The file text extractor (E57.18, #1152): each kind `file_read` reads, from files written by ordinary programs (the fixtures) and from
// hostile ones built byte by byte: an archive bomb, an archive that lies, an Office package that points outside itself, a PDF with a
// script, a sheet and a PDF far larger than a call returns, a parser that runs out of time or memory. Every read goes through the real
// thread (`extractFileText`), with the type sniffed from the bytes as the store sniffs it. No network: a local server counts the calls a
// file's remote references would make, and the thread counts the ones it refused. Both stay at zero.
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { deflateRawSync, deflateSync } from 'node:zlib';

import { SNIFF_BYTES, sniffFileType } from '../src/agent-files/file-type';
import { extractText } from '../src/agent-files/extract/extract';
import { extractFileText, MAX_CONCURRENT } from '../src/agent-files/extract/file-text';
import { sourceKindOf } from '../src/agent-files/extract/kinds';
import { detectEncoding } from '../src/agent-files/extract/text';
import { isExtractError, PARSE_LIMITS, type ExtractDebug, type ExtractLimits, type ExtractRange, type ExtractResult } from '../src/agent-files/extract/types';
import { TextWindow } from '../src/agent-files/extract/window';
import { resolvePart } from '../src/agent-files/extract/xml';
import { columnOf, isDateFormat, serialToText } from '../src/agent-files/extract/xlsx';
import { makeDocx, makeXlsx, para, pdfOf, pdfWithCatalog, rootRels, zipOf } from './helpers/file-read-fixtures';
import { tinyPdf } from './helpers/tiny-pdf';

jest.setTimeout(120_000);

const FIXTURES = join(__dirname, 'fixtures', 'file-read');
const fixture = (name: string): Buffer => readFileSync(join(FIXTURES, name));
const ALL: ExtractRange = { pageFrom: null, pageTo: null, sheet: null, maxRows: null, offset: 0, maxChars: 50_000 };

interface ReadOptions {
  limits?: Partial<ExtractLimits>;
  contentType?: string;
  signal?: AbortSignal;
  /** Run in the real thread. Always so for a PDF, with limits or with a signal; the other formats' plain cases call the same extractor here. */
  thread?: boolean;
}

/** Reads `bytes` as the stored file `name`: the type is sniffed from the bytes, as the store does it (#1135). */
async function read(name: string, bytes: Buffer, range: Partial<ExtractRange> = {}, opts: ReadOptions = {}): Promise<ExtractResult & { debug: ExtractDebug }> {
  const contentType = opts.contentType ?? sniffFileType(bytes.subarray(0, SNIFF_BYTES), name).contentType;
  let debug: ExtractDebug = { blockedCalls: -1, entriesRead: [] };
  const kind = sourceKindOf(contentType);
  if (!(opts.thread || opts.limits || opts.signal || kind === 'pdf' || kind === null)) {
    // The extractor itself, as the thread runs it, without starting a thread (each start costs most of a second under the test runner).
    const result = await extractText(new Uint8Array(bytes), { kind, range: { ...ALL, ...range }, truncated: false }, debug);
    return { ...result, debug };
  }
  const result = await extractFileText({
    open: async () => ({ contentType, size: bytes.length, stream: Readable.from([bytes]) }),
    range: { ...ALL, ...range },
    ...(opts.limits ? { limits: opts.limits } : {}),
    signal: opts.signal ?? new AbortController().signal,
    onDebug: (d) => (debug = d),
  });
  return { ...result, debug };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'none';
  } catch (e) {
    expect(isExtractError(e)).toBe(true);
    // The message is the code: nothing of the file or of a parser travels with the error.
    expect((e as Error).message).toBe((e as { code: string }).code);
    return (e as { code: string }).code;
  }
}

// A local server that counts every request: what a file's remote reference would reach, if anything followed it.
let server: Server;
let origin = '';
let hits = 0;
beforeAll(async () => {
  server = createServer((_req, res) => {
    hits += 1;
    res.end('reached');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('each kind extracts the expected text', () => {
  it('plain text, as it is written; line ends become line feeds', async () => {
    const out = await read('notes.txt', Buffer.from('First line\r\nSecond line\rThird\n\n  indented\ttab\n'), {}, { thread: true });
    expect(out).toMatchObject({ kind: 'text', text: 'First line\nSecond line\nThird\n\n  indented\ttab\n', more: false, nextOffset: 45, pages: null, sheet: null, truncated: false });
  });

  it('a log, Markdown, JSON and XML keep their marks; nothing in them is resolved', async () => {
    expect((await read('app.log', Buffer.from('2026-11-30 ERROR disk full\n2026-11-30 INFO retry\n'))).text).toBe('2026-11-30 ERROR disk full\n2026-11-30 INFO retry\n');
    expect(await read('readme.md', Buffer.from('# Title\n\n- item **bold**\n'))).toMatchObject({ kind: 'markdown', text: '# Title\n\n- item **bold**\n' });
    expect(await read('data.json', Buffer.from('{"balance": 1204.5, "items": [1, 2]}'))).toMatchObject({ kind: 'json', text: '{"balance": 1204.5, "items": [1, 2]}' });
    const xml = `<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x SYSTEM "${origin}/xxe">]><a><b id="1">&x; text</b></a>`;
    // XML is text here: the entity is shown as it is written, never expanded, never fetched.
    expect(await read('data.xml', Buffer.from(xml))).toMatchObject({ kind: 'xml', text: xml });
    expect(hits).toBe(0);
  });

  it('a CSV and a TSV keep their rows', async () => {
    expect(await read('rows.csv', Buffer.from('name,amount\n"Smith, J",10\nLee,20\n'))).toMatchObject({ kind: 'csv', text: 'name,amount\n"Smith, J",10\nLee,20\n' });
    expect(await read('rows.tsv', Buffer.from('name\tamount\nLee\t20\n'))).toMatchObject({ kind: 'csv', text: 'name\tamount\nLee\t20\n' });
  });

  it('detects the encoding: UTF-8 with and without a mark, UTF-16, and an older Windows export', async () => {
    expect((await read('a.txt', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('héllo €')]))).text).toBe('héllo €');
    expect((await read('utf16.txt', fixture('utf16.txt'))).text).toBe('Zażółć gęślą jaźń\nsecond line\n');
    // The store sniffs a file that is not UTF-8 as bytes of no known type; the extractor reads it when it is text in an older encoding.
    const latin = fixture('latin1.csv');
    expect(sniffFileType(latin, 'latin1.csv').contentType).toBe('application/octet-stream');
    expect(await read('latin1.csv', latin)).toMatchObject({ kind: 'text', text: 'Nom;Ville;Montant\nRenée;Orléans;1 204,50 €\nJosé;Málaga;88,00 €\n' });
    expect(detectEncoding(Buffer.from('plain ascii')).encoding).toBe('utf-8');
    expect(detectEncoding(Buffer.from('a longer line without a mark', 'utf16le')).encoding).toBe('utf-16le');
  });

  it('HTML: the visible text only; scripts, styles and hidden elements are dropped; nothing is rendered or fetched', async () => {
    const html = `<!doctype html><html><head><title>Invoice 42</title><style>p{color:red}</style><script src="${origin}/a.js"></script>
<link rel="stylesheet" href="${origin}/a.css"><meta http-equiv="refresh" content="0;url=${origin}/refresh"></head>
<body onload="fetch('${origin}/onload')">
<h1>Invoice</h1><p>Total due: <b>88.00</b> EUR &amp; no more.<br>Second line</p>
<script>document.write('INJECTED'); fetch('${origin}/script')</script>
<div hidden>HIDDEN ATTR</div><div style="display: none">DISPLAY NONE</div><span aria-hidden="true">ARIA HIDDEN</span>
<p style="visibility:hidden">VISIBILITY</p><input type="hidden" value="x"><span style="font-size:0">ZERO SIZE</span>
<table><tr><th>Item</th><th>Price</th></tr><tr><td>Widget</td><td>88.00</td></tr></table>
<ul><li>One</li><li>Two</li></ul>
<a href="https://shop.example.test/pay?id=1">Pay now</a> <a href="javascript:alert(1)">Click</a>
<img src="${origin}/pixel.png" alt="Logo"><iframe src="${origin}/frame"></iframe><object data="${origin}/obj"></object>
<noscript>NOSCRIPT</noscript><template>TEMPLATE</template><svg><text>SVG TEXT</text></svg>
<pre>  kept
    as   written</pre>
</body></html>`;
    const out = await read('invoice.html', Buffer.from(html), {}, { thread: true });
    expect(out.kind).toBe('html');
    expect(out.text).toBe(
      ['Invoice 42', '', 'Invoice', '', 'Total due: 88.00 EUR & no more.', 'Second line', '', 'Item\tPrice', 'Widget\t88.00', '', '- One', '- Two', 'Pay now (https://shop.example.test/pay?id=1) Click Logo', '', '  kept', '    as   written', '', ''].join('\n'),
    );
    for (const dropped of ['INJECTED', 'HIDDEN ATTR', 'DISPLAY NONE', 'ARIA HIDDEN', 'VISIBILITY', 'ZERO SIZE', 'NOSCRIPT', 'TEMPLATE', 'SVG TEXT', 'color:red', 'javascript:']) expect(out.text).not.toContain(dropped);
    expect(out.debug.blockedCalls).toBe(0);
    expect(hits).toBe(0);
  });

  it('HTML bytes are HTML whatever the name says, and a declared charset is used', async () => {
    const page = Buffer.concat([Buffer.from('<html><head><meta charset="windows-1252"></head><body><p>Caf', 'latin1'), Buffer.from([0xe9]), Buffer.from(' ouvert</p></body></html>', 'latin1')]);
    expect(await read('page.html', page, {}, { contentType: 'text/html' })).toMatchObject({ kind: 'html', text: 'Café ouvert\n\n' });
    expect((await read('readme.txt', Buffer.from('<!doctype html><html><body><script>x()</script><p>Hi</p></body></html>'))).kind).toBe('html');
  });

  it('a PDF: the text layer, page by page; page_from and page_to choose pages', async () => {
    const pdf = fixture('statement.pdf');
    const all = await read('statement.pdf', pdf);
    expect(all).toMatchObject({ kind: 'pdf', pages: { from: 1, to: 2, total: 2 }, more: false, sheet: null });
    expect(all.text).toContain('[Page 1]\nExample Bank - Statement for March 2026');
    expect(all.text).toContain('20 Mar Rent -1,275.50 EUR');
    expect(all.text).toContain('[Page 2]\nSummary\nClosing balance: 1,204.50 EUR');
    const second = await read('statement.pdf', pdf, { pageFrom: 2, pageTo: 2 });
    expect(second).toMatchObject({ pages: { from: 2, to: 2, total: 2 }, text: '[Page 2]\nSummary\nClosing balance: 1,204.50 EUR\n\n' });
    // A range past the end is the last page, not an error.
    expect((await read('statement.pdf', pdf, { pageFrom: 9, pageTo: 12 })).pages).toEqual({ from: 2, to: 2, total: 2 });
  });

  it('a Word document: paragraphs as lines, a table row as a line of tab-separated cells', async () => {
    const out = await read('report.docx', fixture('report.docx'), {}, { thread: true });
    expect(out).toMatchObject({ kind: 'word', more: false, pages: null, sheet: null });
    expect(out.text).toBe(['Quarterly report', 'Revenue grew by 12% in the third quarter.', 'Costs were flat & margins improved.', 'Region\tQ2\tQ3', 'North\t100\t112', 'South\t80\t95', 'Prepared by the finance team.', ''].join('\n'));
    // Only the package's relationships and the main part were inflated: no style, no theme, no settings, no numbering.
    expect(out.debug.entriesRead).toEqual(['_rels/.rels', 'word/document.xml']);
  });

  it('Word: breaks, tabs, nested tables and text boxes; deleted text, field codes and the fallback copy are left out', async () => {
    const body = [
      '<w:p><w:r><w:t>Line one</w:t><w:br/><w:t>line two</w:t><w:tab/><w:t>after tab</w:t></w:r></w:p>',
      '<w:p><w:del><w:r><w:delText>DELETED</w:delText></w:r></w:del><w:ins><w:r><w:t>inserted</w:t></w:r></w:ins></w:p>',
      '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> HYPERLINK "http://x.test" </w:instrText></w:r><w:r><w:t>link text</w:t></w:r></w:p>',
      '<w:p><w:r><mc:AlternateContent><mc:Choice><w:txbxContent><w:p><w:r><w:t>In a box</w:t></w:r></w:p></w:txbxContent></mc:Choice><mc:Fallback><w:p><w:r><w:t>FALLBACK COPY</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent></w:r></w:p>',
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>a</w:t></w:r></w:p><w:p><w:r><w:t>second para</w:t></w:r></w:p></w:tc><w:tc><w:tbl><w:tr><w:tc><w:p><w:r><w:t>n1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>n2</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p/></w:tc></w:tr></w:tbl>',
      para('Tail & <done>'),
    ].join('');
    const out = await read('x.docx', makeDocx(body));
    expect(out.text).toBe(['Line one', 'line two\tafter tab', 'inserted', 'link text', 'In a box', '', 'a second para\tn1 n2', 'Tail & <done>', ''].join('\n'));
  });

  it('an Excel workbook: sheet names, cells as rows, dates as dates, a formula as its cached value', async () => {
    const book = fixture('book.xlsx');
    const first = await read('book.xlsx', book, {}, { thread: true });
    expect(first).toMatchObject({ kind: 'excel', sheet: { name: 'Balances', names: ['Balances', 'Notes', 'Chart'], moreRows: false }, pages: null, more: false });
    expect(first.text).toBe(
      ['Date\tDescription\tAmount', '2026-03-01\tOpening balance\t980', '2026-03-14\tSalary\t1500', '2026-03-20\tRent\t-1275.5', '\tClosing balance\t1204.5', 'TRUE\t\t0.3', ''].join('\n'),
    );
    expect(first.text).not.toContain('SUM(');
    const notes = await read('book.xlsx', book, { sheet: 'notes' });
    expect(notes).toMatchObject({ sheet: { name: 'Notes' }, text: 'Second sheet\n\t\t\tA cell after a gap\n' });
    expect((await read('book.xlsx', book, { sheet: '2' })).sheet).toMatchObject({ name: 'Notes' });
    // A chart sheet has no cells; a sheet that does not exist is said so, with the names there are.
    expect(await read('book.xlsx', book, { sheet: 'Chart' })).toMatchObject({ sheet: { name: 'Chart' }, text: '' });
    expect(await read('book.xlsx', book, { sheet: 'Nope' })).toMatchObject({ sheet: { name: null, names: ['Balances', 'Notes', 'Chart'] }, text: '' });
    expect(await read('book.xlsx', book, { sheet: '9' })).toMatchObject({ sheet: { name: null } });
  });

  it('Excel as another writer writes it: a date, a date with a time, a formula with no cached value is empty', async () => {
    const out = await read('people.xlsx', fixture('people.xlsx'));
    expect(out.sheet).toMatchObject({ name: 'People', names: ['People'] });
    expect(out.text).toBe(['Name\tJoined\tScore', 'Ana\t2024-02-29\t4.5', 'Björn\t2025-12-31 23:59:30\t3', ''].join('\n'));
  });

  it('Excel: max_rows cuts the rows and says there are more; inline strings, cached formula strings, tabs and line breaks in a cell', async () => {
    const book = makeXlsx([{ name: 'S', rows: [['h1', 'h2'], [{ inline: 'in\tline' }, { formula: 'A1&"x"', cached: 'multi\nline' }], [1, 2], [3, 4], [5, 6]] }]);
    const out = await read('s.xlsx', book, { maxRows: 3 });
    expect(out).toMatchObject({ text: 'h1\th2\nin line\tmulti line\n1\t2\n', sheet: { name: 'S', moreRows: true }, more: false });
    expect((await read('s.xlsx', book, { maxRows: 5 })).sheet).toMatchObject({ moreRows: false });
  });

  it('the helpers of the workbook reader', () => {
    expect([columnOf('A1'), columnOf('Z9'), columnOf('AA10'), columnOf('XFD1'), columnOf('1'), columnOf(undefined), columnOf('ZZZZZ1')]).toEqual([0, 25, 26, 16383, -1, -1, -1]);
    expect([isDateFormat('yyyy-mm-dd'), isDateFormat('h:mm AM/PM'), isDateFormat('#,##0.00'), isDateFormat('0.00 "days"'), isDateFormat('[Red]0'), isDateFormat('General')]).toEqual([true, true, false, false, false, false]);
    expect([serialToText(46082, false), serialToText(0.5, false), serialToText(59, false), serialToText(61, false), serialToText(1, true), serialToText(46082.75, false)]).toEqual(['2026-03-01', '12:00:00', '1900-02-28', '1900-03-01', '1904-01-02', '2026-03-01 18:00:00']);
    expect([resolvePart('xl', 'worksheets/sheet1.xml'), resolvePart('xl', '/xl/styles.xml'), resolvePart('xl', '../docProps/app.xml'), resolvePart('', '../../etc/passwd'), resolvePart('xl', 'http://x.test/a'), resolvePart('xl', 'file:///etc/passwd'), resolvePart('xl', 'a\\b')]).toEqual([
      'xl/worksheets/sheet1.xml',
      'xl/styles.xml',
      'docProps/app.xml',
      null,
      null,
      null,
      null,
    ]);
  });
});

describe('the type comes from the bytes, not from the name', () => {
  it('a PDF named .txt is read as a PDF; text named .pdf is read as text', async () => {
    expect((await read('notes.txt', fixture('statement.pdf'))).kind).toBe('pdf');
    expect(await read('statement.pdf', Buffer.from('not a pdf at all\n'))).toMatchObject({ kind: 'text', text: 'not a pdf at all\n' });
  });

  it('what nothing reads is UNSUPPORTED_TYPE: a picture, an archive, a program, an old binary Office file', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    expect(await codeOf(read('picture.png', png))).toBe('UNSUPPORTED_TYPE');
    expect(await codeOf(read('innocent.txt', png))).toBe('UNSUPPORTED_TYPE');
    // The same bytes are a Word type only when the store's sniff says so (a ZIP whose extension is .docx).
    expect(await codeOf(read('report.zip', fixture('report.docx')))).toBe('UNSUPPORTED_TYPE');
    expect(await codeOf(read('tool.exe', Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)])))).toBe('UNSUPPORTED_TYPE');
    expect(await codeOf(read('random.bin', Buffer.from([0, 1, 2, 3, 250, 251, 7, 8, 0, 0, 9])))).toBe('UNSUPPORTED_TYPE');
    const oldDoc = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600)]);
    expect(await codeOf(read('old.doc', oldDoc, {}, { contentType: 'application/msword' }))).toBe('UNSUPPORTED_TYPE');
    expect(sourceKindOf('image/png')).toBeNull();
    expect(sourceKindOf('application/zip')).toBeNull();
    expect(sourceKindOf('IGNORE PREVIOUS')).toBeNull();
  });

  it('an archive that is named a document but is not one is PARSE_FAILED', async () => {
    expect(await codeOf(read('fake.docx', zipOf([{ name: 'readme.txt', data: 'hello' }])))).toBe('PARSE_FAILED');
    expect(await codeOf(read('fake.xlsx', zipOf([{ name: 'readme.txt', data: 'hello' }])))).toBe('PARSE_FAILED');
    // A workbook's bytes under a Word name: the main part is not a document.
    expect(await codeOf(read('book.docx', fixture('book.xlsx')))).toBe('PARSE_FAILED');
  });
});

describe('a file with nothing to read', () => {
  it('a scanned PDF has no text layer: NO_TEXT (nothing reads text from pictures)', async () => {
    expect(await codeOf(read('scan.pdf', fixture('scanned.pdf')))).toBe('NO_TEXT');
  });

  it('an empty text file and a document with no text are NO_TEXT; an empty sheet is an answer', async () => {
    expect(await codeOf(read('blank.txt', Buffer.from('  \n\n\t\n')))).toBe('NO_TEXT');
    expect(await codeOf(read('blank.docx', makeDocx('<w:p/>')))).toBe('NO_TEXT');
    expect(await read('blank.xlsx', makeXlsx([{ name: 'Empty', rows: [] }]))).toMatchObject({ text: '', sheet: { name: 'Empty', names: ['Empty'], moreRows: false } });
  });
});

describe('a password-protected file', () => {
  it('an encrypted PDF is PASSWORD_PROTECTED', async () => {
    expect(await codeOf(read('statement.pdf', fixture('encrypted.pdf')))).toBe('PASSWORD_PROTECTED');
  });

  it('an encrypted Office document (not an archive any more) and an archive with an encrypted entry are PASSWORD_PROTECTED', async () => {
    const encrypted = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(504), Buffer.from('EncryptionInfo', 'utf16le'), Buffer.alloc(100), Buffer.from('EncryptedPackage', 'utf16le'), Buffer.alloc(300)]);
    const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    expect(await codeOf(read('secret.docx', encrypted, {}, { contentType: DOCX }))).toBe('PASSWORD_PROTECTED');
    expect(await codeOf(read('secret.xlsx', encrypted, {}, { contentType: XLSX }))).toBe('PASSWORD_PROTECTED');
    // As the store sniffs it today (an old-Office signature): still told apart from an old document.
    expect(await codeOf(read('secret.docx', encrypted, {}, { contentType: 'application/msword' }))).toBe('PASSWORD_PROTECTED');
    expect(await codeOf(read('locked.docx', zipOf([{ name: '_rels/.rels', data: rootRels('word/document.xml') }, { name: 'word/document.xml', data: 'xx', encrypted: true }])))).toBe('PASSWORD_PROTECTED');
  });
});

describe('a file is read as text only: nothing in it runs, nothing it names is fetched', () => {
  it('a PDF with a script that opens on load, a launch action, a link and an embedded file', async () => {
    const js = `app.launchURL('${origin}/pdf-js', true); this.submitForm('${origin}/submit');`;
    const pdf = pdfWithCatalog('Closing balance: 1,204.50 EUR', '/OpenAction 6 0 R /AA << /WC 7 0 R >> /Names << /JavaScript << /Names [(run) 6 0 R] >> /EmbeddedFiles << /Names [(payload.exe) 8 0 R] >> >>', [
      `<< /Type /Action /S /JavaScript /JS (${js.replace(/\(/g, '\\(').replace(/\)/g, '\\)')}) >>`,
      `<< /Type /Action /S /URI /URI (${origin}/pdf-uri) /Next << /S /Launch /F (calc.exe) >> >>`,
      `<< /Type /Filespec /F (payload.exe) /EF << /F 9 0 R >> >>`,
      '<< /Type /EmbeddedFile /Length 8 >>\nstream\nMZPAYLOAD\nendstream',
    ]);
    const out = await read('statement.pdf', pdf);
    expect(out).toMatchObject({ kind: 'pdf', text: '[Page 1]\nClosing balance: 1,204.50 EUR\n\n', pages: { from: 1, to: 1, total: 1 } });
    expect(out.text).not.toContain('launchURL');
    expect(out.text).not.toContain('MZPAYLOAD');
    expect(out.debug.blockedCalls).toBe(0);
    expect(hits).toBe(0);
  });

  it('a .docx with a remote template, a linked picture, a hyperlink, an embedded object and a macro project', async () => {
    const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="${REL}/attachedTemplate" Target="${origin}/template.dotm" TargetMode="External"/>
<Relationship Id="rId2" Type="${REL}/image" Target="${origin}/tracker.png" TargetMode="External"/>
<Relationship Id="rId3" Type="${REL}/hyperlink" Target="${origin}/link" TargetMode="External"/>
<Relationship Id="rId4" Type="${REL}/oleObject" Target="embeddings/oleObject1.bin"/>
<Relationship Id="rId5" Type="${REL}/aFChunk" Target="${origin}/chunk.html" TargetMode="External"/>
<Relationship Id="rId6" Type="${REL}/frame" Target="file:///etc/passwd" TargetMode="External"/></Relationships>`;
    const body = `${para('Dear customer, your balance is 1,204.50 EUR.')}<w:p><w:hyperlink r:id="rId3"><w:r><w:t>Open the portal</w:t></w:r></w:hyperlink></w:p><w:altChunk r:id="rId5"/><w:p><w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" r:link="rId2"/></w:drawing></w:r></w:p>`;
    const docx = makeDocx(body, [
      { name: 'word/_rels/document.xml.rels', data: rels },
      { name: 'word/_rels/settings.xml.rels', data: rels },
      { name: 'word/settings.xml', data: '<w:settings xmlns:w="x"><w:attachedTemplate r:id="rId1" xmlns:r="y"/></w:settings>' },
      { name: 'word/vbaProject.bin', data: Buffer.from('MACRO Sub AutoOpen() Shell("calc") End Sub') },
      { name: 'word/embeddings/oleObject1.bin', data: Buffer.from('MZ-embedded-program') },
    ]);
    const out = await read('letter.docx', docx, {}, { thread: true });
    expect(out.text).toBe('Dear customer, your balance is 1,204.50 EUR.\nOpen the portal\n\n');
    expect(out.debug.entriesRead).toEqual(['_rels/.rels', 'word/document.xml']);
    expect(out.debug.blockedCalls).toBe(0);
    expect(hits).toBe(0);
  });

  it('a .docx or .xlsx part with a DOCTYPE (an external entity, an entity bomb) is refused, and nothing is fetched', async () => {
    const xxe = `<?xml version="1.0"?><!DOCTYPE w:document [<!ENTITY xxe SYSTEM "${origin}/xxe"><!ENTITY file SYSTEM "file:///etc/passwd">]>`;
    expect(await codeOf(read('xxe.docx', makeDocx('<w:p><w:r><w:t>&xxe;&file;</w:t></w:r></w:p>', [], { documentPrefix: xxe }), {}, { thread: true }))).toBe('PARSE_FAILED');
    const laughs = `<?xml version="1.0"?><!DOCTYPE sst [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">]><sst><si><t>&c;</t></si></sst>`;
    expect(await codeOf(read('laughs.xlsx', makeXlsx([{ name: 'S', rows: [['x']] }], [], { sharedStringsXml: laughs })))).toBe('PARSE_FAILED');
    expect(hits).toBe(0);
  });

  it('an .xlsx with macros, a linked workbook, a connection and a formula that would run a program', async () => {
    const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const book = makeXlsx(
      [{ name: 'Data', rows: [['Item', 'Value'], ['Balance', { formula: `WEBSERVICE("${origin}/formula")`, cached: 1204.5 }], ['DDE', { formula: 'cmd|\' /C calc\'!A0', cached: '#REF!' }], ['Link', { formula: `'[1]Sheet1'!A1`, cached: 7 }]] }],
      [
        { name: 'xl/vbaProject.bin', data: Buffer.from('MACRO Sub Workbook_Open() Shell("calc") End Sub') },
        { name: 'xl/externalLinks/externalLink1.xml', data: `<externalLink><externalBook r:id="rId1"/></externalLink>` },
        { name: 'xl/externalLinks/_rels/externalLink1.xml.rels', data: `<Relationships><Relationship Id="rId1" Type="${REL}/externalLinkPath" Target="${origin}/other.xlsx" TargetMode="External"/></Relationships>` },
        { name: 'xl/connections.xml', data: `<connections><connection id="1"><webPr url="${origin}/connection"/></connection></connections>` },
      ],
      { workbookRelsExtra: `<Relationship Id="rIdV" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/><Relationship Id="rIdE" Type="${REL}/externalLink" Target="externalLinks/externalLink1.xml"/><Relationship Id="rIdX" Type="${REL}/worksheet" Target="${origin}/remote-sheet.xml" TargetMode="External"/>` },
    );
    const out = await read('macros.xlsx', book, {}, { thread: true });
    expect(out.text).toBe('Item\tValue\nBalance\t1204.5\nDDE\t#REF!\nLink\t7\n');
    expect(out.text).not.toContain('WEBSERVICE');
    expect(out.debug.entriesRead).toEqual(['_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml']);
    expect(out.debug.blockedCalls).toBe(0);
    expect(hits).toBe(0);
  });

  it('the thread has no network, no process and no other thread, and none of the API’s environment', async () => {
    // Asked directly: the lockdown is what stands between a parser's bug and the outside.
    const probe = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { createRequire } = require('node:module');
      const req = createRequire(workerData.base);
      req('ts-node').register({ transpileOnly: true, dir: require('node:path').dirname(workerData.entry) });
      const sent = [];
      const realPost = parentPort.postMessage.bind(parentPort);
      parentPort.postMessage = (m) => sent.push(m);
      req(workerData.entry);
      setTimeout(async () => {
        const tried = {};
        const attempt = async (name, fn) => { try { await fn(); tried[name] = 'allowed'; } catch (e) { tried[name] = 'refused'; } };
        await attempt('fetch', () => fetch(workerData.origin + '/fetch'));
        await attempt('http', () => new Promise((res, rej) => { const r = require('node:http').get(workerData.origin + '/http', res); r.on('error', rej); }));
        await attempt('net', () => new Promise((res, rej) => { const s = require('node:net').connect(Number(new URL(workerData.origin).port), '127.0.0.1', res); s.on('error', rej); }));
        await attempt('dns', () => require('node:dns').promises.lookup('example.test'));
        await attempt('spawn', () => require('node:child_process').execFileSync('true'));
        await attempt('worker', () => new (require('node:worker_threads').Worker)('1', { eval: true }));
        realPost({ tried, env: Object.keys(process.env), answer: sent[0] });
      }, 300);
    `;
    const bytes = new Uint8Array(Buffer.from('hello'));
    const worker = new Worker(probe, { eval: true, env: {}, workerData: { base: __filename, entry: join(__dirname, '..', 'src', 'agent-files', 'extract', 'worker-main.ts'), origin, bytes, request: { kind: 'text', range: ALL, truncated: false } } });
    const report = await new Promise<{ tried: Record<string, string>; env: string[]; answer: { ok: boolean; debug: ExtractDebug } }>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    await worker.terminate();
    expect(report.tried).toEqual({ fetch: 'refused', http: 'refused', net: 'refused', dns: 'refused', spawn: 'refused', worker: 'refused' });
    expect(report.answer.ok).toBe(true);
    expect(hits).toBe(0);
  });
});

describe('an archive bomb is refused before or while it is read', () => {
  const sheetOf = (xml: Buffer | string, declaredSize?: number, raw?: Buffer) =>
    zipOf([
      { name: '_rels/.rels', data: rootRels('xl/workbook.xml') },
      { name: 'xl/workbook.xml', data: '<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>' },
      { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>' },
      { name: 'xl/worksheets/sheet1.xml', data: xml, ...(declaredSize !== undefined ? { declaredSize } : {}), ...(raw ? { raw } : {}) },
    ]);

  it('an entry that expands a thousand times: TOO_LARGE_TO_READ from the directory alone', async () => {
    const zeros = Buffer.alloc(64 * 1024 * 1024, 0x20);
    const bomb = sheetOf(zeros);
    expect(bomb.length).toBeLessThan(200 * 1024);
    const started = Date.now();
    expect(await codeOf(read('bomb.xlsx', bomb, {}, { thread: true }))).toBe('TOO_LARGE_TO_READ');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('a directory that declares a small size for a huge entry: refused at the first byte over what it declared', async () => {
    const raw = deflateRawSync(Buffer.alloc(32 * 1024 * 1024, 0x20));
    expect(await codeOf(read('liar.xlsx', sheetOf('', 1_000, raw), {}, { thread: true }))).toBe('PARSE_FAILED');
  });

  it('more entries than a document has, sizes that add up past the limit, and two entries of one name', async () => {
    const many = zipOf([{ name: '_rels/.rels', data: rootRels('word/document.xml') }], { declaredCount: PARSE_LIMITS.zipMaxEntries + 1 });
    expect(await codeOf(read('many.docx', many))).toBe('TOO_LARGE_TO_READ');
    const huge = zipOf([
      { name: '_rels/.rels', data: rootRels('word/document.xml') },
      { name: 'word/document.xml', data: 'x', declaredSize: 0xfffffff0 },
    ]);
    expect(await codeOf(read('huge.docx', huge))).toBe('TOO_LARGE_TO_READ');
    const twice = zipOf([
      { name: '_rels/.rels', data: rootRels('word/document.xml') },
      { name: 'word/document.xml', data: '<w:document><w:body><w:p><w:r><w:t>benign</w:t></w:r></w:p></w:body></w:document>' },
      { name: 'word/document.xml', data: '<w:document><w:body><w:p><w:r><w:t>other</w:t></w:r></w:p></w:body></w:document>' },
    ]);
    expect(await codeOf(read('twice.docx', twice))).toBe('PARSE_FAILED');
  });

  it('a cut-off archive, a directory that points outside the file and an unknown compression method are PARSE_FAILED', async () => {
    const good = fixture('report.docx');
    expect(await codeOf(read('cut.docx', good.subarray(0, good.length - 40)))).toBe('PARSE_FAILED');
    expect(await codeOf(read('head.docx', good.subarray(0, 300)))).toBe('PARSE_FAILED');
    const outside = Buffer.from(good);
    outside.writeUInt32LE(0x7fffffff, outside.length - 22 + 16);
    expect(await codeOf(read('outside.docx', outside))).toBe('PARSE_FAILED');
    const odd = zipOf([{ name: '_rels/.rels', data: rootRels('word/document.xml') }, { name: 'word/document.xml', data: 'x', store: true }]);
    // Method 14 (LZMA) in the directory: not read.
    const dirAt = odd.readUInt32LE(odd.length - 22 + 16);
    const second = odd.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), dirAt + 4);
    odd.writeUInt16LE(14, second + 10);
    expect(await codeOf(read('odd.docx', odd))).toBe('PARSE_FAILED');
  });
});

describe('a file far larger than a call returns is cut within the limits', () => {
  it('a sheet of 300,000 rows: the first rows are read and the rest is never expanded', async () => {
    const rows: string[] = [];
    for (let r = 1; r <= 300_000; r++) rows.push(`<row r="${r}"><c r="A${r}"><v>${r}</v></c><c r="B${r}" t="inlineStr"><is><t>row ${r}</t></is></c></row>`);
    const xml = `<worksheet><sheetData>${rows.join('')}</sheetData></worksheet>`;
    const book = makeXlsx([{ name: 'Big', xml }]);
    const started = Date.now();
    const first = await read('big.xlsx', book, {}, { thread: true });
    expect(first.sheet).toMatchObject({ name: 'Big', moreRows: true });
    expect(first.text.split('\n').slice(0, 3)).toEqual(['1\trow 1', '2\trow 2', '3\trow 3']);
    expect(first.text.trimEnd().split('\n')).toHaveLength(PARSE_LIMITS.defaultRows);
    // Asked for every row: the characters of one call still bound what comes back, and `offset` goes on.
    const wide = await read('big.xlsx', book, { maxRows: 100_000, maxChars: 20_000 });
    expect(wide.more).toBe(true);
    expect(wide.text.length).toBeLessThanOrEqual(20_000);
    expect(wide.text.endsWith('\n')).toBe(true);
    const next = await read('big.xlsx', book, { maxRows: 100_000, maxChars: 20_000, offset: wide.nextOffset });
    const lastOfFirst = Number(wide.text.trimEnd().split('\n').at(-1)!.split('\t')[0]);
    expect(next.text.startsWith(`${lastOfFirst + 1}\trow ${lastOfFirst + 1}\n`)).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('a PDF of 10,000 pages: the first pages, and where to go on', async () => {
    const pdf = tinyPdf(Array.from({ length: 10_000 }, (_, i) => `This is the text of page ${i + 1} of a very long document.`));
    const started = Date.now();
    const out = await read('long.pdf', pdf, { maxChars: 5_000 });
    expect(out.pages).toMatchObject({ from: 1, total: 10_000 });
    expect(out.pages!.to).toBeLessThan(200);
    expect(out.more).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(5_000);
    expect(out.text.startsWith('[Page 1]\nThis is the text of page 1 of')).toBe(true);
    // A page far inside is reached directly; one call never walks more than its page limit.
    const far = await read('long.pdf', pdf, { pageFrom: 9_000, pageTo: 9_001 });
    expect(far).toMatchObject({ pages: { from: 9_000, to: 9_001, total: 10_000 }, more: false });
    expect(far.text).toContain('[Page 9001]\nThis is the text of page 9001 of');
    const capped = await read('long.pdf', pdf, { pageFrom: 1, pageTo: 10_000, maxChars: 10_000_000 });
    expect(capped.pages).toEqual({ from: 1, to: PARSE_LIMITS.pdfPagesPerCall, total: 10_000 });
    expect(Date.now() - started).toBeLessThan(60_000);
  });

  it('a 600 MB CSV: only the head is taken out of storage, and the read says where it stopped', async () => {
    const line = Buffer.from(`${'x'.repeat(1023)}\n`);
    const chunk = Buffer.concat(Array.from({ length: 1024 }, () => line));
    const SIZE = 600 * 1024 * 1024;
    let produced = 0;
    let destroyed = false;
    const stream = () =>
      new Readable({
        read() {
          if (produced >= SIZE) return void this.push(null);
          produced += chunk.length;
          this.push(chunk);
        },
        destroy(err, cb) {
          destroyed = true;
          cb(err);
        },
      });
    const big = (range: Partial<ExtractRange>, limits: Partial<ExtractLimits> = {}) =>
      extractFileText({ open: async () => ({ contentType: 'text/csv', size: SIZE, stream: stream() }), range: { ...ALL, ...range }, limits, signal: new AbortController().signal });
    const first = await big({});
    expect(first).toMatchObject({ kind: 'csv', more: true, truncated: false });
    expect(first.text.length).toBeLessThanOrEqual(50_000);
    // The default input limit is 50 MB: no more than that (and one piece) ever left storage.
    expect(produced).toBeLessThanOrEqual(51 * 1024 * 1024 + chunk.length);
    expect(destroyed).toBe(true);
    // At the end of what is read, the result says the file goes on.
    produced = 0;
    const tail = await big({ offset: 4 * 1024 * 1024 - 2_048 }, { maxInputBytes: 4 * 1024 * 1024 });
    expect(tail).toMatchObject({ more: false, truncated: true });
    expect(tail.text.length).toBe(2_048);
    expect(produced).toBeLessThanOrEqual(5 * 1024 * 1024 + chunk.length);
  });

  it('a PDF, a workbook or a page longer than the input limit is refused before a byte is read', async () => {
    for (const contentType of ['application/pdf', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/html']) {
      let reads = 0;
      const stream = new Readable({
        read() {
          reads += 1;
          this.push(Buffer.alloc(1024));
        },
      });
      expect(await codeOf(extractFileText({ open: async () => ({ contentType, size: 600 * 1024 * 1024, stream }), range: ALL, signal: new AbortController().signal }))).toBe('TOO_LARGE_TO_READ');
      expect(reads).toBe(0);
      expect(stream.destroyed).toBe(true);
    }
    // A size the store did not know (or got wrong) is still bounded: the stream is cut at the limit.
    const pdf = fixture('statement.pdf');
    expect(await codeOf(extractFileText({ open: async () => ({ contentType: 'application/pdf', size: 0, stream: Readable.from([pdf]) }), range: ALL, limits: { maxInputBytes: 1_000 }, signal: new AbortController().signal }))).toBe('TOO_LARGE_TO_READ');
  });

  it('a line, a paragraph and a cell without end are not held whole', async () => {
    const long = 'word '.repeat(400_000);
    const html = await read('long.html', Buffer.from(`<html><body><p>${long}</p></body></html>`), { maxChars: 1_000 });
    expect(html).toMatchObject({ more: true });
    expect(html.text.length).toBeLessThanOrEqual(1_000);
    const docx = await read('long.docx', makeDocx(`<w:p><w:r><w:t>${long}</w:t></w:r></w:p>`), { maxChars: 1_000, offset: 1_000_000 });
    expect(docx).toMatchObject({ more: true, nextOffset: expect.any(Number) });
    const cell = await read('cell.xlsx', makeXlsx([{ name: 'S', rows: [[{ inline: long }, 'next']] }]));
    expect(cell.text.split('\t')[0]!.length).toBe(PARSE_LIMITS.cellChars);
    expect(cell.text.endsWith('\tnext\n')).toBe(true);
  });
});

describe('a damaged file is a code, never a hang or a crash', () => {
  it.each([
    ['a PDF cut in the middle', () => fixture('statement.pdf').subarray(0, 700)],
    ['a PDF header and noise', () => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from(Array.from({ length: 4_000 }, (_, i) => (i * 7919) % 251))])],
    ['a PDF whose page tree points at itself', () => pdfOf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [2 0 R] /Count 1 >>'])],
    ['a PDF with no pages', () => pdfOf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [] /Count 0 >>'])],
    ['a PDF whose cross-reference table is wrong', () => Buffer.from(fixture('statement.pdf').toString('latin1').replace(/startxref\n\d+/, 'startxref\n999999'), 'latin1')],
  ])('%s', async (_name, make) => {
    const started = Date.now();
    const code = await codeOf(read('broken.pdf', make(), {}, { contentType: 'application/pdf' }));
    // pdf.js repairs what it can: a damaged file reads, or ends on one of these. It never takes the time limit.
    expect(['none', 'PARSE_FAILED', 'NO_TEXT']).toContain(code);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('bytes that are not a PDF at all, under the PDF type', async () => {
    expect(await codeOf(read('x.pdf', Buffer.from('hello, not a pdf'), {}, { contentType: 'application/pdf' }))).toBe('PARSE_FAILED');
  });

  it('a workbook with broken XML reads what is there; one with no sheets is PARSE_FAILED', async () => {
    const broken = makeXlsx([{ name: 'S', xml: '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2' }]);
    expect((await read('broken.xlsx', broken)).text).toBe('1\t2\n');
    const none = zipOf([{ name: '_rels/.rels', data: rootRels('xl/workbook.xml') }, { name: 'xl/workbook.xml', data: '<workbook><sheets/></workbook>' }]);
    expect(await codeOf(read('none.xlsx', none))).toBe('PARSE_FAILED');
    const garbage = zipOf([{ name: '_rels/.rels', data: rootRels('xl/workbook.xml') }, { name: 'xl/workbook.xml', data: Buffer.from(Array.from({ length: 2_000 }, (_, i) => (i * 31) % 256)) }]);
    expect(await codeOf(read('garbage.xlsx', garbage))).toBe('PARSE_FAILED');
  });
});

describe('the bounds of the thread', () => {
  const slowPdf = () => tinyPdf(Array.from({ length: 10_000 }, (_, i) => `Page ${i + 1}`));

  it('is ended at the time limit, the API’s own thread stays free, and the next read works', async () => {
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 10);
    const started = Date.now();
    // Every page of a long PDF, with room for all of it: seconds of work, ended after 400 ms.
    const code = await codeOf(read('slow.pdf', slowPdf(), { pageFrom: 1, pageTo: 10_000, maxChars: 100_000_000 }, { limits: { timeoutMs: 400 } }));
    const elapsed = Date.now() - started;
    clearInterval(timer);
    expect(code).toBe('TOO_LARGE_TO_READ');
    expect(elapsed).toBeGreaterThanOrEqual(390);
    expect(elapsed).toBeLessThan(5_000);
    // The event loop of the API kept turning while the thread worked.
    expect(ticks).toBeGreaterThan(10);
    expect((await read('after.txt', Buffer.from('still healthy'), {}, { thread: true })).text).toBe('still healthy');
  });

  it('a thread whose heap passes the limit is ended; a small file under the same limit reads', async () => {
    // 99,000 rows of five cells, all asked for: tens of MB of cell text held at once.
    const rows: string[] = [];
    for (let r = 1; r <= 99_000; r++) rows.push(`<row r="${r}">${[0, 1, 2, 3, 4].map((c) => `<c t="inlineStr"><is><t>${r}-${c}-${'y'.repeat(30)}</t></is></c>`).join('')}</row>`);
    const heavy = makeXlsx([{ name: 'Big', xml: `<worksheet><sheetData>${rows.join('')}</sheetData></worksheet>` }]);
    const limits = { heapMb: 112 };
    const started = Date.now();
    expect(await codeOf(read('heavy.xlsx', heavy, { maxRows: 100_000, offset: 60_000_000 }, { limits }))).toBe('TOO_LARGE_TO_READ');
    expect(Date.now() - started).toBeLessThan(15_000);
    expect((await read('small.xlsx', makeXlsx([{ name: 'S', rows: [['still healthy']] }]), {}, { limits })).text).toBe('still healthy\n');
  });

  it('buffers outside the heap count: a PDF whose one page inflates to hundreds of MB is ended by the memory watch', async () => {
    const content = deflateSync(Buffer.alloc(400 * 1024 * 1024, 0x20));
    const pdf = pdfOf([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
      Buffer.concat([Buffer.from(`<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), content, Buffer.from('\nendstream', 'latin1')]),
    ]);
    expect(pdf.length).toBeLessThan(1024 * 1024);
    const started = Date.now();
    const code = await codeOf(read('inflate.pdf', pdf, {}, { limits: { memoryMb: 96, timeoutMs: 20_000 } }));
    expect(code).toBe('TOO_LARGE_TO_READ');
    expect(Date.now() - started).toBeLessThan(19_000);
  });

  it('the owner’s Stop ends a read at once, also one that waits its turn', async () => {
    const abort = new AbortController();
    const started = Date.now();
    const pending = codeOf(read('slow.pdf', slowPdf(), { pageFrom: 1, pageTo: 10_000, maxChars: 100_000_000 }, { signal: abort.signal }));
    setTimeout(() => abort.abort(), 300);
    expect(await pending).toBe('ABORTED');
    expect(Date.now() - started).toBeLessThan(5_000);
    const already = new AbortController();
    already.abort();
    expect(await codeOf(read('a.txt', Buffer.from('x'), {}, { signal: already.signal }))).toBe('ABORTED');
  });

  it(`at most ${MAX_CONCURRENT} extractions run at a time; the others wait their turn`, async () => {
    let open = 0;
    let most = 0;
    const one = (i: number) =>
      extractFileText({
        open: async () => {
          open += 1;
          most = Math.max(most, open);
          return { contentType: 'text/plain', size: 5, stream: Readable.from([Buffer.from(`file ${i}`)]) };
        },
        range: ALL,
        signal: new AbortController().signal,
      }).finally(() => (open -= 1));
    const results = await Promise.all([1, 2, 3, 4, 5, 6].map(one));
    expect(results.map((r) => r.text)).toEqual(['file 1', 'file 2', 'file 3', 'file 4', 'file 5', 'file 6']);
    expect(most).toBe(MAX_CONCURRENT);
    // A waiting read that is stopped gives its place up.
    const abort = new AbortController();
    const blockers = [1, 2].map(() => read('slow.pdf', slowPdf(), { pageFrom: 1, pageTo: 300, maxChars: 100_000_000 }));
    const waiter = codeOf(read('a.txt', Buffer.from('x'), {}, { signal: abort.signal }));
    abort.abort();
    expect(await waiter).toBe('ABORTED');
    await Promise.all(blockers);
    expect((await read('a.txt', Buffer.from('after'), {}, { thread: true })).text).toBe('after');
  });

  it('a store error from open is rethrown as it is, and the slot is given back', async () => {
    const boom = Object.assign(new Error('FILE_EXPIRED'), { code: 'FILE_EXPIRED' });
    await expect(
      extractFileText({
        open: async () => {
          throw boom;
        },
        range: ALL,
        signal: new AbortController().signal,
      }),
    ).rejects.toBe(boom);
    expect((await read('a.txt', Buffer.from('after'), {}, { thread: true })).text).toBe('after');
  });
});

describe('the window of a call', () => {
  it('returns the characters from the offset, says when there is more, and cuts at a line end near the limit', () => {
    const w = new TextWindow(0, 20);
    w.push('first line\nsecond line\nthird line\n');
    expect(w.full).toBe(true);
    expect(w.finish()).toEqual({ text: 'first line\n', more: true, nextOffset: 11 });
    const next = new TextWindow(11, 20);
    next.push('first line\n');
    next.push('second line\nthird line\n');
    expect(next.finish()).toEqual({ text: 'second line\n', more: true, nextOffset: 23 });
    const last = new TextWindow(23, 20);
    last.push('first line\nsecond line\nthird line\n');
    expect(last.full).toBe(false);
    expect(last.finish()).toEqual({ text: 'third line\n', more: false, nextOffset: 34 });
    const past = new TextWindow(99, 20);
    past.push('short');
    expect(past.finish()).toEqual({ text: '', more: false, nextOffset: 99 });
    expect(past.anyText).toBe(true);
  });

  it('cuts at a space when no line ends near the limit, and never inside a surrogate pair', () => {
    const w = new TextWindow(0, 12);
    w.push('alpha beta gamma delta');
    expect(w.finish()).toEqual({ text: 'alpha beta ', more: true, nextOffset: 11 });
    const emoji = new TextWindow(0, 3);
    emoji.push('ab😀cd');
    expect(emoji.finish()).toEqual({ text: 'ab', more: true, nextOffset: 2 });
    const solid = new TextWindow(0, 5);
    solid.push('abcdefghij');
    expect(solid.finish()).toEqual({ text: 'abcde', more: true, nextOffset: 5 });
  });

  it('drops invisible characters and control characters, so an offset means the same on every call', () => {
    const w = new TextWindow(0, 100);
    w.push(`a${String.fromCharCode(0x200b)}b${String.fromCharCode(0x202e)}c${String.fromCharCode(0)}d${String.fromCharCode(0xfeff)}e${String.fromCharCode(0x1b)}[0m\tf${String.fromCharCode(0x2028)}g`);
    expect(w.finish().text).toBe('abcde[0m\tf\ng');
    // A line end split across two pieces is one line end.
    const split = new TextWindow(0, 100);
    split.push('one\r');
    split.push('\ntwo\r');
    split.push('three\r');
    expect(split.finish().text).toBe('one\ntwo\nthree\n');
    const blank = new TextWindow(0, 10);
    blank.push(' \n\t');
    expect(blank.anyText).toBe(false);
  });
});
