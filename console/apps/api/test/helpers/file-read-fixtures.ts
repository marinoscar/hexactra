// Files built byte by byte for the file text extractor's tests (E57.18, #1152): archives that lie about themselves, Office packages with
// parts that must never be read, and PDFs with actions. No library writes them, so a test controls every byte.
import { deflateRawSync } from 'node:zlib';

export interface ZipInput {
  name: string;
  data: Buffer | string;
  /** Default: deflate. */
  store?: boolean;
  /** The uncompressed size the directory declares, when it is to lie. */
  declaredSize?: number;
  /** Sets the "encrypted" flag (the bytes are not encrypted: a reader must refuse on the flag). */
  encrypted?: boolean;
  /** Bytes already deflated, used as they are (with `declaredSize`). */
  raw?: Buffer;
}

/** A ZIP archive. CRCs are zero: the extractor does not check them (it reads text, it does not verify an archive). */
export function zipOf(entries: ZipInput[], opts: { declaredCount?: number } = {}): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const plain = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const body = e.raw ?? (e.store ? plain : deflateRawSync(plain));
    const name = Buffer.from(e.name, 'utf8');
    const size = e.declaredSize ?? plain.length;
    const flags = e.encrypted ? 1 : 0;
    const method = e.store ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size >>> 0, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(flags, 8);
    dir.writeUInt16LE(method, 10);
    dir.writeUInt32LE(body.length, 20);
    dir.writeUInt32LE(size >>> 0, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);
    offset += 30 + name.length + body.length;
  }
  const dirBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(opts.declaredCount ?? entries.length, 8);
  end.writeUInt16LE(opts.declaredCount ?? entries.length, 10);
  end.writeUInt32LE(dirBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dirBytes, end]);
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const rootRels = (target: string): string =>
  `${XML}<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="${target}"/></Relationships>`;

/** A `.docx` from the XML of its body. `extra` adds parts (relationships to the outside, a macro project, anything). */
export function makeDocx(bodyXml: string, extra: ZipInput[] = [], opts: { documentPrefix?: string } = {}): Buffer {
  const document = `${opts.documentPrefix ?? XML}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${REL}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>${bodyXml}</w:body></w:document>`;
  return zipOf([
    { name: '[Content_Types].xml', data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>` },
    { name: '_rels/.rels', data: rootRels('word/document.xml') },
    { name: 'word/document.xml', data: document },
    ...extra,
  ]);
}

export const para = (text: string): string => `<w:p><w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;

export type CellInput = string | number | { formula: string; cached?: string | number } | { inline: string } | null;

export interface SheetInput {
  name: string;
  rows?: CellInput[][];
  /** The sheet part's XML, used as it is instead of `rows`. */
  xml?: string | Buffer;
}

const colName = (i: number): string => {
  let n = i + 1;
  let s = '';
  while (n > 0) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

/** A `.xlsx` with shared strings, as a spreadsheet program writes one. */
export function makeXlsx(sheets: SheetInput[], extra: ZipInput[] = [], opts: { sharedStringsXml?: string | Buffer; workbookRelsExtra?: string } = {}): Buffer {
  const strings: string[] = [];
  const shared = (s: string): number => {
    const i = strings.indexOf(s);
    if (i >= 0) return i;
    strings.push(s);
    return strings.length - 1;
  };
  const sheetXml = (rows: CellInput[][]): string =>
    `${XML}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows
      .map(
        (row, r) =>
          `<row r="${r + 1}">${row
            .map((c, i) => {
              const ref = `${colName(i)}${r + 1}`;
              if (c === null) return '';
              if (typeof c === 'number') return `<c r="${ref}"><v>${c}</v></c>`;
              if (typeof c === 'string') return `<c r="${ref}" t="s"><v>${shared(c)}</v></c>`;
              if ('inline' in c) return `<c r="${ref}" t="inlineStr"><is><t>${esc(c.inline)}</t></is></c>`;
              const v = c.cached === undefined ? '' : `<v>${esc(String(c.cached))}</v>`;
              return `<c r="${ref}"${typeof c.cached === 'string' ? ' t="str"' : ''}><f>${esc(c.formula)}</f>${v}</c>`;
            })
            .join('')}</row>`,
      )
      .join('')}</sheetData></worksheet>`;
  const parts = sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: s.xml ?? sheetXml(s.rows ?? []) }));
  const workbook = `${XML}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`;
  const rels = `${XML}<Relationships xmlns="${PKG_REL}">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rIdS" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>${opts.workbookRelsExtra ?? ''}</Relationships>`;
  const sst = opts.sharedStringsXml ?? `${XML}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join('')}</sst>`;
  return zipOf([
    { name: '[Content_Types].xml', data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>` },
    { name: '_rels/.rels', data: rootRels('xl/workbook.xml') },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: rels },
    ...parts,
    { name: 'xl/sharedStrings.xml', data: sst },
    ...extra,
  ]);
}

/**
 * A PDF from its objects (object 1 must be the catalog). Each object is the text between `obj` and `endobj`, or bytes for one with a
 * binary stream. The cross-reference table is correct.
 */
export function pdfOf(objects: (string | Buffer)[], trailerExtra = ''): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')];
  const offsets: number[] = [];
  let at = parts[0]!.length;
  objects.forEach((body, i) => {
    offsets.push(at);
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'), Buffer.from('\nendobj\n', 'latin1')]);
    parts.push(b);
    at += b.length;
  });
  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra}>>\nstartxref\n${at}\n%%EOF\n`,
      'latin1',
    ),
  );
  return Buffer.concat(parts);
}

const pdfText = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

/** A one-page PDF with a line of text and whatever the catalog carries besides (an action, names, embedded files). */
export function pdfWithCatalog(text: string, catalogExtra: string, moreObjects: (string | Buffer)[] = []): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${pdfText(text)}) Tj ET`;
  return pdfOf([
    `<< /Type /Catalog /Pages 2 0 R ${catalogExtra} >>`,
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...moreObjects,
  ]);
}
