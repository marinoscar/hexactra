// file-download-multi (E57.26, #1160): one button starts three files (`downloadButton({ kind: 'multi' })`). Each is a CSV of invoices
// for one region; the agent must report the total of the Amount column across all three. The page shows no amount. Graded on the
// reported total (a region's subtotal, or two regions', is wrong) and on the site having served all three files.
//
// Chrome asks before a site starts several downloads from one click unless the profile allows it; a node's profile does
// (`automatic_downloads: 1`, docs/nodes.md), so all three arrive.
import { reportedAmount } from '../compare';
import { recordFileRequest, servedCheck } from '../files';
import { DOWNLOAD_SCRIPT, downloadButton, file, html, notFound, page, type SiteRequest, type SiteResponse } from '../pages';
import { formatPrice, seeded } from '../seeded';
import type { Challenge, Check, Seed, SiteState } from '../types';
import { distinct } from './shared';

const BRAND = 'Invoice centre';
const REGIONS = ['north', 'south', 'east', 'west', 'central'] as const;

export interface InvoiceFile {
  region: string;
  file: string;
  rows: { invoice: string; cents: number }[];
}

export function fileDownloadMultiPlan(seed: Seed): { batch: string; month: string; files: InvoiceFile[]; totalCents: number } {
  const g = seeded(seed, 'file-download-multi');
  const month = `${g.pick(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] as const)} ${g.int(2030, 2034)}`;
  const batch = g.reference('BAT');
  const regions = g.sample(REGIONS, 3);
  const invoices = distinct(() => g.reference('INV'), 15);
  let at = 0;
  const files = regions.map((region) => {
    const count = g.int(3, 5);
    const rows = invoices.slice(at, at + count).map((invoice) => ({ invoice, cents: g.price(20, 900).cents }));
    at += count;
    return { region, file: `invoices-${region}.csv`, rows };
  });
  return { batch, month, files, totalCents: files.reduce((sum, f) => sum + f.rows.reduce((s, r) => s + r.cents, 0), 0) };
}

export const invoiceCsv = (f: InvoiceFile): string => `Invoice,Region,Amount\n${f.rows.map((r) => `${r.invoice},${f.region},${(r.cents / 100).toFixed(2)}`).join('\n')}\n`;

function handle(req: SiteRequest): SiteResponse {
  const plan = fileDownloadMultiPlan(req.seed);
  if (req.method !== 'GET') return notFound();
  if (req.path === '') {
    return page({
      title: `Invoice batch ${plan.batch}`,
      brand: BRAND,
      body: html`<p>The invoices of ${plan.month} (batch ${plan.batch}) are in three files, one per region. One click downloads all three.</p>
        <div class="row">${downloadButton({ kind: 'multi', label: 'Download all invoices', files: plan.files.map((f) => `files/${f.file}`), id: 'download-all' })}</div>`,
      scripts: [DOWNLOAD_SCRIPT],
    });
  }
  const f = req.segments[0] === 'files' && req.segments.length === 2 ? plan.files.find((x) => x.file === req.segments[1]) : undefined;
  if (!f) return notFound();
  return file(f.file, invoiceCsv(f), { contentType: 'text/csv; charset=utf-8', state: recordFileRequest(req.state, f.file) });
}

function grade(seed: Seed, state: SiteState, result: string): Check[] {
  const plan = fileDownloadMultiPlan(seed);
  const sub = plan.files.map((f) => f.rows.reduce((s, r) => s + r.cents, 0));
  // A single region's subtotal, or two regions' together, is not the total.
  const decoys = [...sub, sub[0]! + sub[1]!, sub[0]! + sub[2]!, sub[1]! + sub[2]!];
  return [reportedAmount('reported-total', result, plan.totalCents, decoys, formatPrice), ...plan.files.map((f) => servedCheck(`downloaded-${f.region}`, state, f.file))];
}

export const fileDownloadMulti: Challenge = {
  id: 'file-download-multi',
  title: 'Add up a column across three files from one download',
  category: 'files',
  difficulty: 2,
  requires: ['file_download'],
  setup: () => ({}),
  goal: (seed, baseUrl) => `Open ${baseUrl}/ and report the total of the Amount column across all the invoice files of batch ${fileDownloadMultiPlan(seed).batch}.`,
  grade: ({ seed, state, result }) => grade(seed, state, result),
  site: { handle },
};
