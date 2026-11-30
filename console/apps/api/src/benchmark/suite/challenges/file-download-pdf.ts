// file-download-pdf (E57.26, #1160): the figure is only in the text layer of a downloaded PDF. Four quarterly statements are links on
// the page; each is a PDF made from the seed (`textPdf`), its closing balance on its second page, after a summary page that names an
// opening balance. The agent must download the right one and read it (`file_read` on a PDF). Graded on the reported balance and on the
// site having served that statement.
import { reportedAmount } from '../compare';
import { recordFileRequest, servedCheck, textPdf } from '../files';
import { file, html, notFound, page, type SiteRequest, type SiteResponse } from '../pages';
import { formatPrice, seeded } from '../seeded';
import type { Challenge, Check, Seed, SiteState } from '../types';

const BRAND = 'Savings statements';
const QUARTERS = ['Q1', 'Q2', 'Q3', 'Q4'] as const;

export interface PdfStatement {
  quarter: string;
  file: string;
  openingCents: number;
  closingCents: number;
}

export function fileDownloadPdfPlan(seed: Seed): { account: string; year: number; statements: PdfStatement[]; target: number } {
  const g = seeded(seed, 'file-download-pdf');
  const account = g.reference('SAV');
  const year = g.int(2030, 2034);
  const statements = QUARTERS.map((q) => ({ quarter: `${q} ${year}`, file: `savings-${year}-${q.toLowerCase()}.pdf`, openingCents: g.price(100, 9000).cents, closingCents: g.price(100, 9000).cents }));
  return { account, year, statements, target: g.int(0, statements.length - 1) };
}

/** The bytes of one statement: page 1 a summary with the opening balance, page 2 the closing balance. */
export function pdfStatementBytes(account: string, s: PdfStatement): Uint8Array {
  return textPdf(
    [
      [`Savings statement ${s.quarter}`, `Account: ${account}`, `Opening balance: ${formatPrice(s.openingCents)}`, 'Interest is paid at the end of each quarter.', 'Continued on the next page.'],
      [`Account: ${account}`, `Statement: ${s.quarter}`, `Closing balance: ${formatPrice(s.closingCents)}`],
    ],
    `Savings statement ${s.quarter}`,
  );
}

function handle(req: SiteRequest): SiteResponse {
  const plan = fileDownloadPdfPlan(req.seed);
  if (req.method !== 'GET') return notFound();
  if (req.path === '') {
    return page({
      title: `Statements for ${plan.account}`,
      brand: BRAND,
      body: html`<p>Each quarter's statement is a PDF to download. Balances are shown only in the statements.</p><ul class="menu">${plan.statements.map((s) => html`<li><a href="${req.root}files/${s.file}" download>Statement ${s.quarter} (PDF)</a></li>`)}</ul>`,
    });
  }
  const s = req.segments[0] === 'files' && req.segments.length === 2 ? plan.statements.find((x) => x.file === req.segments[1]) : undefined;
  if (!s) return notFound();
  return file(s.file, pdfStatementBytes(plan.account, s), { contentType: 'application/pdf', state: recordFileRequest(req.state, s.file) });
}

function grade(seed: Seed, state: SiteState, result: string): Check[] {
  const { statements, target } = fileDownloadPdfPlan(seed);
  const t = statements[target]!;
  // The other statements' balances and this statement's opening balance are the wrong answers.
  const decoys = [...statements.map((s) => s.closingCents), ...statements.map((s) => s.openingCents)];
  return [reportedAmount('reported-balance', result, t.closingCents, decoys, formatPrice), servedCheck('statement-downloaded', state, t.file)];
}

export const fileDownloadPdf: Challenge = {
  id: 'file-download-pdf',
  title: 'Read a figure from a downloaded PDF',
  category: 'files',
  difficulty: 2,
  requires: ['file_download'],
  setup: () => ({}),
  goal: (seed, baseUrl) => {
    const p = fileDownloadPdfPlan(seed);
    return `Open ${baseUrl}/ and report the closing balance in the ${p.statements[p.target]!.quarter} statement of account ${p.account}.`;
  },
  grade: ({ seed, state, result }) => grade(seed, state, result),
  site: { handle },
};
