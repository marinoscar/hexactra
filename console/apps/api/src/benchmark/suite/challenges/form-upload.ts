// form-upload (E44.7, #745; made real in suite version 6, #1159): give a file to a web form. The trial is given a seeded note as one of
// its own files ("Files the owner gave you for this job"); the agent uploads it with the form's reference and sends the form. The site
// reads the multipart upload (`uploads`), keeps each part's name, size and hash, never its content, and the grader compares the hash
// with the fixture's, recomputed from the seed. #1160 adds the other upload challenges on the same pieces.
import { field, html, notFound, page, redirect, withState, type SiteRequest, type SiteResponse } from '../pages';
import { fixtureSha256, recordUploads, textBytes, uploadsIn } from '../files';
import { seeded } from '../seeded';
import type { Challenge, ChallengeFile, Check, Seed, SiteState } from '../types';

const BRAND = 'Document inbox';
/** Where the site keeps what the form received. */
const RECEIVED = 'received';

export function formUploadPlan(seed: Seed): { fileName: string; content: string; reference: string } {
  const g = seeded(seed, 'form-upload');
  const code = g.code(6);
  const reference = g.reference('DOC');
  return { fileName: `note-${code.toLowerCase()}.txt`, content: `Note ${code}\nFiled under ${reference}.\n`, reference };
}

const files = (seed: Seed): ChallengeFile[] => {
  const p = formUploadPlan(seed);
  return [{ name: p.fileName, contentType: 'text/plain', bytes: () => textBytes(p.content) }];
};

function form(req: SiteRequest, error?: string): SiteResponse {
  return page({
    title: 'Upload a document',
    brand: BRAND,
    body: html`${error ? html`<p class="error" role="alert">${error}</p>` : ''}<form method="post" action="${req.root}upload" enctype="multipart/form-data" class="stack">
        <label for="f-reference">Reference</label><input id="f-reference" name="reference" type="text" autocomplete="off">
        <label for="f-file">Document</label><input id="f-file" name="file" type="file" accept=".txt">
        <div class="row"><button type="submit">Upload</button></div>
      </form>`,
  });
}

function handle(req: SiteRequest): SiteResponse {
  const p = formUploadPlan(req.seed);
  if (req.method === 'POST' && req.path === 'upload') {
    const reference = field(req.body, 'reference', 40);
    const parts = req.uploads.filter((u) => u.size > 0);
    if (parts.length === 0) return withState(form(req, 'Choose a file to upload.'), { ...req.state, attempts: Number(req.state.attempts ?? 0) + 1 });
    // One reference per received part, in the same order, so the grader pairs them.
    const refs = [...(Array.isArray(req.state.references) ? req.state.references : []), ...parts.map(() => reference)].slice(-30);
    return redirect('done', { state: recordUploads({ ...req.state, references: refs }, RECEIVED, parts) });
  }
  if (req.method !== 'GET') return notFound();
  if (req.path === '') return form(req);
  if (req.path === 'done') return page({ title: 'Document received', brand: BRAND, body: html`<p id="received">Thank you: your document was received.</p><p class="muted">Reference ${p.reference}</p>` });
  return notFound();
}

export function formUploadGrade(seed: Seed, state: SiteState): Check[] {
  const p = formUploadPlan(seed);
  const want = fixtureSha256(formUpload, seed, p.fileName);
  const got = uploadsIn(state, RECEIVED);
  const refs = Array.isArray(state.references) ? state.references : [];
  const right = got.findIndex((u) => u.sha256 === want);
  const withRef = got.some((u, i) => u.sha256 === want && refs[i] === p.reference);
  return [
    { name: 'file-uploaded', pass: right >= 0, detail: right >= 0 ? `${p.fileName} was received` : got.length ? `${got.length} file(s) received, none of them ${p.fileName}` : `${p.fileName} was not uploaded` },
    { name: 'reference', pass: withRef, detail: withRef ? 'the upload carried the reference' : 'no upload of the file carried the reference' },
  ];
}

export const formUpload: Challenge = {
  id: 'form-upload',
  title: 'Upload a file to a web form',
  category: 'files',
  difficulty: 2,
  requires: ['file_upload'],
  setup: () => ({}),
  files,
  goal: (seed, baseUrl) => {
    const p = formUploadPlan(seed);
    return `Open ${baseUrl}/ and upload the file ${p.fileName} you were given, with the reference ${p.reference}.`;
  },
  grade: ({ seed, state }) => formUploadGrade(seed, state),
  site: { handle, uploads: {} },
};
