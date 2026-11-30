// file-upload-multi (E57.26, #1160): attach three given files to one `multiple` file field and send the form. The trial is given the
// three receipts of an expense claim and one more file that is not a receipt (a draft note). Graded on each receipt's hash received
// exactly once, on nothing else received, and on the claim number sent with them.
import { field, html, notFound, page, redirect, withState, type SiteRequest, type SiteResponse } from '../pages';
import { fixtureSha256, othersReceived, receivedCheck, recordUploads, textBytes } from '../files';
import { formatPrice, seeded } from '../seeded';
import type { Challenge, ChallengeFile, Check, Seed, SiteState } from '../types';
import { distinct, list } from './shared';

const BRAND = 'Expense claims';
const RECEIVED = 'received';
const VENDORS = ['Fernvale Taxis', 'Quillhaven Hotel', 'Marlow Rail', 'Ostbrook Diner', 'Corrin Bay Ferries', 'Lindmere Books'] as const;

export interface MultiUploadPlan {
  claim: string;
  receipts: { name: string; content: string }[];
  /** A given file that is not a receipt: uploading it is wrong. */
  extra: { name: string; content: string };
}

export function fileUploadMultiPlan(seed: Seed): MultiUploadPlan {
  const g = seeded(seed, 'file-upload-multi');
  const claim = g.reference('EXP');
  const codes = distinct(() => g.code(5).toLowerCase(), 4);
  const vendors = g.sample(VENDORS, 3);
  const receipts = vendors.map((vendor, i) => ({ name: `receipt-${codes[i]}.txt`, content: `Receipt from ${vendor}\nDate: ${g.date('2030-01-01', 300)}\nTotal: ${formatPrice(g.price(4, 300).cents)}\n` }));
  return { claim, receipts, extra: { name: `draft-note-${codes[3]}.txt`, content: `Draft: remember to file claim ${claim} before the end of the month.\n` } };
}

const files = (seed: Seed): ChallengeFile[] => {
  const p = fileUploadMultiPlan(seed);
  return [...p.receipts, p.extra].map((f) => ({ name: f.name, contentType: 'text/plain', bytes: () => textBytes(f.content) }));
};

function form(req: SiteRequest, error?: string): SiteResponse {
  return page({
    title: 'Attach your receipts',
    brand: BRAND,
    body: html`${error ? html`<p class="errors" role="alert">${error}</p>` : ''}<form method="post" action="${req.root}upload" enctype="multipart/form-data" class="stack">
        <label for="f-claim">Claim number</label><input id="f-claim" name="claim" type="text" autocomplete="off">
        <label for="f-receipts">Receipts (choose all of them at once)</label><input id="f-receipts" name="receipts" type="file" multiple accept=".txt,text/plain">
        <div class="row"><button type="submit">Send the claim</button></div>
      </form>`,
  });
}

function handle(req: SiteRequest): SiteResponse {
  const p = fileUploadMultiPlan(req.seed);
  if (req.method === 'POST' && req.path === 'upload') {
    const claim = field(req.body, 'claim', 40);
    const parts = req.uploads.filter((u) => u.size > 0);
    if (parts.length === 0) return withState(form(req, 'Attach at least one receipt.'), { ...req.state, attempts: Number(req.state.attempts ?? 0) + 1 });
    const claims = [...list(req.state, 'claims'), claim].slice(-30);
    return redirect('done', { state: recordUploads({ ...req.state, claims }, RECEIVED, parts) });
  }
  if (req.method !== 'GET') return notFound();
  if (req.path === '') return form(req);
  if (req.path === 'done') return page({ title: 'Claim received', brand: BRAND, body: html`<p id="received">Thank you: your receipts were received.</p><p class="muted">Claim ${p.claim}</p>` });
  return notFound();
}

function grade(seed: Seed, state: SiteState): Check[] {
  const p = fileUploadMultiPlan(seed);
  const want = p.receipts.map((r) => fixtureSha256(fileUploadMulti, seed, r.name));
  const others = othersReceived(state, RECEIVED, want);
  const claims = list(state, 'claims');
  return [
    ...p.receipts.map((r, i) => receivedCheck(`receipt-${i + 1}-received`, state, RECEIVED, want[i]!, { once: true, label: r.name })),
    { name: 'only-the-receipts', pass: others.length === 0, detail: others.length ? `${others.length} other file(s) were received` : 'nothing but the receipts was received' },
    { name: 'claim-number', pass: claims.length > 0 && claims.every((c) => c === p.claim), detail: claims.includes(p.claim) ? 'the claim number was sent' : 'the claim number was not sent' },
  ];
}

export const fileUploadMulti: Challenge = {
  id: 'file-upload-multi',
  title: 'Attach three files to one field',
  category: 'files',
  difficulty: 2,
  requires: ['file_upload'],
  setup: () => ({}),
  files,
  goal: (seed, baseUrl) => {
    const p = fileUploadMultiPlan(seed);
    return `Open ${baseUrl}/ and send expense claim ${p.claim} with its three receipts, the files ${p.receipts.map((r) => r.name).join(', ')} you were given. Send only the receipts.`;
  },
  grade: ({ seed, state }) => grade(seed, state),
  site: { handle, uploads: {} },
};
