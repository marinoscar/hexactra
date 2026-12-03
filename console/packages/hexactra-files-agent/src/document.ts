// The document model of `document_create` (E57.31, #1325): a Word document described as data, validated here, written by the host. The
// model is what the tool takes as its parameters, so it is strict-schema friendly: every field the model may leave out is nullable, never
// optional. Pure: no I/O, no bytes. The host's writer turns a validated model into a `.docx` (`apps/api/src/agent-files/document/`).
import { z } from 'zod';

/** The caps of a document. The schema enforces the per-field ones; `documentProblem` the totals. */
export const DOCUMENT_LIMITS = {
  /** Characters of one text field (a run, a heading, a cell, a caption). */
  textChars: 10_000,
  /** Characters of the whole document's text, links included. */
  totalChars: 200_000,
  blocks: 500,
  runs: 200,
  bulletItems: 200,
  tableRows: 300,
  tableColumns: 10,
  /** Cells of all tables together. */
  tableCells: 5_000,
  /** Pictures in one document (the title picture included). */
  images: 30,
  linkChars: 2_000,
  nameChars: 120,
} as const;

const text = z.string().max(DOCUMENT_LIMITS.textChars);

export const documentRunSchema = z.object({
  text: z.string().min(1).max(DOCUMENT_LIMITS.textChars),
  bold: z.boolean().nullable(),
  italic: z.boolean().nullable(),
  link: z.string().max(DOCUMENT_LIMITS.linkChars).nullable().describe('An https, http or mailto address: the run becomes a hyperlink. null: plain text'),
});

/** Text as plain words, or as runs with bold, italic and links. */
const inline = z.union([text, z.array(documentRunSchema).min(1).max(DOCUMENT_LIMITS.runs)]);

/** A picture: a PNG or JPEG file in agent storage, or the masked screenshot of a step of this job (from save_screenshot). Exactly one. */
const imageSource = {
  file: z.string().max(64).nullable().describe('The handle of a PNG or JPEG file in agent storage (file_ and ten characters)'),
  step: z.number().int().min(1).nullable().describe("The step number of a masked screenshot of this job (save_screenshot returns it). null when 'file' is set"),
  alt: z.string().min(1).max(300).describe('What the picture shows, for readers who cannot see it'),
};

export const documentBlockSchema = z.union([
  z.object({ type: z.enum(['heading']), level: z.number().int().min(1).max(3), text: z.string().min(1).max(500) }),
  z.object({ type: z.enum(['paragraph']), text: inline }),
  z.object({ type: z.enum(['bullets']), numbered: z.boolean().nullable(), items: z.array(inline).min(1).max(DOCUMENT_LIMITS.bulletItems) }),
  z.object({
    type: z.enum(['table']),
    header: z.array(inline).min(1).max(DOCUMENT_LIMITS.tableColumns).nullable(),
    rows: z.array(z.array(inline).min(1).max(DOCUMENT_LIMITS.tableColumns)).min(1).max(DOCUMENT_LIMITS.tableRows),
  }),
  z.object({ type: z.enum(['image']), ...imageSource, width: z.number().int().min(10).max(100).nullable().describe('Percent of the text width. null: its natural size, at most the text width') }),
  z.object({ type: z.enum(['caption']), text: z.string().min(1).max(500) }),
  z.object({ type: z.enum(['page_break']) }),
  z.object({ type: z.enum(['divider']) }),
]);

export const documentSchema = z.object({
  name: z.string().min(1).max(DOCUMENT_LIMITS.nameChars).describe('The file name; .docx is added'),
  title: z.string().min(1).max(300),
  subtitle: z.string().max(500).nullable(),
  title_image: z.object(imageSource).nullable().describe('A picture beside the title (a portrait or a logo). null: none'),
  header: z.string().max(200).nullable().describe('Text at the top of every page. null: none'),
  footer: z.string().max(200).nullable().describe('Text at the bottom of every page, beside the page number. null: none'),
  page_numbers: z.boolean().nullable().describe('"Page N of M" at the bottom of every page. null: yes'),
  blocks: z.array(documentBlockSchema).min(1).max(DOCUMENT_LIMITS.blocks),
});

