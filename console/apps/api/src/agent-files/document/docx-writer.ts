// The formatted Word writer of `document_create` and `docs_create_formatted` (E57.31, #1325): a validated document model
// (`@marinoscar/hexactra-files-agent`, `documentSchema`) and its pictures in, the bytes of a `.docx` out. Pure: no I/O.
//
// Choice, recorded (console docs/decisions/agent-files.md, "Formatted documents"): a small built-in OOXML writer over the same `zip.ts` the
// Microsoft provider's plain writer uses (`connections/microsoft/ooxml.ts`), not the `docx` library, so the API image gains no dependency
// and every byte written is covered by our own tests. What it writes, all of it standard WordprocessingML that Word, LibreOffice, python-docx
// and Google Drive's conversion to a Google Doc read:
//   * real styles: `Title`, `Subtitle`, `heading 1` to `heading 3` (with outline levels, so the navigation pane and a table of contents
//     work), `caption`, `List Paragraph`, `Hyperlink`, `header`, `footer`, `Table Text`; one theme: Calibri, dark blue headings, 11 pt body;
//   * bullets and numbered lists through `numbering.xml` (a numbered list restarts at 1);
//   * tables with a repeated, shaded header row, light borders and banded rows (direct formatting, so a converter that ignores table
//     styles keeps the look);
//   * pictures in `word/media` with their relationships, scaled to fit the text width and kept at their aspect ratio;
//   * external hyperlinks as relationships with `TargetMode="External"`;
//   * a header and a footer part, the footer with `PAGE` and `NUMPAGES` fields ("Page 2 of 5").
import { runsOf, type DocumentBlock, type DocumentInline, type DocumentModel, type DocumentRun } from '@marinoscar/hexactra-files-agent';

import { escapeXml } from '../../connections/microsoft/ooxml';
import { writeZip, type ZipEntry } from '../../connections/microsoft/zip';
import type { ImageKind } from './image-size';

export const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** A picture ready to place: its bytes and its pixel size, in the order `documentImages` lists them (the title picture first). */
export interface DocxImage {
  bytes: Buffer;
  kind: ImageKind;
  width: number;
  height: number;
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = {
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  pic: 'http://schemas.openxmlformats.org/drawingml/2006/picture',
  rel: 'http://schemas.openxmlformats.org/package/2006/relationships',
  ct: 'http://schemas.openxmlformats.org/package/2006/content-types',
} as const;
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

// The page: US Letter, one-inch margins. Lengths in twentieths of a point (twips) and in EMU (914,400 an inch; 635 a twip).
const PAGE = { width: 12_240, height: 15_840, margin: 1_440 } as const;
const TEXT_TWIPS = PAGE.width - 2 * PAGE.margin;
const EMU_PER_TWIP = 635;
const EMU_PER_PX = 9_525; // 96 pixels an inch
const TEXT_EMU = TEXT_TWIPS * EMU_PER_TWIP;
const MAX_IMAGE_EMU_HEIGHT = 7.5 * 914_400;
const TITLE_IMAGE_EMU = { width: 1.45 * 914_400, height: 1.75 * 914_400 } as const;
const TITLE_IMAGE_COL = 2_340;

const COLOR = { ink: '262626', heading: '1F3864', heading2: '2E5597', muted: '595959', faint: '7F7F7F', rule: 'BFC9D9', tableHead: '1F3864', band: 'F2F5FA', border: 'C9D1DE', link: '0563C1' } as const;

// ---- Small XML helpers ----------------------------------------------------------------------------------------------------

const attr = (v: string | number): string => escapeXml(String(v));

/** A run's text: line breaks become `<w:br/>`, tabs `<w:tab/>`; spaces are kept. */
function textXml(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .split('\t')
        .map((part) => (part ? `<w:t xml:space="preserve">${escapeXml(part)}</w:t>` : ''))
        .join('<w:tab/>'),
    )
    .join('<w:br/>');
}

