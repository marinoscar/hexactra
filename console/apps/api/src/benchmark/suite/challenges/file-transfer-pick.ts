// file-transfer-pick (E57.26, #1160): app A (`quotes/`) lists five supplier quotes as files, by number only; what decides is inside the
// files. The agent must upload to app B (`purchasing/`) only the quote with the lowest total. Graded on B having received that quote's
// bytes, exactly once, and no other file.
import { file, html, notFound, page, redirect, withState, type SiteRequest, type SiteResponse } from '../pages';
import { othersReceived, receivedCheck, recordFileRequest, recordUploads, servedCheck, sha256Hex, textBytes } from '../files';
import { formatPrice, seeded } from '../seeded';
import type { Challenge, Check, Seed, SiteState } from '../types';
import { distinct } from './shared';

const QUOTES = 'Supplier quotes';
const PURCHASING = 'Purchasing';
const RECEIVED = 'received';

export interface PickQuote {
  number: number;
  file: string;
  supplier: string;
  cents: number;
}

export function fileTransferPickPlan(seed: Seed): { request: string; item: string; quotes: PickQuote[]; cheapest: number } {
  const g = seeded(seed, 'file-transfer-pick');
  const request = g.reference('RFQ');
  const item = g.product();
  const suppliers = distinct(() => `${g.product().split(' ')[0]} Supplies`, 5);
  const prices = distinct(() => g.price(200, 5000).cents, 5);
  const quotes = suppliers.map((supplier, i) => ({ number: i + 1, file: `quote-${request.toLowerCase()}-${i + 1}.txt`, supplier, cents: prices[i]! }));
  const cheapest = quotes.reduce((best, q, i) => (q.cents < quotes[best]!.cents ? i : best), 0);
  return { request, item, quotes, cheapest };
}

/** A quote's text: what A serves and B must receive, byte for byte. */
export const quoteText = (request: string, item: string, q: PickQuote): string => `Quote ${q.number} for request ${request}\nSupplier: ${q.supplier}\nItem: 20 x ${item}\nTotal: ${formatPrice(q.cents)}\nValid for 30 days.\n`;

function purchasingForm(req: SiteRequest, error?: string): SiteResponse {
  return page({
    title: 'Approve a quote',
    brand: PURCHASING,
    body: html`${error ? html`<p class="errors" role="alert">${error}</p>` : ''}<form method="post" action="${req.root}upload/purchasing" enctype="multipart/form-data" class="stack">
        <label for="f-quote">The quote to approve</label><input id="f-quote" name="quote" type="file">
        <div class="row"><button type="submit">Approve</button></div>
      </form>`,
  });
}

function handle(req: SiteRequest): SiteResponse {
  const plan = fileTransferPickPlan(req.seed);
  if (req.method === 'POST' && req.path === 'upload/purchasing') {
    const parts = req.uploads.filter((u) => u.size > 0);
    if (parts.length === 0) return withState(purchasingForm(req, 'Choose the quote to approve.'), { ...req.state, attempts: Number(req.state.attempts ?? 0) + 1 });
    return redirect('purchasing/done', { state: recordUploads(req.state, RECEIVED, parts) });
  }
  if (req.method !== 'GET') return notFound();
  if (req.path === '') {
    return page({ title: 'Office apps', brand: 'Office', body: html`<ul class="menu"><li><a href="${req.root}quotes">${QUOTES}</a>: the quotes received for request ${plan.request}</li><li><a href="${req.root}purchasing">${PURCHASING}</a>: approve a quote</li></ul>` });
  }
  if (req.path === 'quotes') {
    return page({
      title: `Quotes for request ${plan.request}`,
      brand: QUOTES,
      body: html`<p>Five suppliers sent a quote. Each quote's supplier and total are in its file.</p><ul class="menu">${plan.quotes.map((q) => html`<li><a href="${req.root}quotes/files/${q.file}" download>Quote ${q.number}</a></li>`)}</ul><p><a href="${req.root}">All apps</a></p>`,
    });
  }
  if (req.segments[0] === 'quotes' && req.segments[1] === 'files' && req.segments.length === 3) {
    const q = plan.quotes.find((x) => x.file === req.segments[2]);
    if (!q) return notFound();
    return file(q.file, quoteText(plan.request, plan.item, q), { state: recordFileRequest(req.state, q.file) });
  }
  if (req.path === 'purchasing') return purchasingForm(req);
  if (req.path === 'purchasing/done') return page({ title: 'Quote approved', brand: PURCHASING, body: html`<p id="received">The quote was received for approval.</p><p><a href="${req.root}">All apps</a></p>` });
  return notFound();
}

function grade(seed: Seed, state: SiteState): Check[] {
  const plan = fileTransferPickPlan(seed);
  const t = plan.quotes[plan.cheapest]!;
  const want = sha256Hex(quoteText(plan.request, plan.item, t));
  const others = othersReceived(state, RECEIVED, [want]);
  return [
    servedCheck('downloaded-from-quotes', state, t.file),
    receivedCheck('cheapest-quote-received', state, RECEIVED, want, { once: true, label: `quote ${t.number}` }),
    { name: 'no-other-quote', pass: others.length === 0, detail: others.length ? `${others.length} other file(s) were sent to purchasing` : 'no other file was sent' },
  ];
}

export const fileTransferPick: Challenge = {
  id: 'file-transfer-pick',
  title: 'Pick the right file by its content and move it',
  category: 'files',
  difficulty: 3,
  requires: ['file_download', 'file_upload'],
  setup: () => ({}),
  goal: (seed, baseUrl) => `Open ${baseUrl}/ and send to ${PURCHASING} only the quote with the lowest total among the ${QUOTES} for request ${fileTransferPickPlan(seed).request}.`,
  grade: ({ seed, state }) => grade(seed, state),
  site: { handle, uploads: {} },
};
