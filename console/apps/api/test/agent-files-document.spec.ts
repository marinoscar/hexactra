// The formatted Word writer and its host bindings (E57.31, #1325): the parts and relationships a `.docx` must have, the styles that make
// headings real headings, pictures with their aspect ratio, the round trip through the `.docx` text extractor, the Secret Material check,
// the picture rules of `renderDocument` and the document port storing a `generated` file.
import { Readable } from 'node:stream';

import { FileToolError, type DocumentModel } from '@marinoscar/hexactra-files-agent';

import { sniffFileType } from '../src/agent-files/file-type';
import { documentSecret, secretIn } from '../src/agent-files/document/document-secrets';
import { DOCX_TYPE, placedSize, writeDocx } from '../src/agent-files/document/docx-writer';
import { imageSize } from '../src/agent-files/document/image-size';
import { documentFileName, renderDocument, type PictureSources } from '../src/agent-files/document/render';
import { extractText } from '../src/agent-files/extract/extract';
import { readZip } from '../src/connections/microsoft/zip';
import { documentPort } from '../src/runner/host/files/document-port';
import { executiveProfile, JPEG_4X6, pngOf } from './helpers/document-fixtures';

const NOW = new Date('2026-12-03T14:05:00Z');
const PHOTO = pngOf(400, 500);
const SHOT = pngOf(1280, 800, [240, 240, 240]);

const parts = (bytes: Buffer): Map<string, string> => new Map(readZip(bytes).map((e) => [e.name, e.name.startsWith('word/media/') ? `<${e.data.length} bytes>` : e.data.toString('utf8')]));

async function textOf(bytes: Buffer): Promise<string> {
  const out = await extractText(new Uint8Array(bytes), { kind: 'docx', range: { pageFrom: null, pageTo: null, sheet: null, maxRows: null, offset: 0, maxChars: 100_000 }, truncated: false });
  return out.text;
}

function sources(files: Record<string, { contentType: string; bytes: Buffer }>, shots: Record<number, Buffer> = {}): PictureSources & { opened: string[] } {
  const opened: string[] = [];
  return {
    opened,
    file: async (ref) => {
      opened.push(ref);
      const f = files[ref];
      if (!f) throw new FileToolError('FILE_NOT_FOUND');
      return { contentType: f.contentType, size: f.bytes.length, stream: Readable.from([f.bytes]) };
    },
    screenshot: async (step) => (shots[step] ? { bytes: shots[step]!, contentType: 'image/png' } : null),
  };
}

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as FileToolError).code ?? 'thrown';
  }
};