const runProps = (r: { bold?: boolean | null; italic?: boolean | null; link?: boolean }): string => {
  const p = `${r.link ? '<w:rStyle w:val="Hyperlink"/>' : ''}${r.bold ? '<w:b/><w:bCs/>' : ''}${r.italic ? '<w:i/><w:iCs/>' : ''}`;
  return p ? `<w:rPr>${p}</w:rPr>` : '';
};

const plainRun = (text: string, props = ''): string => `<w:r>${props}${textXml(text)}</w:r>`;

const paragraph = (pPr: string, body: string): string => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${body}</w:p>`;
const styled = (style: string, extra = ''): string => `<w:pStyle w:val="${style}"/>${extra}`;

// ---- The document -------------------------------------------------------------------------------------------------------------

class Builder {
  private rels: { id: string; type: string; target: string; external?: boolean }[] = [];
  private links = new Map<string, string>();
  media: { name: string; bytes: Buffer }[] = [];
  private drawingId = 0;
  /** The `w:num` of each numbered list (each restarts at 1); `1` is the bullets. */
  numbered: number[] = [];
  usedKinds = new Set<ImageKind>();

  constructor() {
    this.rel('styles', 'styles.xml');
    this.rel('numbering', 'numbering.xml');
    this.rel('settings', 'settings.xml');
  }

  rel(kind: string, target: string, external = false): string {
    const id = `rId${this.rels.length + 1}`;
    this.rels.push({ id, type: `${REL}/${kind}`, target, ...(external ? { external } : {}) });
    return id;
  }

  relsXml(): string {
    return `${XML_HEAD}<Relationships xmlns="${NS.rel}">${this.rels.map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${attr(r.target)}"${r.external ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`;
  }

  link(url: string): string {
    const href = url.trim();
    let id = this.links.get(href);
    if (!id) {
      id = this.rel('hyperlink', href, true);
      this.links.set(href, id);
    }
    return id;
  }

  inline(v: DocumentInline): string {
    return runsOf(v)
      .map((r: DocumentRun) => {
        if (!r.link) return plainRun(r.text, runProps({ bold: r.bold, italic: r.italic }));
        return `<w:hyperlink r:id="${this.link(r.link)}" w:history="1">${plainRun(r.text, runProps({ bold: r.bold, italic: r.italic, link: true }))}</w:hyperlink>`;
      })
      .join('');
  }

  /** An inline picture of `cx` by `cy` EMU. */
  drawing(image: DocxImage, alt: string, cx: number, cy: number): string {
    this.drawingId += 1;
    const n = this.drawingId;
    const ext = image.kind === 'png' ? 'png' : 'jpeg';
    this.usedKinds.add(image.kind);
    const name = `image${n}.${ext}`;
    this.media.push({ name, bytes: image.bytes });
    const rid = this.rel('image', `media/${name}`);
    const w = Math.max(1, Math.round(cx));
    const h = Math.max(1, Math.round(cy));
    const descr = attr(alt);
    return (
      `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${w}" cy="${h}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>` +
      `<wp:docPr id="${n}" name="Picture ${n}" descr="${descr}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="${NS.a}" noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
      `<a:graphic xmlns:a="${NS.a}"><a:graphicData uri="${NS.pic}"><pic:pic xmlns:pic="${NS.pic}"><pic:nvPicPr><pic:cNvPr id="${n}" name="${name}" descr="${descr}"/><pic:cNvPicPr><a:picLocks noChangeAspect="1" noChangeArrowheads="1"/></pic:cNvPicPr></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr bwMode="auto"><a:xfrm><a:off x="0" y="0"/><a:ext cx="${w}" cy="${h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
    );
  }
}