export type DocumentRun = z.infer<typeof documentRunSchema>;
export type DocumentInline = z.infer<typeof inline>;
export type DocumentBlock = z.infer<typeof documentBlockSchema>;
export type DocumentModel = z.infer<typeof documentSchema>;
export type DocumentImageRef = { file: string | null; step: number | null; alt: string };

/** The runs of an inline value: a plain string is one run. */
export const runsOf = (v: DocumentInline): DocumentRun[] => (typeof v === 'string' ? (v ? [{ text: v, bold: null, italic: null, link: null }] : []) : v);

/** Every picture of the document, in order: the title picture first. */
export function documentImages(doc: DocumentModel): DocumentImageRef[] {
  const out: DocumentImageRef[] = [];
  if (doc.title_image) out.push(doc.title_image);
  for (const b of doc.blocks) if (b.type === 'image') out.push({ file: b.file, step: b.step, alt: b.alt });
  return out;
}

/** Every piece of text of the document, links included: what the secret check and the character count read. */
export function documentTexts(doc: DocumentModel): string[] {
  const out: string[] = [doc.name, doc.title];
  for (const v of [doc.subtitle, doc.header, doc.footer, doc.title_image?.alt]) if (v) out.push(v);
  const inline = (v: DocumentInline): void => {
    for (const r of runsOf(v)) {
      out.push(r.text);
      if (r.link) out.push(r.link);
    }
  };
  for (const b of doc.blocks) {
    switch (b.type) {
      case 'heading':
      case 'caption':
        out.push(b.text);
        break;
      case 'paragraph':
        inline(b.text);
        break;
      case 'bullets':
        b.items.forEach(inline);
        break;
      case 'table':
        (b.header ?? []).forEach(inline);
        for (const row of b.rows) row.forEach(inline);
        break;
      case 'image':
        out.push(b.alt);
        break;
      default:
        break;
    }
  }
  return out;
}

export interface DocumentStats {
  blocks: number;
  headings: number;
  tables: number;
  images: number;
  links: number;
  characters: number;
}

export function documentStats(doc: DocumentModel): DocumentStats {
  let links = 0;
  const count = (v: DocumentInline): void => {
    for (const r of runsOf(v)) if (r.link) links += 1;
  };
  for (const b of doc.blocks) {
    if (b.type === 'paragraph') count(b.text);
    else if (b.type === 'bullets') b.items.forEach(count);
    else if (b.type === 'table') [...(b.header ?? []), ...b.rows.flat()].forEach(count);
  }
  return {
    blocks: doc.blocks.length,
    headings: doc.blocks.filter((b) => b.type === 'heading').length,
    tables: doc.blocks.filter((b) => b.type === 'table').length,
    images: documentImages(doc).length,
    links,
    characters: documentTexts(doc).reduce((n, t) => n + t.length, 0),
  };
}

/** A link the writer accepts: https, http or mailto, no spaces or control characters. */
export function isDocumentLink(raw: string): boolean {
  const v = raw.trim();
  if (!v || /[\s\u0000-\u001f\u007f]/.test(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:';
  } catch {
    return false;
  }
}

/** Why a document cannot be written, as a closed reason; null when it can. Checked before the host is asked. */
export type DocumentProblem = 'too_long' | 'too_many_images' | 'too_many_cells' | 'bad_link' | 'bad_image';

export function documentProblem(doc: DocumentModel): DocumentProblem | null {
  const images = documentImages(doc);
  if (images.length > DOCUMENT_LIMITS.images) return 'too_many_images';
  for (const i of images) if ((i.file === null) === (i.step === null)) return 'bad_image';
  let cells = 0;
  let links = true;
  const check = (v: DocumentInline): void => {
    for (const r of runsOf(v)) if (r.link !== null && !isDocumentLink(r.link)) links = false;
  };
  for (const b of doc.blocks) {
    if (b.type === 'table') {
      cells += (b.header?.length ?? 0) + b.rows.reduce((n, r) => n + r.length, 0);
      [...(b.header ?? []), ...b.rows.flat()].forEach(check);
    } else if (b.type === 'paragraph') check(b.text);
    else if (b.type === 'bullets') b.items.forEach(check);
  }
  if (!links) return 'bad_link';
  if (cells > DOCUMENT_LIMITS.tableCells) return 'too_many_cells';
  if (documentTexts(doc).reduce((n, t) => n + t.length, 0) > DOCUMENT_LIMITS.totalChars) return 'too_long';
  return null;
}