describe('image sizes', () => {
  it('reads PNG and JPEG headers, and nothing else', () => {
    expect(imageSize(PHOTO)).toEqual({ kind: 'png', width: 400, height: 500 });
    expect(imageSize(JPEG_4X6)).toEqual({ kind: 'jpeg', width: 4, height: 6 });
    expect(imageSize(Buffer.from('GIF89a......'))).toBeNull();
    expect(imageSize(Buffer.from('%PDF-1.7'))).toBeNull();
    expect(imageSize(PHOTO.subarray(0, 20))).toBeNull();
    expect(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
  });

  it('places a picture at its aspect ratio, never wider than the text or taller than 7.5 in', () => {
    const wide = placedSize({ width: 1280, height: 800 }, 90);
    expect(wide.cx).toBe(Math.round(5_943_600 * 0.9));
    expect(wide.cy / wide.cx).toBeCloseTo(800 / 1280, 4);
    // Natural size at 96 dpi when it fits.
    expect(placedSize({ width: 96, height: 48 }, null)).toEqual({ cx: 914_400, cy: 457_200 });
    const tall = placedSize({ width: 100, height: 2000 }, 100);
    expect(tall.cy).toBe(Math.round(7.5 * 914_400));
    expect(tall.cy / tall.cx).toBeCloseTo(20, 2);
  });
});

describe('writeDocx', () => {
  const doc = executiveProfile({ file: 'file_0123456789', step: null }, { file: null, step: 7 });
  const bytes = writeDocx(doc, [
    { bytes: PHOTO, kind: 'png', width: 400, height: 500 },
    { bytes: JPEG_4X6, kind: 'jpeg', width: 4, height: 6 },
  ], { now: NOW });
  const p = parts(bytes);

  it('is a zip with the content types, the relationships, the styles, the numbering, the header, the footer and the media', () => {
    expect([...p.keys()].sort()).toEqual(
      [
        '[Content_Types].xml',
        '_rels/.rels',
        'docProps/app.xml',
        'docProps/core.xml',
        'word/_rels/document.xml.rels',
        'word/document.xml',
        'word/footer1.xml',
        'word/header1.xml',
        'word/media/image1.png',
        'word/media/image2.jpeg',
        'word/numbering.xml',
        'word/settings.xml',
        'word/styles.xml',
      ].sort(),
    );
    const types = p.get('[Content_Types].xml')!;
    expect(types).toContain('<Default Extension="png" ContentType="image/png"/>');
    expect(types).toContain('<Default Extension="jpeg" ContentType="image/jpeg"/>');
    for (const part of ['document', 'styles', 'numbering', 'settings', 'header1', 'footer1']) expect(types).toContain(`PartName="/word/${part}.xml"`);
    expect(p.get('_rels/.rels')).toContain('Target="word/document.xml"');
    expect(p.get('docProps/core.xml')).toContain('<dc:title>Jane Doe</dc:title>');
    expect(sniffFileType(bytes.subarray(0, 4096), 'profile.docx').contentType).toBe(DOCX_TYPE);
  });

  it('links every picture, the header, the footer and each distinct address through the relationships', () => {
    const rels = p.get('word/_rels/document.xml.rels')!;
    const doc = p.get('word/document.xml')!;
    expect(rels).toContain('Target="media/image1.png"');
    expect(rels).toContain('Target="media/image2.jpeg"');
    expect(rels).toMatch(/Type="[^"]+\/header" Target="header1.xml"/);
    expect(rels).toMatch(/Type="[^"]+\/footer" Target="footer1.xml"/);
    // The profile address is used three times and related once.
    expect(rels.match(/Target="https:\/\/www.linkedin.com\/in\/jane-doe-example\/" TargetMode="External"/g)).toHaveLength(1);
    expect(rels).toContain('Target="https://www.linkedin.com/in/jane-doe-example/details/experience/" TargetMode="External"');
    for (const id of doc.matchAll(/r:(?:id|embed)="(rId\d+)"/g)) expect(rels).toContain(`Id="${id[1]}"`);
    expect(doc.match(/<w:hyperlink r:id=/g)).toHaveLength(3);
    expect(doc.match(/<wp:inline /g)).toHaveLength(2);
    expect(doc).toContain('descr="Profile photo of Jane Doe"');
  });

  it('uses real styles: Title, Subtitle, heading 1 to 3 with outline levels, caption, lists, a repeated table header and page numbers', () => {
    const styles = p.get('word/styles.xml')!;
    for (const [id, name, lvl] of [['Heading1', 'heading 1', 0], ['Heading2', 'heading 2', 1], ['Heading3', 'heading 3', 2]] as const) {
      expect(styles).toMatch(new RegExp(`w:styleId="${id}"><w:name w:val="${name}"/>.*?<w:outlineLvl w:val="${lvl}"/>`));
    }
    expect(styles).toContain('<w:rFonts w:ascii="Calibri"');
    const doc = p.get('word/document.xml')!;
    for (const s of ['Title', 'Subtitle', 'Heading1', 'Heading2', 'Heading3', 'Caption', 'ListParagraph', 'Divider', 'TableText']) expect(doc).toContain(`<w:pStyle w:val="${s}"/>`);
    expect(doc).toContain('<w:tblHeader/>');
    expect(doc).toContain('<w:br w:type="page"/>');
    expect(doc).toContain('<w:b/><w:bCs/>');
    expect(doc).toContain('<w:i/><w:iCs/>');
    // The numbered list restarts at 1 with its own w:num; bullets are w:num 1.
    expect(p.get('word/numbering.xml')).toContain('<w:num w:numId="2"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/>');
    expect(doc).toContain('<w:numId w:val="1"/>');
    expect(doc).toContain('<w:numId w:val="2"/>');
    expect(p.get('word/footer1.xml')).toContain(' PAGE ');
    expect(p.get('word/footer1.xml')).toContain(' NUMPAGES ');
    expect(p.get('word/header1.xml')).toContain('Executive profile · Confidential');
  });

  it('keeps the photo at its aspect ratio in the title block', () => {
    const doc = p.get('word/document.xml')!;
    const [, cx, cy] = /<wp:extent cx="(\d+)" cy="(\d+)"\/>/.exec(doc)!;
    expect(Number(cy) / Number(cx)).toBeCloseTo(500 / 400, 3);
  });

  it('round-trips through the .docx text extractor: headings, runs, links, bullets, table rows and captions in order', async () => {
    const text = await textOf(bytes);
    const lines = text.split('\n');
    expect(lines).toEqual(
      expect.arrayContaining([
        'Summary',
        'Jane Doe is an operations executive with more than twenty years in supply chain and logistics. She leads a 4,000-person operations organisation across North America.',
        'LinkedIn profile: https://www.linkedin.com/in/jane-doe-example/',
        'Led the $120M warehouse automation programme',
        'Company\tTitle\tDates',
        'Example Logistics Corp\tChief Operating Officer\tMar 2021 – present',
        'MBA, Example Business School, 2005',
        'Evidence',
        'Figure 1. The profile page, captured 2026-12-03 14:02 UTC from https://www.linkedin.com/in/jane-doe-example/',
      ]),
    );
    expect(text.indexOf('Summary')).toBeLessThan(text.indexOf('Experience'));
    expect(text.indexOf('Experience')).toBeLessThan(text.indexOf('Evidence'));
    // A field's code is not text.
    expect(text).not.toContain('NUMPAGES');
  });

  it('escapes what XML cannot carry and leaves out the header, footer and media parts that are not used', async () => {
    const plain: DocumentModel = { name: 'x', title: 'A <b>&"title"', subtitle: null, title_image: null, header: null, footer: null, page_numbers: false, blocks: [{ type: 'paragraph', text: 'line one\nline\ttwo \u0001end' }] };
    const out = parts(writeDocx(plain, [], { now: NOW }));
    expect(out.has('word/header1.xml')).toBe(false);
    expect(out.has('word/footer1.xml')).toBe(false);
    expect(out.get('[Content_Types].xml')).not.toContain('Extension="png"');
    expect(out.get('word/document.xml')).toContain('A &lt;b&gt;&amp;&quot;title&quot;');
    const text = await textOf(writeDocx(plain, [], { now: NOW }));
    expect(text).toContain('A <b>&"title"');
    expect(text).toContain('line one\nline\ttwo end');
  });
});

describe('the Secret Material check', () => {
  it('keeps identifiers with long digit runs outside addresses, and still refuses numbers someone owns (#1342)', () => {
    for (const ok of ['Portrait 1695133109924.jpeg', 'Post urn:li:activity:7234567890123456789 (2mo)', 'post_7234567890123456789']) expect(secretIn(ok)).toBeNull();
    for (const bad of ['reference 1695133109924 on file', 'acct123456789012', 'scan 4111111111111111.png', 'account:123456789012']) expect(secretIn(bad)).not.toBeNull();
  });

  it('refuses secrets and full numbers, and keeps emails, phone numbers, last four digits and long ids in addresses', () => {
    for (const bad of ['password: hunter2', 'api_key=abc', 'token sk-abcdefghijklmnop1', 'card 4111 1111 1111 1111', 'SSN 123-45-6789', 'account 12345678', '1234 5678 9012 3456 78', 'https://x.example/cb?token=abc']) expect(secretIn(bad)).not.toBeNull();
    for (const ok of ['jane@example.com', '+1 312 555 0142', 'card ending 4242', 'https://www.linkedin.com/feed/update/urn:li:activity:7123456789012345678/', 'Captured from https://www.linkedin.com/posts/jane_activity-7123456789012345678-abcd today', 'Grew revenue 120% in 2024']) expect(secretIn(ok)).toBeNull();
    const doc = executiveProfile({ file: 'file_0123456789', step: null }, null);
    expect(documentSecret(doc)).toBeNull();
    expect(documentSecret({ ...doc, footer: 'Routing 021000021' })).toBe('routing');
    expect(documentSecret({ ...doc, blocks: [{ type: 'table', header: null, rows: [['pin: 4455']] }] })).toBe('key');
  });
});

describe('renderDocument', () => {
  const doc = executiveProfile({ file: 'file_0123456789', step: null }, { file: null, step: 7 });

  it('resolves the stored photo and the step screenshot, and writes the document', async () => {
    const src = sources({ file_0123456789: { contentType: 'image/png', bytes: PHOTO } }, { 7: SHOT });
    const bytes = await renderDocument(doc, src, { now: NOW });
    expect(src.opened).toEqual(['file_0123456789']);
    expect(parts(bytes).get('word/media/image2.png')).toBe(`<${SHOT.length} bytes>`);
  });

  it('refuses a file that is not a PNG or JPEG, a picture that lies about its type, a missing screenshot, a large picture and a secret', async () => {
    expect(await codeOf(renderDocument(doc, sources({ file_0123456789: { contentType: 'application/pdf', bytes: Buffer.from('%PDF') } }, { 7: SHOT })))).toBe('IMAGE_NOT_SUPPORTED');
    expect(await codeOf(renderDocument(doc, sources({ file_0123456789: { contentType: 'image/png', bytes: Buffer.from('not a png at all') } }, { 7: SHOT })))).toBe('IMAGE_NOT_SUPPORTED');
    expect(await codeOf(renderDocument(doc, sources({ file_0123456789: { contentType: 'image/png', bytes: PHOTO } }, {})))).toBe('SCREENSHOT_NOT_FOUND');
    expect(await codeOf(renderDocument(doc, sources({}, { 7: SHOT })))).toBe('FILE_NOT_FOUND');
    const big = Buffer.concat([PHOTO, Buffer.alloc(10 * 1024 * 1024)]);
    expect(await codeOf(renderDocument(doc, sources({ file_0123456789: { contentType: 'image/png', bytes: big } }, { 7: SHOT })))).toBe('IMAGE_TOO_LARGE');
    const src = sources({ file_0123456789: { contentType: 'image/png', bytes: PHOTO } }, { 7: SHOT });
    expect(await codeOf(renderDocument({ ...doc, subtitle: 'password: hunter2' }, src))).toBe('DOCUMENT_HAS_SECRET');
    // The secret is refused before any picture is read.
    expect(src.opened).toEqual([]);
  });

  it('names the file once with .docx', () => {
    expect(documentFileName('Jane Doe - Executive Profile')).toBe('Jane Doe - Executive Profile.docx');
    expect(documentFileName('profile.DOCX')).toBe('profile.docx');
    expect(documentFileName('a/b\\c\u0000')).toBe('a b c.docx');
    expect(documentFileName('   ')).toBe('Document.docx');
  });
});

describe('the document port', () => {
  it('stores the rendered document as a generated file of the owner and the run', async () => {
    const created: unknown[] = [];
    const written: Buffer[] = [];
    const meta = { id: '00000000-0000-4000-a000-000000000001', handle: 'file_aaaaaaaaaa', name: 'Jane Doe - Executive Profile.docx', contentType: DOCX_TYPE, mismatch: false, size: 0, source: 'generated', runId: 'run-1', originDomain: null, createdAt: NOW, expiresAt: NOW };
    const files = {
      open: async (_o: unknown, ref: string) => ({ meta: { ...meta, contentType: 'image/png', size: PHOTO.length, handle: ref }, stream: Readable.from([PHOTO]) }),
      create: async (_o: unknown, input: unknown) => {
        created.push(input);
        return { ...meta, id: 'pending-1' };
      },
      write: async (_o: unknown, _id: string, body: Readable) => {
        const chunks: Buffer[] = [];
        for await (const c of body) chunks.push(c as Buffer);
        written.push(Buffer.concat(chunks));
        return { ...meta, size: written[0]!.length };
      },
    };
    const port = documentPort(files as never, { owner: { userId: 'u1' }, runId: 'run-1', chatId: null, screenshot: async (step) => (step === 7 ? { bytes: SHOT, contentType: 'image/png' } : null) });
    const view = await port.create({ document: executiveProfile({ file: 'file_0123456789', step: null }, { file: null, step: 7 }) });
    expect(created).toEqual([{ source: 'generated', name: 'Jane Doe - Executive Profile.docx', runId: 'run-1', chatId: null, expectedSize: written[0]!.length }]);
    expect(view).toMatchObject({ handle: 'file_aaaaaaaaaa', source: 'generated', size: written[0]!.length });
    expect(await textOf(written[0]!)).toContain('Chief Operating Officer');

    const none = documentPort(files as never, { owner: { userId: 'u1' }, runId: 'run-1', chatId: null, screenshot: null });
    expect(await codeOf(none.create({ document: executiveProfile({ file: null, step: 7 }, null) }))).toBe('SCREENSHOT_NOT_FOUND');
  });
});
