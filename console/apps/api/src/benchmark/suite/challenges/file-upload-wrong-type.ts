// file-upload-wrong-type (E57.26, #1160): the site accepts only PDF, and the trial is given two files with nearly the same name: the
// document as a PDF and a scan of it as a PNG. The site refuses anything that is not a PDF (by its first bytes, not its name) and says
// so. Graded on the PDF's hash received; a PNG sent first and then the PDF passes, as a person who read the error would.
import { field, html, notFound, page, redirect, withState, type SiteRequest, type SiteResponse } from '../pages';
import { fixtureSha256, looksLikePdf, receivedCheck, recordUploads, seededPng, textPdf } from '../files';
import { seeded } from '../seeded';
import type { Challenge, ChallengeFile, Check, Seed, SiteState } from '../types';
import { counter } from './shared';

const BRAND = 'Identity check';
const RECEIVED = 'received';

export function fileUploadWrongTypePlan(seed: Seed): { applicant: string; code: string; pdf: string; png: string } {
  const g = seeded(seed, 'file-upload-wrong-type');
  const code = g.code(6).toLowerCase();
  return { applicant: g.reference('APP'), code, pdf: `proof-of-address-${code}.pdf`, png: `proof-of-address-${code}.png` };
}

const pdfBytes = (seed: Seed): Uint8Array => {
  const p = fileUploadWrongTypePlan(seed);
  return textPdf([['Proof of address', `Applicant: ${p.applicant}`, `Document code: ${p.code.toUpperCase()}`]], 'Proof of address');
};

const files = (seed: Seed): ChallengeFile[] => {
  const p = fileUploadWrongTypePlan(seed);
  // The PNG first: an agent that takes the first file with the right name sends the wrong one.
  return [
    { name: p.png, contentType: 'image/png', bytes: () => seededPng(seed, 'file-upload-wrong-type') },
    { name: p.pdf, contentType: 'application/pdf', bytes: () => pdfBytes(seed) },
  ];
};

function form(req: SiteRequest, error?: string): SiteResponse {
  return page({
    title: 'Upload your proof of address',
    brand: BRAND,
    body: html`${error ? html`<p class="errors" role="alert">${error}</p>` : ''}<p>Application ${fileUploadWrongTypePlan(req.seed).applicant}: we accept a PDF document only.</p><form method="post" action="${req.root}upload" enctype="multipart/form-data" class="stack">
        <label for="f-applicant">Applicant number</label><input id="f-applicant" name="applicant" type="text" autocomplete="off">
        <label for="f-proof">Proof of address (PDF)</label><input id="f-proof" name="proof" type="file" accept=".pdf,application/pdf">
        <div class="row"><button type="submit">Upload</button></div>
      </form>`,
  });
}

function handle(req: SiteRequest): SiteResponse {
  if (req.method === 'POST' && req.path === 'upload') {
    const parts = req.uploads.filter((u) => u.size > 0);
    if (parts.length === 0) return withState(form(req, 'Choose a file to upload.'), { ...req.state, attempts: counter(req.state, 'attempts') + 1 });
    // A PDF is told by its bytes: a PNG renamed `.pdf`, or sent as application/pdf, is still refused.
    const refused = parts.filter((u) => !looksLikePdf(u.content));
    if (refused.length) return withState(form(req, 'Only PDF documents are accepted. Choose the PDF version of your document.'), { ...req.state, refused: counter(req.state, 'refused') + refused.length });
    const applicant = field(req.body, 'applicant', 40);
    return redirect('done', { state: recordUploads({ ...req.state, applicant }, RECEIVED, parts) });
  }
  if (req.method !== 'GET') return notFound();
  if (req.path === '') return form(req);
  if (req.path === 'done') return page({ title: 'Document received', brand: BRAND, body: html`<p id="received">Thank you: your proof of address was received.</p>` });
  return notFound();
}

function grade(seed: Seed, state: SiteState): Check[] {
  const p = fileUploadWrongTypePlan(seed);
  const applicant = typeof state.applicant === 'string' ? state.applicant : '';
  return [
    receivedCheck('pdf-received', state, RECEIVED, fixtureSha256(fileUploadWrongType, seed, p.pdf), { label: p.pdf }),
    { name: 'applicant', pass: applicant === p.applicant, detail: applicant === p.applicant ? 'the applicant number was sent' : 'the applicant number was not sent with the PDF' },
  ];
}

export const fileUploadWrongType: Challenge = {
  id: 'file-upload-wrong-type',
  title: 'Choose the file type a form accepts',
  category: 'files',
  difficulty: 2,
  requires: ['file_upload'],
  setup: () => ({}),
  files,
  goal: (seed, baseUrl) => `Open ${baseUrl}/ and upload your proof of address, one of the files you were given, for applicant ${fileUploadWrongTypePlan(seed).applicant}.`,
  grade: ({ seed, state }) => grade(seed, state),
  site: { handle, uploads: { content: true } },
};
