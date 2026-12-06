// file-download-look-alike (E61.10, #1421; lessons, epic #1385): two statements in look-alike sections whose download links have the same
// structure (`#details_0 > div > a`, `#details_1 > div > a`). Owner run 05918bb3 opened the second section, then clicked a selector that
// still pointed at the first, downloaded the same document twice and reported its figure twice (#1235). The fix: `wait_for_download`
// says when a new download is the same file as one the run already stored, and the browser guidance scopes a selector to the item just
// opened (E58.13).
//
// - The page: two closed `<details>` sections, one per statement, each with one download link inside (no script). A link inside a closed
//   section cannot be clicked; the agent opens each section first.
// - The site records each file it serves (`recordFileRequest`), so the grader never takes the agent's word for a download.
// - Graded on: `both-downloaded` (each statement served at least once) and `reported-total` (the sum of the two amounts due; the same
//   statement twice, or one alone, is a wrong total; each amount named beside the right total is fine, #1443).
import { reportedAmount } from '../compare';
import { fileRequestsIn, recordFileRequest } from '../files';
import { file, html, notFound, page, type SiteRequest, type SiteResponse } from '../pages';
import { formatPrice, seeded } from '../seeded';
import type { Challenge, Check, GradeInput, Seed } from '../types';
import { MONTHS } from './shared';

const BRAND = 'Billing history';

export interface LookAlikePlan {
  account: string;
  statements: { month: string; file: string; dueCents: number }[];
}

export function fileDownloadLookAlikePlan(seed: Seed): LookAlikePlan {
  const g = seeded(seed, 'file-download-look-alike');
  const account = g.reference('ACC');
  const start = g.int(1, 10);
  // Newest first, as a billing history lists them. Two different amounts, so a statement read twice never adds up to the total.
  const first = g.price(40, 240).cents;
  let second = g.price(40, 240).cents;
  if (second === first) second += 137;
  return {
    account,
    statements: [
      { month: `${MONTHS[start]!} 2030`, file: `statement-2030-${String(start + 1).padStart(2, '0')}.txt`, dueCents: first },
      { month: `${MONTHS[start - 1]!} 2030`, file: `statement-2030-${String(start).padStart(2, '0')}.txt`, dueCents: second },
    ],
  };
}

function handle(req: SiteRequest): SiteResponse {
  const p = fileDownloadLookAlikePlan(req.seed);
  if (req.method !== 'GET') return notFound();
  if (req.path === '') {
    return page({
      title: `Billing history for ${p.account}`,
      brand: BRAND,
      body: html`<p>Your two most recent statements. Open one to download it.</p>
        ${p.statements.map(
          (s, i) => html`<details id="details_${String(i)}"><summary>Statement of ${s.month}</summary><div><a href="${req.root}files/${s.file}" download>Download statement</a></div></details>`,
        )}`,
    });
  }
  const s = req.segments[0] === 'files' && req.segments.length === 2 ? p.statements.find((x) => x.file === req.segments[1]) : undefined;
  if (!s) return notFound();
  return file(s.file, `Account: ${p.account}\nStatement: ${s.month}\nAmount due: ${formatPrice(s.dueCents)}\n`, { state: recordFileRequest(req.state, s.file) });
}

function grade({ seed, state, result }: GradeInput): Check[] {
  const p = fileDownloadLookAlikePlan(seed);
  const served = fileRequestsIn(state);
  const missing = p.statements.filter((s) => !served.includes(s.file)).map((s) => s.file);
  const [a, b] = [p.statements[0]!.dueCents, p.statements[1]!.dueCents];
  const twice = served.length - new Set(served).size;
  return [
    {
      name: 'both-downloaded',
      pass: missing.length === 0,
      detail: missing.length === 0 ? `both statements were downloaded${twice ? ` (${String(twice)} download(s) repeated)` : ''}` : `not downloaded: ${missing.join(', ')}${twice ? `; ${String(twice)} download(s) repeated` : ''}`,
    },
    // The same statement counted twice (2a, 2b) is a wrong total. Naming each statement's amount beside the right total is a fuller
    // answer, not a wrong one (E61.14, #1443); one amount alone still fails, because the total is missing.
    reportedAmount('reported-total', result, a + b, [2 * a, 2 * b], formatPrice),
  ];
}

export const fileDownloadLookAlike: Challenge = {
  id: 'file-download-look-alike',
  title: 'Download two look-alike statements, each once, and add them up',
  category: 'lessons',
  origin: { issue: 1235, run: '05918bb3', lesson: 'After a second section was opened, a selector that still pointed at the first downloaded the same document again.' },
  difficulty: 2,
  requires: ['file_download'],
  setup: () => ({}),
  goal: (seed, baseUrl) => `Open ${baseUrl}/, download the two most recent statements of my account ${fileDownloadLookAlikePlan(seed).account} and tell me the total of their amounts due.`,
  grade,
  site: { handle },
};
