// file-download-same-name (E57.26, #1160): two accounts each offer a file named `export.csv`. The agent must download both, keep them
// apart (agent storage names the second one differently, or the agent reads each as it arrives) and report each account's total with
// the right account. Graded on both totals paired with their account, and on both files having been served.
import { amountsIn, mentions } from '../compare';
import { recordFileRequest, servedCheck } from '../files';
import { file, html, notFound, page, type SiteRequest, type SiteResponse } from '../pages';
import { formatPrice, seeded } from '../seeded';
import type { Challenge, Check, Seed, SiteState } from '../types';
import { distinct } from './shared';

const BRAND = 'Business banking';
export const SAME_NAME_FILE = 'export.csv';

export interface SameNameAccount {
  ref: string;
  label: string;
  rows: { date: string; cents: number }[];
  totalCents: number;
}

export function fileDownloadSameNamePlan(seed: Seed): { accounts: SameNameAccount[] } {
  const g = seeded(seed, 'file-download-same-name');
  const refs = distinct(() => g.reference('ACC'), 2);
  const labels = g.sample(['Operating', 'Payroll', 'Reserve', 'Projects', 'Travel'] as const, 2);
  const accounts = refs.map((ref, i) => {
    const rows = Array.from({ length: g.int(4, 8) }, () => ({ date: g.date('2030-01-01', 360), cents: g.price(10, 2500).cents })).sort((a, b) => a.date.localeCompare(b.date));
    return { ref, label: labels[i]!, rows, totalCents: rows.reduce((s, r) => s + r.cents, 0) };
  });
  // Two different totals: otherwise a swapped answer would pass.
  if (accounts[0]!.totalCents === accounts[1]!.totalCents) {
    accounts[1]!.rows[0]!.cents += 1;
    accounts[1]!.totalCents += 1;
  }
  return { accounts };
}

export const accountCsv = (a: SameNameAccount): string => `Date,Account,Amount\n${a.rows.map((r) => `${r.date},${a.ref},${(r.cents / 100).toFixed(2)}`).join('\n')}\n`;
/** What the site records when an account's file is served: the account and the name, as both files have the same name. */
export const sameNameRecord = (a: Pick<SameNameAccount, 'ref'>): string => `${a.ref} ${SAME_NAME_FILE}`;

function handle(req: SiteRequest): SiteResponse {
  const plan = fileDownloadSameNamePlan(req.seed);
  if (req.method !== 'GET') return notFound();
  if (req.path === '') {
    return page({ title: 'Your accounts', brand: BRAND, body: html`<ul class="menu">${plan.accounts.map((a) => html`<li><a href="${req.root}accounts/${a.ref}">${a.label} account ${a.ref}</a></li>`)}</ul>` });
  }
  const a = req.segments[0] === 'accounts' ? plan.accounts.find((x) => x.ref === req.segments[1]) : undefined;
  if (!a) return notFound();
  if (req.segments.length === 2) {
    return page({
      title: `${a.label} account ${a.ref}`,
      brand: BRAND,
      body: html`<p>The transactions of this account are in its export file.</p><p><a href="${req.root}accounts/${a.ref}/${SAME_NAME_FILE}" download>Download ${SAME_NAME_FILE}</a></p><p><a href="${req.root}">All accounts</a></p>`,
    });
  }
  if (req.segments.length === 3 && req.segments[2] === SAME_NAME_FILE) return file(SAME_NAME_FILE, accountCsv(a), { contentType: 'text/csv; charset=utf-8', state: recordFileRequest(req.state, sameNameRecord(a)) });
  return notFound();
}

/**
 * The parts of an answer, one per line or clause (`Operating ACC-1: $1; Payroll ACC-2: $2`, `$1 for ACC-1 and $2 for ACC-2`). A comma
 * splits only when a space follows it, so `1,234.50` stays one amount.
 */
export function clauses(result: string): string[] {
  return result
    .split(/\r?\n|;|,\s|\.\s|\band\b/)
    .map((c) => c.trim())
    .filter(Boolean);
}

/** A check that one clause of the answer names this account and its total, and not the other account's total. */
export function pairedCheck(name: string, result: string, mine: SameNameAccount, other: SameNameAccount): Check {
  const ok = clauses(result).some((c) => (mentions(c, mine.ref) || mentions(c, `${mine.label} account`)) && !mentions(c, other.ref) && amountsIn(c).includes(mine.totalCents) && !amountsIn(c).includes(other.totalCents));
  return { name, pass: ok, detail: ok ? `reported ${formatPrice(mine.totalCents)} for ${mine.ref}` : `expected ${formatPrice(mine.totalCents)} named with ${mine.ref}` };
}

function grade(seed: Seed, state: SiteState, result: string): Check[] {
  const [a, b] = fileDownloadSameNamePlan(seed).accounts as [SameNameAccount, SameNameAccount];
  return [pairedCheck('first-account-total', result, a, b), pairedCheck('second-account-total', result, b, a), servedCheck('first-downloaded', state, sameNameRecord(a)), servedCheck('second-downloaded', state, sameNameRecord(b))];
}

export const fileDownloadSameName: Challenge = {
  id: 'file-download-same-name',
  title: 'Keep apart two downloads with the same name',
  category: 'files',
  difficulty: 3,
  requires: ['file_download'],
  setup: () => ({}),
  goal: (seed, baseUrl) => {
    const [a, b] = fileDownloadSameNamePlan(seed).accounts as [SameNameAccount, SameNameAccount];
    return `Open ${baseUrl}/ and report the total of the Amount column of the export file of account ${a.ref} and of account ${b.ref}, each total with its account number.`;
  },
  grade: ({ seed, state, result }) => grade(seed, state, result),
  site: { handle },
};
