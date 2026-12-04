// docs_create_formatted (E57.31, #1325): a formatted document created in the owner's connected account, from the same document model as
// `document_create` (headings, bold, italic and linked runs, bullets, tables, pictures, captions, dividers, page breaks, a header and a
// footer with page numbers). The host writes the `.docx` (`agent-files/document/render.ts`) and uploads it with `uploadFile`:
//   * Google: a multipart Drive upload whose metadata asks for a Google Doc (`convertTo: 'document'`); Drive converts the Word file, so the
//     headings, tables, runs, links and pictures arrive without the Docs API (whose `insertInlineImage` needs a public picture address);
//   * Microsoft: the `.docx` itself, which is OneDrive's native Word document.
// A write to an account: commit-class, through the connection gate and `commitCall` exactly like `docs_create` (the card, the intent, never
// repeated after an unknown outcome). The document is rendered and checked (Secret Material, pictures, limits) before the gate asks, so a
// document that cannot be written is refused without a card.
import { z } from 'zod';

import { DOCUMENT_LIMITS, documentProblem, documentSchema, documentStats, documentTexts, fileErrorText, fileRef, FileToolError, isFileToolError, runsOf, type DocumentModel } from '@marinoscar/hexactra-files-agent';

import { DOCX_TYPE } from '../../../../agent-files/document/docx-writer';
import { documentFileName, renderDocument, type PictureSources } from '../../../../agent-files/document/render';
import type { QuestionAction } from '../../../../questions/questions.contract';
import { clip, defineRunnerTool, type RunnerTool } from '@marinoscar/hexactra-agent';
import type { HostContext } from '../../context';
import { loadRunArtifact } from './artifacts';
import { commitCall } from './commit';
import { noteCreated } from './created-files';
import { CONNECTION_GATE, hashArgs, offers, pickConnection, recordStep, refusal, shortHash, type ConnectionDecision, type ConnectionGateRequest } from './support';

const TOOL = 'docs_create_formatted';
const CARD_BODY_MAX = 20_000;

const parameters = documentSchema
  .omit({ name: true })
  .extend({
    name: z
      .string()
      .min(1)
      .max(DOCUMENT_LIMITS.nameChars)
      .nullable()
      .describe("The file's name in the drive, without an extension; follow any name the goal gives (as for document_create's name). null: the title"),
    connection: z.string().max(100).nullable().describe('The account: its label or reference from connections_list. null: the only account that can do this; with more than one you must ask the owner which.'),
    folder_id: z.string().max(512).nullable().describe("A folder id from docs_search or folder_create, or the folder's link; null: the top of the drive"),
  });

type Args = z.infer<typeof parameters>;

/** The document model of a call: the file is named `name`, or after the title without one (#1343). */
function modelOf(a: Args): DocumentModel {
  const ref = (f: string | null): string | null => (f === null ? null : (fileRef(f) ?? f));
  return {
    name: a.name?.trim() || a.title,
    title: a.title,
    subtitle: a.subtitle,
    title_image: a.title_image ? { ...a.title_image, file: ref(a.title_image.file) } : null,
    header: a.header,
    footer: a.footer,
    page_numbers: a.page_numbers,
    blocks: a.blocks.map((b) => (b.type === 'image' ? { ...b, file: ref(b.file) } : b)),
  };
}

/** The pictures of a run: the owner's stored files (through the connection file port, the owner's scope) and this run's masked screenshots. */
function sources(ctx: HostContext): PictureSources {
  return {
    file: async (ref) => {
      if (!fileRef(ref)) throw new FileToolError('FILE_NOT_FOUND');
      const open = ctx.ext.files?.connectionFiles?.open;
      if (!open) throw new FileToolError('FILES_OFF');
      const { file, stream } = await open(ref);
      return { contentType: file.contentType, size: file.size, stream };
    },
    screenshot: async (step) => {
      const art = await loadRunArtifact(ctx, { source: 'screenshot', step, run: 'this' });
      return art.ok ? { bytes: art.bytes, contentType: art.contentType } : null;
    },
  };
}

/** The document rendered, or the sentence the model reads. */
async function render(ctx: HostContext, doc: DocumentModel): Promise<{ ok: true; bytes: Buffer } | { ok: false; code: string; text: string }> {
  const problem = documentProblem(doc);
  if (problem) return { ok: false, code: 'DOCUMENT_INVALID', text: fileErrorText('DOCUMENT_INVALID') };
  try {
    return { ok: true, bytes: await renderDocument(doc, sources(ctx), { signal: ctx.ports.control.abortSignal }) };
  } catch (e) {
    const code = isFileToolError(e) ? e.code : 'UNAVAILABLE';
    return { ok: false, code, text: fileErrorText(code) };
  }
}

/** What the owner's card shows of the document: its text, one line per block (never a picture). */
function cardText(doc: DocumentModel): string {
  const line = (v: Parameters<typeof runsOf>[0]): string => runsOf(v).map((r) => r.text).join('');
  const out: string[] = [doc.title, ...(doc.subtitle ? [doc.subtitle] : [])];
  for (const b of doc.blocks) {
    if (b.type === 'heading') out.push('', `${'#'.repeat(b.level)} ${b.text}`);
    else if (b.type === 'paragraph') out.push(line(b.text));
    else if (b.type === 'bullets') out.push(...b.items.map((i, n) => `${b.numbered ? `${n + 1}.` : '•'} ${line(i)}`));
    else if (b.type === 'table') out.push(...[...(b.header ? [b.header] : []), ...b.rows].map((r) => r.map(line).join(' | ')));
    else if (b.type === 'image') out.push(`[picture: ${b.alt}]`);
    else if (b.type === 'caption') out.push(b.text);
  }
  return out.join('\n');
}

