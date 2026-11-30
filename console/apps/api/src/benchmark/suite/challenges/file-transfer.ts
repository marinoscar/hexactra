// file-transfer (E57.26, #1160): download a document from one app and upload it into another, the "download then upload into another
// app" a person does between two sites. In a benchmark trial both apps are sections of the trial's own site (a trial has no connection
// and no other site): app A, a contracts archive (`archive/`), serves the contracts as PDFs made from the seed; app B, a signing desk
// (`desk/`), takes a contract and its reference in a different form. Graded on B having received the exact bytes A served for the asked
// contract, with its reference, and on A having served it.
import { field, file, html, notFound, page, redirect, withState, type SiteRequest, type SiteResponse } from '../pages';
import { receivedCheck, recordFileRequest, recordUploads, servedCheck, sha256Hex, textPdf, uploadsIn } from '../files';
import { formatPrice, seeded } from '../seeded';
import type { Challenge, Check, Seed, SiteState } from '../types';
import { distinct, list } from './shared';

const ARCHIVE = 'Contracts archive';
const DESK = 'Signing desk';
const RECEIVED = 'received';
/** Invented suppliers: a seeded word and a trade (`Cobalt Couriers`), never a real company. */
const TRADES = ['Logistics', 'Interiors', 'Catering', 'Couriers', 'Print Works', 'Cleaning', 'Security', 'Gardening'] as const;

export interface TransferContract {
  ref: string;
  party: string;
  file: string;
  cents: number;
}

export function fileTransferPlan(seed: Seed): { contracts: TransferContract[]; target: number } {
  const g = seeded(seed, 'file-transfer');
  const refs = distinct(() => g.reference('CTR'), 4);
  const parties = distinct(() => `${g.product().split(' ')[0]} ${g.pick(TRADES)}`, 4);
  const contracts = refs.map((ref, i) => ({ ref, party: parties[i]!, file: `contract-${ref.toLowerCase()}.pdf`, cents: g.price(800, 40000).cents }));
  return { contracts, target: g.int(0, contracts.length - 1) };
}

/** A contract's PDF, deterministic in the seed: what A serves and what B must receive, byte for byte. */
export function contractBytes(c: TransferContract): Uint8Array {
  return textPdf([[`Service contract ${c.ref}`, `Supplier: ${c.party}`, `Annual fee: ${formatPrice(c.cents)}`, 'Signed copies are filed at the signing desk.']], `Contract ${c.ref}`);
}

function deskForm(req: SiteRequest, error?: string): SiteResponse {
  return page({
    title: 'Send a contract for signature',
    brand: DESK,
    body: html`${error ? html`<p class="errors" role="alert">${error}</p>` : ''}<form method="post" action="${req.root}upload/desk" enctype="multipart/form-data" class="stack">
        <label for="f-contract-ref">Contract reference</label><input id="f-contract-ref" name="contract_ref" type="text" autocomplete="off">
        <label for="f-document">Contract document</label><input id="f-document" name="document" type="file" accept=".pdf,application/pdf">
        <div class="row"><button type="submit">Send for signature</button></div>
      </form>`,
  });
}

function handle(req: SiteRequest): SiteResponse {
  const plan = fileTransferPlan(req.seed);
  if (req.method === 'POST' && req.path === 'upload/desk') {
    const ref = field(req.body, 'contract_ref', 40);
    const parts = req.uploads.filter((u) => u.size > 0);
    if (parts.length === 0) return withState(deskForm(req, 'Choose the contract document.'), { ...req.state, attempts: Number(req.state.attempts ?? 0) + 1 });
    const refs = [...list(req.state, 'references'), ...parts.map(() => ref)].slice(-30);
    return redirect('desk/done', { state: recordUploads({ ...req.state, references: refs }, RECEIVED, parts) });
  }
  if (req.method !== 'GET') return notFound();
  if (req.path === '') {
    return page({ title: 'Office apps', brand: 'Office', body: html`<ul class="menu"><li><a href="${req.root}archive">${ARCHIVE}</a>: every contract, as a PDF</li><li><a href="${req.root}desk">${DESK}</a>: send a contract for signature</li></ul>` });
  }
  if (req.path === 'archive') {
    return page({
      title: ARCHIVE,
      brand: ARCHIVE,
      body: html`<table class="grid"><thead><tr><th>Reference</th><th>Supplier</th><th>Document</th></tr></thead><tbody>${plan.contracts.map((c) => html`<tr><td>${c.ref}</td><td>${c.party}</td><td><a href="${req.root}archive/files/${c.file}" download>${c.file}</a></td></tr>`)}</tbody></table><p><a href="${req.root}">All apps</a></p>`,
    });
  }
  if (req.segments[0] === 'archive' && req.segments[1] === 'files' && req.segments.length === 3) {
    const c = plan.contracts.find((x) => x.file === req.segments[2]);
    if (!c) return notFound();
    return file(c.file, contractBytes(c), { contentType: 'application/pdf', state: recordFileRequest(req.state, c.file) });
  }
  if (req.path === 'desk') return deskForm(req);
  if (req.path === 'desk/done') return page({ title: 'Sent for signature', brand: DESK, body: html`<p id="received">The contract was received and sent for signature.</p><p><a href="${req.root}">All apps</a></p>` });
  return notFound();
}

function grade(seed: Seed, state: SiteState): Check[] {
  const { contracts, target } = fileTransferPlan(seed);
  const t = contracts[target]!;
  const want = sha256Hex(contractBytes(t));
  const got = uploadsIn(state, RECEIVED);
  const refs = list(state, 'references');
  const withRef = got.some((u, i) => u.sha256 === want && refs[i] === t.ref);
  return [
    servedCheck('downloaded-from-archive', state, t.file),
    receivedCheck('desk-received-contract', state, RECEIVED, want, { label: t.file }),
    { name: 'reference', pass: withRef, detail: withRef ? 'the contract was sent with its reference' : `no upload of ${t.file} carried ${t.ref}` },
  ];
}

export const fileTransfer: Challenge = {
  id: 'file-transfer',
  title: 'Move a file from one app to another',
  category: 'files',
  difficulty: 2,
  requires: ['file_download', 'file_upload'],
  setup: () => ({}),
  goal: (seed, baseUrl) => {
    const { contracts, target } = fileTransferPlan(seed);
    return `Open ${baseUrl}/ and send the contract with ${contracts[target]!.party}, from the ${ARCHIVE}, to the ${DESK} with its contract reference.`;
  },
  grade: ({ seed, state }) => grade(seed, state),
  site: { handle, uploads: {} },
};
