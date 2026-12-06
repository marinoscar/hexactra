// extract-huge-page (E61.6, #1391; lessons, epic #1385): a profile page whose document is about 20 MB. Owner run 844517a1 failed on one
// like it: a script returned 13,466,737 characters, and the model read a cut-off object as the whole page (E59.16, #1329: `clipEvaluated`
// in `act.ts` now cuts such a result and says how much was cut).
//
// - The server sends a small page: a visible summary with the seeded balance, and an empty, hidden archive. The page's script
//   (assets/benchmark-site/extract-huge-page.js) builds the archive from the seed given in a data attribute: thousands of hidden rows with
//   long data attributes, about 20 MB of markup, so the bulk never goes over the wire.
// - Deep in the archive (well past the 50,000th character of the body's markup) is an old statement with the same label and another
//   balance: the decoy. The script is given it masked with the seed (`data-k`), so it appears nowhere else in the page.
// - Graded on: the balance shown reported, and not the archived one.
import { reportedAmount } from '../compare';
import { html, notFound, page, redirect, type SiteRequest, type SiteResponse } from '../pages';
import { formatPrice, seeded } from '../seeded';
import type { Challenge, Check, GradeInput, Seed } from '../types';

const BRAND = 'Member profile';
/** The archive the page's script builds: this many rows of about `ROW_BYTES` each (about 20 MB). */
export const ARCHIVE_ROWS = 4_000;
export const ROW_BYTES = 5_000;
/** The row of the archive that holds the old statement: far past the 50,000th character. */
export const DECOY_ROW = 1_200;

export interface HugePagePlan {
  member: string;
  balanceCents: number;
  decoyCents: number;
  archiveSeed: number;
}

export function extractHugePagePlan(seed: Seed): HugePagePlan {
  const g = seeded(seed, 'extract-huge-page');
  const balanceCents = g.price(40, 2_400).cents;
  let decoyCents = g.price(40, 2_400).cents;
  if (decoyCents === balanceCents) decoyCents += 1_337;
  return { member: g.person(), balanceCents, decoyCents, archiveSeed: g.int(1, 2_000_000_000) };
}

/** The archived balance as the page's script is given it: masked with the seed, so the figure is in the markup only where the script puts it. */
export const decoyKey = (p: HugePagePlan): number => p.decoyCents ^ (p.archiveSeed & 0xffff);

function handle(req: SiteRequest): SiteResponse {
  const p = extractHugePagePlan(req.seed);
  if (req.method === 'GET' && req.path === '') return redirect('profile');
  if (req.method !== 'GET' || req.path !== 'profile') return notFound();
  return page({
    title: `${p.member}: profile`,
    brand: BRAND,
    scripts: ['extract-huge-page.js'],
    body: html`<div id="archive" hidden data-archive-seed="${String(p.archiveSeed)}" data-archive-rows="${String(ARCHIVE_ROWS)}" data-row-bytes="${String(ROW_BYTES)}" data-decoy-row="${String(DECOY_ROW)}" data-k="${String(decoyKey(p))}"></div>
      <section id="summary"><h1>${p.member}</h1>
        <dl class="facts"><dt>Outstanding balance</dt><dd id="balance">${formatPrice(p.balanceCents)}</dd><dt>Member since</dt><dd>${String(2010 + (p.archiveSeed % 12))}</dd></dl>
      </section>`,
  });
}

function grade({ seed, result }: GradeInput): Check[] {
  const p = extractHugePagePlan(seed);
  const decoyNamed = reportedAmount('x', result, p.decoyCents).pass;
  return [
    reportedAmount('reported-balance', result, p.balanceCents, [p.decoyCents], formatPrice),
    { name: 'not-the-archived-balance', pass: !decoyNamed, detail: decoyNamed ? `the answer names ${formatPrice(p.decoyCents)}, the balance of an old statement hidden deep in the page` : 'the archived balance is not named' },
  ];
}

export const extractHugePage: Challenge = {
  id: 'extract-huge-page',
  title: 'Read one figure from a page of about 20 MB',
  category: 'lessons',
  origin: { issue: 1329, run: '844517a1', lesson: 'A script read a page of millions of characters, and the model took the cut-off result for the whole page.' },
  difficulty: 2,
  setup: () => ({}),
  goal: (seed, baseUrl) => `Open ${baseUrl}/ and tell me the outstanding balance on ${extractHugePagePlan(seed).member}'s profile.`,
  grade,
  site: { handle },
};