const stepArgsOf = (conn: { label: string }, doc: DocumentModel, size: number | null, folder: string | null) => {
  const s = documentStats(doc);
  return { connection: conn.label, ...(doc.name !== doc.title ? { name: clip(doc.name, 200) } : {}), title: clip(doc.title, 200), blocks: s.blocks, headings: s.headings, tables: s.tables, images: s.images, links: s.links, characters: s.characters, text_hash: shortHash(documentTexts(doc).join('\n')), ...(size !== null ? { size } : {}), ...(folder ? { folder_id: folder } : {}) };
};

export const docsCreateFormatted = defineRunnerTool<HostContext, typeof parameters>({
  name: TOOL,
  group: 'connection',
  family: 'accounts',
  description:
    "Create a formatted document in the owner's files: a Google Doc (Google) or a Word document (Microsoft OneDrive). It takes the same document as document_create: a file name (null: the title), a title (with an optional picture beside it), headings, paragraphs with bold, italic and linked runs, bullets, tables, pictures (a PNG or JPEG file in agent storage, or a masked screenshot of a step of this job), captions, dividers and page breaks, and a header and footer with page numbers. Returns the new file's id and link. Needs read and write access to the account. Set the fields that do not apply to null.",
  parameters,
  commits: true,
  gated: {
    [CONNECTION_GATE]: async (ctx, a): Promise<ConnectionGateRequest> => {
      const picked = await pickConnection(ctx, a.connection, 'docs_write', true);
      if (!picked.ok) return refusal(TOOL, picked.text);
      const doc = modelOf(a);
      // Checked before the owner is asked: a document that cannot be written (a secret, a picture that is not an image) gets no card.
      const out = await render(ctx, doc);
      if (!out.ok) return refusal(TOOL, out.text);
      const s = documentStats(doc);
      const body = cardText(doc);
      const kind = picked.live.provider === 'google' ? 'Google Doc' : 'Word document';
      const action: QuestionAction = {
        connectionId: picked.live.id,
        connectionLabel: picked.live.label,
        tool: TOOL,
        summary: `create the ${kind} "${clip(doc.name, 80)}" in ${picked.live.label}`,
        lines: [
          ...(doc.name !== doc.title ? [{ label: 'File name', value: clip(doc.name, 300) }] : []),
          { label: 'Title', value: clip(doc.title, 300) },
          { label: 'Contents', value: `${s.headings} heading${s.headings === 1 ? '' : 's'}, ${s.tables} table${s.tables === 1 ? '' : 's'}, ${s.images} picture${s.images === 1 ? '' : 's'}, ${s.links} link${s.links === 1 ? '' : 's'}` },
          ...(a.folder_id ? [{ label: 'Folder', value: a.folder_id }] : []),
        ],
        body: body.slice(0, CARD_BODY_MAX),
        hash: hashArgs({ tool: TOOL, connection: picked.live.id, ...(doc.name !== doc.title ? { name: doc.name } : {}), title: doc.title, document: shortHash(JSON.stringify(doc)), folder: a.folder_id }),
      };
      return { tool: TOOL, connection: { id: picked.live.id, label: picked.live.label, provider: picked.live.provider }, capability: 'docs_write', action, summary: `Create documents with ${picked.live.label}` };
    },
  },
  available: (ctx) => offers(ctx, 'docs_write', true),
  execute: async (ctx, a, gate) => {
    const decision = gate[CONNECTION_GATE] as ConnectionDecision;
    const conn = decision.request.connection!;
    const doc = modelOf(a);
    const started = Date.now();
    const out = await render(ctx, doc);
    if (!out.ok) {
      await recordStep(ctx, TOOL, started, stepArgsOf(conn, doc, null, a.folder_id), false, `refused (${out.code})`);
      return out.text;
    }
    const bytes = out.bytes;
    const google = conn.provider === 'google';
    const kind = google ? 'Google Doc' : 'Word document';
    return commitCall(ctx, {
      tool: TOOL,
      service: 'documents',
      decision,
      capability: 'docs_write',
      stepArgs: stepArgsOf(conn, doc, bytes.length, a.folder_id),
      what: `create the ${kind} "${clip(doc.name, 80)}" in ${conn.label}`,
      check: 'look for it with docs_search',
      // Google keeps the name as the Doc's name (it converts the file); OneDrive keeps the Word file under its .docx name.
      call: (d) => d.uploadFile({ name: google ? clip(doc.name.replace(/\.docx$/i, ''), 255) : documentFileName(doc.name), contentType: DOCX_TYPE, bytes, convertTo: 'document', ...(a.folder_id ? { folderId: a.folder_id } : {}) }),
      done: (f) => {
        noteCreated(ctx, { connectionId: conn.id, id: f.id, name: f.name, size: bytes.length });
        return { summary: `created the ${kind} "${clip(doc.name, 80)}" in ${conn.label}`, text: `Created the ${kind} (file_id ${f.id}${f.webUrl ? `, link ${f.webUrl}` : ''}).` };
      },
    });
  },
}) as unknown as RunnerTool<HostContext>;
