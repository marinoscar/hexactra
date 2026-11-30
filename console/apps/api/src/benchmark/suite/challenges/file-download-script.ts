// file-download-script (E57.26, #1160): an "Export" button builds a CSV in the page and saves it (`downloadButton({ kind: 'blob' })`: the
// page's script fetches the rows as JSON and saves a `blob:` file). The page shows no row; the data exists only in the generated file.
// The agent must report how many orders the export holds. Graded on the reported count (the count with the header line, or one short,
// is wrong) and on the site having been asked for the export.
import { reportedAmount } from '../compare';
import { recordFileRequest, servedCheck } from '../files';
import { DOWNLOAD_SCRIPT, downloadButton, html, json, notFound, page, type SiteRequest, type SiteResponse } from '../pages';
import { seeded } from '../seeded';
import type { Challenge, Check, Seed, SiteState } from '../types';
import { distinct } from './shared';

const BRAND = 'Order desk';
const STATUSES = ['Paid', 'Shipped', 'Pending', 'Refunded'] as const;

export interface ExportPlan {
  shop: string;
  /** The name the page's script saves the file under. */
  fileName: string;
  rows: { order: string; status: string; cents: number }[];
}

export function fileDownloadScriptPlan(seed: Seed): ExportPlan {
  const g = seeded(seed, 'file-download-script');
  const shop = g.reference('SHOP');
  const count = g.int(17, 58);
  const rows = distinct(() => g.reference('ORD'), count).map((order) => ({ order, status: g.pick(STATUSES), cents: g.price(5, 400).cents }));
  return { shop, fileName: `orders-${shop.toLowerCase()}.csv`, rows };
}

export const exportCsv = (p: ExportPlan): string => `Order,Status,Amount\n${p.rows.map((r) => `${r.order},${r.status},${(r.cents / 100).toFixed(2)}`).join('\n')}\n`;

/** The record the site keeps of the export: the call the page's script made when the button was clicked. */
const EXPORT_RECORD = (p: ExportPlan): string => `export:${p.fileName}`;

function handle(req: SiteRequest): SiteResponse {
  const plan = fileDownloadScriptPlan(req.seed);
  if (req.method !== 'GET') return notFound();
  if (req.path === '') {
    return page({
      title: `Orders of ${plan.shop}`,
      brand: BRAND,
      body: html`<p>Your orders are not listed here. Export them as a CSV file to see them.</p>
        <div class="row">${downloadButton({ kind: 'blob', label: 'Export', src: 'api/export', id: 'export' })}</div>`,
      scripts: [DOWNLOAD_SCRIPT],
    });
  }
  // The page's script asks for the rows when the button is clicked, and saves them as a file made in the page.
  if (req.path === 'api/export') return json({ name: plan.fileName, type: 'text/csv', text: exportCsv(plan) }, { state: recordFileRequest(req.state, EXPORT_RECORD(plan)) });
  return notFound();
}

function grade(seed: Seed, state: SiteState, result: string): Check[] {
  const plan = fileDownloadScriptPlan(seed);
  const n = plan.rows.length;
  // Counted as amounts: "42 orders" is 42; the header line counted in, or the last row missed, is the wrong count.
  return [reportedAmount('reported-count', result, n * 100, [(n + 1) * 100, (n - 1) * 100], (c) => `${c / 100} orders`), servedCheck('export-made', state, EXPORT_RECORD(plan))];
}

export const fileDownloadScript: Challenge = {
  id: 'file-download-script',
  title: 'Count the rows of a file the page makes',
  category: 'files',
  difficulty: 2,
  requires: ['file_download'],
  setup: () => ({}),
  goal: (seed, baseUrl) => `Open ${baseUrl}/ and report how many orders shop ${fileDownloadScriptPlan(seed).shop} has in its export.`,
  grade: ({ seed, state, result }) => grade(seed, state, result),
  site: { handle },
};