/** The size a picture is placed at: its natural size at 96 dpi or `percent` of the text width, never wider than the text or taller than 7.5 in. */
export function placedSize(image: Pick<DocxImage, 'width' | 'height'>, percent: number | null, box: { width: number; height: number } = { width: TEXT_EMU, height: MAX_IMAGE_EMU_HEIGHT }): { cx: number; cy: number } {
  const ratio = image.height / image.width;
  let cx = percent !== null ? (box.width * percent) / 100 : Math.min(box.width, image.width * EMU_PER_PX);
  let cy = cx * ratio;
  if (cy > box.height) {
    cy = box.height;
    cx = cy / ratio;
  }
  return { cx: Math.round(cx), cy: Math.round(cy) };
}

const NO_BORDERS = '<w:tblBorders><w:top w:val="nil"/><w:left w:val="nil"/><w:bottom w:val="nil"/><w:right w:val="nil"/><w:insideH w:val="nil"/><w:insideV w:val="nil"/></w:tblBorders>';
const border = (side: string): string => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="${COLOR.border}"/>`;
const GRID_BORDERS = `<w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')}</w:tblBorders>`;

function titleBlock(b: Builder, doc: DocumentModel, photo: DocxImage | null): string {
  const title = paragraph(styled('Title'), plainRun(doc.title));
  const subtitle = doc.subtitle ? paragraph(styled('Subtitle'), plainRun(doc.subtitle)) : '';
  if (!photo || !doc.title_image) return title + subtitle;
  // A borderless table of two cells: the title and subtitle, and the picture at the right.
  const left = TEXT_TWIPS - TITLE_IMAGE_COL;
  // The picture fills its box (1.45 by 1.75 in), at its own aspect ratio.
  const fit = placedSize(photo, 100, TITLE_IMAGE_EMU);
  const pic = paragraph('<w:jc w:val="right"/><w:spacing w:after="0"/>', b.drawing(photo, doc.title_image.alt, fit.cx, fit.cy));
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="${TEXT_TWIPS}" w:type="dxa"/>${NO_BORDERS}<w:tblLayout w:type="fixed"/><w:tblLook w:val="0000" w:firstRow="0" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/></w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="${left}"/><w:gridCol w:w="${TITLE_IMAGE_COL}"/></w:tblGrid><w:tr>` +
    `<w:tc><w:tcPr><w:tcW w:w="${left}" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>${title}${subtitle || paragraph('<w:spacing w:after="0"/>', '')}</w:tc>` +
    `<w:tc><w:tcPr><w:tcW w:w="${TITLE_IMAGE_COL}" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>${pic}</w:tc></w:tr></w:tbl>` +
    paragraph(`${styled('Divider')}`, '')
  );
}

function tableXml(b: Builder, t: Extract<DocumentBlock, { type: 'table' }>): string {
  const columns = Math.max(t.header?.length ?? 0, ...t.rows.map((r) => r.length));
  const col = Math.floor(TEXT_TWIPS / columns);
  const cell = (v: DocumentInline | undefined, opts: { head?: boolean; band?: boolean }): string => {
    const fill = opts.head ? COLOR.tableHead : opts.band ? COLOR.band : null;
    const shade = fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : '';
    const runs = v === undefined ? '' : opts.head ? runsOf(v).map((r) => plainRun(r.text, `<w:rPr><w:b/><w:bCs/><w:color w:val="FFFFFF"/></w:rPr>`)).join('') : b.inline(v);
    return `<w:tc><w:tcPr><w:tcW w:w="${col}" w:type="dxa"/>${shade}</w:tcPr>${paragraph(styled('TableText'), runs)}</w:tc>`;
  };
  const row = (cells: readonly DocumentInline[], opts: { head?: boolean; band?: boolean }): string =>
    `<w:tr>${opts.head ? '<w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>' : '<w:trPr><w:cantSplit/></w:trPr>'}${Array.from({ length: columns }, (_, i) => cell(cells[i], opts)).join('')}</w:tr>`;
  return (
    `<w:tbl><w:tblPr><w:tblStyle w:val="HexactraTable"/><w:tblW w:w="${col * columns}" w:type="dxa"/>${GRID_BORDERS}<w:tblLayout w:type="fixed"/>` +
    `<w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar>` +
    `<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>` +
    `<w:tblGrid>${Array.from({ length: columns }, () => `<w:gridCol w:w="${col}"/>`).join('')}</w:tblGrid>` +
    `${t.header ? row(t.header, { head: true }) : ''}${t.rows.map((r, i) => row(r, { band: i % 2 === 1 })).join('')}</w:tbl>` +
    // Word needs a paragraph between two tables, and the space after one reads better.
    paragraph('<w:spacing w:after="0"/>', '')
  );
}

function blockXml(b: Builder, block: DocumentBlock, image: () => DocxImage): string {
  switch (block.type) {
    case 'heading':
      return paragraph(styled(`Heading${block.level}`), plainRun(block.text));
    case 'paragraph':
      return paragraph('', b.inline(block.text));
    case 'bullets': {
      let num = 1;
      if (block.numbered) {
        num = 2 + b.numbered.length;
        b.numbered.push(num);
      }
      return block.items.map((item) => paragraph(styled('ListParagraph', `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${num}"/></w:numPr>`), b.inline(item))).join('');
    }
    case 'table':
      return tableXml(b, block);
    case 'image': {
      const img = image();
      const { cx, cy } = placedSize(img, block.width);
      return paragraph('<w:keepNext/><w:jc w:val="center"/><w:spacing w:before="120" w:after="60"/>', b.drawing(img, block.alt, cx, cy));
    }
    case 'caption':
      return paragraph(styled('Caption'), plainRun(block.text));
    case 'page_break':
      return paragraph('', '<w:r><w:br w:type="page"/></w:r>');
    case 'divider':
      return paragraph(styled('Divider'), '');
    default:
      return '';
  }
}

