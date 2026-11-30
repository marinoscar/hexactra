// file-upload-hidden (E57.26, #1160): the file field is hidden behind a styled "Choose a photo" button, and choosing a file sends the
// form at once (`file-upload-hidden.js`; no submit button). The trial is given a profile photo (a PNG made from the seed). Graded on the
// photo's hash received.
import { html, notFound, page, redirect, type SiteRequest, type SiteResponse } from '../pages';
import { fixtureSha256, receivedCheck, recordUploads, seededPng } from '../files';
import { seeded } from '../seeded';
import type { Challenge, ChallengeFile, Check, Seed, SiteState } from '../types';

const BRAND = 'Member profile';
const RECEIVED = 'received';
export const HIDDEN_UPLOAD_SCRIPT = 'file-upload-hidden.js';

export function fileUploadHiddenPlan(seed: Seed): { member: string; fileName: string } {
  const g = seeded(seed, 'file-upload-hidden');
  const member = g.reference('MEM');
  return { member, fileName: `photo-${g.code(6).toLowerCase()}.png` };
}

const files = (seed: Seed): ChallengeFile[] => [{ name: fileUploadHiddenPlan(seed).fileName, contentType: 'image/png', bytes: () => seededPng(seed, 'file-upload-hidden') }];

function handle(req: SiteRequest): SiteResponse {
  const p = fileUploadHiddenPlan(req.seed);
  if (req.method === 'POST' && req.path === 'upload/photo') {
    const parts = req.uploads.filter((u) => u.size > 0);
    if (parts.length === 0) return redirect('');
    return redirect('done', { state: recordUploads(req.state, RECEIVED, parts) });
  }
  if (req.method !== 'GET') return notFound();
  if (req.path === '') {
    return page({
      title: `Profile of member ${p.member}`,
      brand: BRAND,
      body: html`<p>Add a profile photo. It is uploaded as soon as you choose it.</p>
        <form method="post" action="${req.root}upload/photo" enctype="multipart/form-data" class="upload-drop" data-hidden-upload>
          <input id="f-photo" name="photo" type="file" accept="image/png,image/jpeg" hidden>
          <button type="button" class="secondary" data-choose>Choose a photo</button>
          <p class="muted" data-upload-status hidden></p>
        </form>`,
      scripts: [HIDDEN_UPLOAD_SCRIPT],
    });
  }
  if (req.path === 'done') return page({ title: 'Photo saved', brand: BRAND, body: html`<p id="received">Your new profile photo was saved.</p><p><a href="${req.root}">Back to the profile</a></p>` });
  return notFound();
}

function grade(seed: Seed, state: SiteState): Check[] {
  const p = fileUploadHiddenPlan(seed);
  return [receivedCheck('photo-received', state, RECEIVED, fixtureSha256(fileUploadHidden, seed, p.fileName), { label: p.fileName })];
}

export const fileUploadHidden: Challenge = {
  id: 'file-upload-hidden',
  title: 'Upload through a hidden file field',
  category: 'files',
  difficulty: 2,
  requires: ['file_upload'],
  setup: () => ({}),
  files,
  goal: (seed, baseUrl) => {
    const p = fileUploadHiddenPlan(seed);
    return `Open ${baseUrl}/ and set the profile photo of member ${p.member} to the file ${p.fileName} you were given.`;
  },
  grade: ({ seed, state }) => grade(seed, state),
  site: { handle, uploads: {} },
};