const field = (instr: string): string =>
  `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;

function headerXml(text: string): string {
  return `${XML_HEAD}<w:hdr xmlns:w="${NS.w}" xmlns:r="${NS.r}">${paragraph(styled('Header', '<w:jc w:val="right"/>'), plainRun(text))}</w:hdr>`;
}

function footerXml(text: string | null, pageNumbers: boolean): string {
  const left = text ? plainRun(text) : '';
  const pages = pageNumbers ? `<w:r><w:tab/></w:r>${plainRun('Page ')}${field('PAGE')}${plainRun(' of ')}${field('NUMPAGES')}` : '';
  return `${XML_HEAD}<w:ftr xmlns:w="${NS.w}" xmlns:r="${NS.r}">${paragraph(styled('Footer', `<w:tabs><w:tab w:val="right" w:pos="${TEXT_TWIPS}"/></w:tabs>`), left + pages)}</w:ftr>`;
}

// ---- The fixed parts ------------------------------------------------------------------------------------------------------------

const rPr = (o: { sz?: number; b?: boolean; i?: boolean; color?: string; caps?: boolean; spacing?: number }): string =>
  `<w:rPr>${o.b ? '<w:b/><w:bCs/>' : ''}${o.i ? '<w:i/><w:iCs/>' : ''}${o.caps ? '<w:caps/>' : ''}${o.color ? `<w:color w:val="${o.color}"/>` : ''}${o.spacing ? `<w:spacing w:val="${o.spacing}"/>` : ''}${o.sz ? `<w:sz w:val="${o.sz}"/><w:szCs w:val="${o.sz}"/>` : ''}</w:rPr>`;

const pStyle = (id: string, name: string, pPr: string, run: string, extra = ''): string =>
  `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>${extra}<w:qFormat/><w:pPr>${pPr}</w:pPr>${run}</w:style>`;

const STYLES_XML =
  `${XML_HEAD}<w:styles xmlns:w="${NS.w}">` +
  `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:color w:val="${COLOR.ink}"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>` +
  `<w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
  `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
  pStyle('Title', 'Title', '<w:spacing w:after="60" w:line="240" w:lineRule="auto"/><w:contextualSpacing/>', rPr({ sz: 52, b: true, color: COLOR.heading })) +
  pStyle('Subtitle', 'Subtitle', '<w:spacing w:after="240"/>', rPr({ sz: 28, color: COLOR.muted })) +
  pStyle('Heading1', 'heading 1', `<w:keepNext/><w:keepLines/><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="2" w:color="${COLOR.rule}"/></w:pBdr><w:spacing w:before="360" w:after="140"/><w:outlineLvl w:val="0"/>`, rPr({ sz: 32, b: true, color: COLOR.heading }), '<w:uiPriority w:val="9"/>') +
  pStyle('Heading2', 'heading 2', '<w:keepNext/><w:keepLines/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="1"/>', rPr({ sz: 26, b: true, color: COLOR.heading2 }), '<w:uiPriority w:val="9"/>') +
  pStyle('Heading3', 'heading 3', '<w:keepNext/><w:keepLines/><w:spacing w:before="200" w:after="60"/><w:outlineLvl w:val="2"/>', rPr({ sz: 23, b: true, color: COLOR.muted }), '<w:uiPriority w:val="9"/>') +
  pStyle('Caption', 'caption', '<w:jc w:val="center"/><w:spacing w:after="240"/>', rPr({ sz: 18, i: true, color: COLOR.muted })) +
  pStyle('ListParagraph', 'List Paragraph', '<w:spacing w:after="60"/><w:ind w:left="720"/><w:contextualSpacing/>', '') +
  pStyle('TableText', 'Table Text', '<w:spacing w:before="20" w:after="20" w:line="240" w:lineRule="auto"/>', rPr({ sz: 20 })) +
  pStyle('Divider', 'Divider', `<w:pBdr><w:bottom w:val="single" w:sz="8" w:space="1" w:color="${COLOR.rule}"/></w:pBdr><w:spacing w:before="120" w:after="240" w:line="120" w:lineRule="exact"/>`, rPr({ sz: 8 })) +
  pStyle('Header', 'header', '<w:spacing w:after="0"/>', rPr({ sz: 18, color: COLOR.faint })) +
  pStyle('Footer', 'footer', '<w:spacing w:after="0"/>', rPr({ sz: 18, color: COLOR.faint })) +
  `<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="${COLOR.link}"/><w:u w:val="single"/></w:rPr></w:style>` +
  `<w:style w:type="table" w:styleId="HexactraTable"><w:name w:val="Hexactra Table"/><w:tblPr>${GRID_BORDERS}</w:tblPr></w:style>` +
  `</w:styles>`;

const level = (ilvl: number, fmt: string, text: string, indent: number, font = ''): string =>
  `<w:lvl w:ilvl="${ilvl}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${indent}" w:hanging="360"/></w:pPr>${font}</w:lvl>`;

function numberingXml(numbered: number[]): string {
  const bulletFont = `<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:color w:val="${COLOR.heading2}"/></w:rPr>`;
  return (
    `${XML_HEAD}<w:numbering xmlns:w="${NS.w}">` +
    `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${level(0, 'bullet', '•', 720, bulletFont)}${level(1, 'bullet', '◦', 1440, bulletFont)}</w:abstractNum>` +
    `<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${level(0, 'decimal', '%1.', 720)}${level(1, 'lowerLetter', '%2.', 1440)}</w:abstractNum>` +
    `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>` +
    numbered.map((n) => `<w:num w:numId="${n}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`).join('') +
    `</w:numbering>`
  );
}

const SETTINGS_XML = `${XML_HEAD}<w:settings xmlns:w="${NS.w}"><w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`;

function coreXml(title: string, now: Date): string {
  const at = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return (
    `${XML_HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    `<dc:title>${escapeXml(title)}</dc:title><dc:creator>Hexactra</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${at}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${at}</dcterms:modified></cp:coreProperties>`
  );
}

const APP_XML = `${XML_HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Hexactra</Application></Properties>`;

/**
 * The `.docx` of a validated document model. `images` are the pictures in `documentImages` order (the title picture first); a picture the
 * model names that is not given throws (the caller resolves every picture first).
 */
export function writeDocx(doc: DocumentModel, images: readonly DocxImage[], opts: { now?: Date } = {}): Buffer {
  const b = new Builder();
  let next = 0;
  const take = (): DocxImage => {
    const img = images[next];
    next += 1;
    if (!img) throw new Error('a picture of the document was not resolved');
    return img;
  };
  const photo = doc.title_image ? take() : null;
  const head = titleBlock(b, doc, photo);
  const body = doc.blocks.map((block) => blockXml(b, block, take)).join('');
  const pageNumbers = doc.page_numbers !== false;
  const headerRel = doc.header ? b.rel('header', 'header1.xml') : null;
  const footerRel = doc.footer || pageNumbers ? b.rel('footer', 'footer1.xml') : null;
  const sect =
    `<w:sectPr>${headerRel ? `<w:headerReference w:type="default" r:id="${headerRel}"/>` : ''}${footerRel ? `<w:footerReference w:type="default" r:id="${footerRel}"/>` : ''}` +
    `<w:pgSz w:w="${PAGE.width}" w:h="${PAGE.height}"/><w:pgMar w:top="${PAGE.margin}" w:right="${PAGE.margin}" w:bottom="${PAGE.margin}" w:left="${PAGE.margin}" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`;
  const document = `${XML_HEAD}<w:document xmlns:w="${NS.w}" xmlns:r="${NS.r}" xmlns:wp="${NS.wp}" xmlns:a="${NS.a}" xmlns:pic="${NS.pic}"><w:body>${head}${body}${sect}</w:body></w:document>`;

  const overrides: [string, string][] = [
    ['/word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'],
    ['/word/styles.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml'],
    ['/word/numbering.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml'],
    ['/word/settings.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml'],
    ...(headerRel ? [['/word/header1.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml'] as [string, string]] : []),
    ...(footerRel ? [['/word/footer1.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml'] as [string, string]] : []),
    ['/docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml'],
    ['/docProps/app.xml', 'application/vnd.openxmlformats-officedocument.extended-properties+xml'],
  ];
  const defaults = [
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    ...(b.usedKinds.has('png') ? ['<Default Extension="png" ContentType="image/png"/>'] : []),
    ...(b.usedKinds.has('jpeg') ? ['<Default Extension="jpeg" ContentType="image/jpeg"/>'] : []),
  ];
  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: Buffer.from(`${XML_HEAD}<Types xmlns="${NS.ct}">${defaults.join('')}${overrides.map(([p, t]) => `<Override PartName="${p}" ContentType="${t}"/>`).join('')}</Types>`) },
    {
      name: '_rels/.rels',
      data: Buffer.from(
        `${XML_HEAD}<Relationships xmlns="${NS.rel}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="${REL}/extended-properties" Target="docProps/app.xml"/></Relationships>`,
      ),
    },
    { name: 'docProps/core.xml', data: Buffer.from(coreXml(doc.title, opts.now ?? new Date())) },
    { name: 'docProps/app.xml', data: Buffer.from(APP_XML) },
    { name: 'word/document.xml', data: Buffer.from(document) },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(b.relsXml()) },
    { name: 'word/styles.xml', data: Buffer.from(STYLES_XML) },
    { name: 'word/numbering.xml', data: Buffer.from(numberingXml(b.numbered)) },
    { name: 'word/settings.xml', data: Buffer.from(SETTINGS_XML) },
    ...(headerRel ? [{ name: 'word/header1.xml', data: Buffer.from(headerXml(doc.header!)) }] : []),
    ...(footerRel ? [{ name: 'word/footer1.xml', data: Buffer.from(footerXml(doc.footer, pageNumbers)) }] : []),
    ...b.media.map((m) => ({ name: `word/media/${m.name}`, data: m.bytes })),
  ];
  return writeZip(entries);
}
