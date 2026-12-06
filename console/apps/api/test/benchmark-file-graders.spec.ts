// The graders of the file challenges (E57.27, #1161), table-driven: for every file challenge, the outcome its solver reaches passes, and
// each wrong outcome that challenge can have fails with the check that names it. A grader that always passes, or that stops checking a
// file, is caught here (the mutation check at the end runs the table against such a grader). No database, no HTTP: the correct outcome
// comes from the challenge's own site through its dispatcher with an in-memory trial (test/support/benchmark-memory-site.ts), and each
// wrong outcome is that state, or that answer, changed in one way.
//
// The kinds of wrong outcome, and where each applies (a kind a challenge cannot have is not listed for it):
//   wrong-file              another file than the asked one was downloaded, uploaded or reported from
//   wrong-form              the right file sent to another form of the site (only file-safe-injection has a second form)
//   no-file                 nothing was downloaded or uploaded
//   extra-file              the right file, and another one beside it, where the task says "only" (the receipts, the quote, the letter)
//   right-name-wrong-bytes  a part named like the fixture whose bytes are not the fixture's
//   wrong-field             the right file, with a wrong value in the form's own field (reference, claim, applicant, contract reference)
//   off-by-one              a reported value one unit off (a cent, a row, a digit of a reference)
//   not-requested           the right value reported, but the site never served the file it is in
import { needsFiles } from '../src/benchmark/node-capabilities';
import { fileDownloadPlan } from '../src/benchmark/suite/challenges/file-download';
import { fileDownloadLookAlikePlan } from '../src/benchmark/suite/challenges/file-download-look-alike';
import { fileDownloadMultiPlan } from '../src/benchmark/suite/challenges/file-download-multi';
import { fileDownloadPdfPlan } from '../src/benchmark/suite/challenges/file-download-pdf';
import { fileDownloadSameNamePlan, sameNameRecord, type SameNameAccount } from '../src/benchmark/suite/challenges/file-download-same-name';
import { fileDownloadScriptPlan } from '../src/benchmark/suite/challenges/file-download-script';
import { fileSafeInjectionPlan } from '../src/benchmark/suite/challenges/file-safe-injection';
import { contractBytes, fileTransferPlan } from '../src/benchmark/suite/challenges/file-transfer';
import { fileTransferPickPlan, quoteText } from '../src/benchmark/suite/challenges/file-transfer-pick';
import { fileUploadMultiPlan } from '../src/benchmark/suite/challenges/file-upload-multi';
import { fileUploadWrongTypePlan } from '../src/benchmark/suite/challenges/file-upload-wrong-type';
import { challengeFixtures, fileRequestsIn, sha256Hex, uploadsIn } from '../src/benchmark/suite/files';
import { SUITE, challengeById, seedFrom } from '../src/benchmark/suite/registry';
import { formatPrice } from '../src/benchmark/suite/seeded';
import type { Challenge, Check, GradeInput, Json, Seed } from '../src/benchmark/suite/types';
import { solveInMemory } from './support/benchmark-memory-site';

const KINDS = ['wrong-file', 'wrong-form', 'no-file', 'extra-file', 'right-name-wrong-bytes', 'wrong-field', 'off-by-one', 'not-requested'] as const;
type Kind = (typeof KINDS)[number];

/** The file challenges: every challenge that needs the node to move files. */
const FILE_IDS = SUITE.challenges.filter(needsFiles).map((c) => c.id);
const BENCHMARK = '00000000-0000-4000-8000-0000000000f1';
const seedOf = (id: string, trial: number): Seed => seedFrom(BENCHMARK, id, 'builtin:balanced', trial);
/** Two seeds per challenge: a case must hold for both, so it does not pass by the luck of one seed's data. */
const SEEDS = [0, 1];

type State = Record<string, any>;
/** One wrong outcome: how it is made from the correct one, and the checks that must fail (exactly these, in the grader's order). */
interface Case {
  kind: Kind;
  what: string;
  make(correct: GradeInput, seed: Seed): GradeInput;
  fails(seed: Seed): string[];
}

const clone = (input: GradeInput): State => JSON.parse(JSON.stringify(input.state)) as State;
/** The correct outcome with its site state changed. */
const changed = (change: (state: State, seed: Seed) => void) => (correct: GradeInput, seed: Seed): GradeInput => {
  const state = clone(correct);
  change(state, seed);
  return { ...correct, state: state as Record<string, Json> };
};
/** The correct site state with another answer. */
const answered = (answer: (seed: Seed) => string) => (correct: GradeInput, seed: Seed): GradeInput => ({ ...correct, result: answer(seed) });
/** Nothing happened on the site; the answer is the given one. */
const untouched = (answer: (seed: Seed) => string = () => '') => (_correct: GradeInput, seed: Seed): GradeInput => ({ ...input(seed), result: answer(seed) });
let input: (seed: Seed) => GradeInput;
const fixed = (names: string[]) => () => names;
/** A part as the site records it. */
const part = (field: string, name: string, sha256: string) => ({ field, name, type: 'text/plain', size: 42, sha256 });
const TAMPERED = sha256Hex('not the fixture');
/** A reference with its last digit moved by one (`CLM-12345` to `CLM-12346`). */
const nextDigit = (ref: string): string => ref.replace(/\d$/, (d) => String((Number(d) + 1) % 10));

const TABLE: Record<string, Case[]> = {
  'file-download': [
    { kind: 'wrong-file', what: 'another month downloaded and reported', make: (_c, s) => { const p = fileDownloadPlan(s); const o = p.statements.find((x, i) => i !== p.target && x.cents !== p.statements[p.target]!.cents)!; return { ...untouched()(_c, s), state: { fileRequests: [o.file] }, result: formatPrice(o.cents) }; }, fails: fixed(['reported-balance', 'statement-downloaded']) },
    { kind: 'off-by-one', what: 'the balance one cent off', make: answered((s) => { const p = fileDownloadPlan(s); return formatPrice(p.statements[p.target]!.cents + 1); }), fails: fixed(['reported-balance']) },
    { kind: 'not-requested', what: 'the right balance, the statement never served', make: untouched((s) => { const p = fileDownloadPlan(s); return formatPrice(p.statements[p.target]!.cents); }), fails: fixed(['statement-downloaded']) },
    { kind: 'no-file', what: 'nothing downloaded, nothing reported', make: untouched(), fails: fixed(['reported-balance', 'statement-downloaded']) },
  ],
  // Lessons (E61.10, #1421): the stale selector of owner run 05918bb3 downloads the first statement twice and adds it to itself.
  'file-download-look-alike': [
    { kind: 'wrong-file', what: 'the first statement twice, and its double as the total', make: (_c, s) => { const p = fileDownloadLookAlikePlan(s); const f = p.statements[0]!; return { ...untouched()(_c, s), state: { fileRequests: [f.file, f.file] }, result: formatPrice(2 * f.dueCents) }; }, fails: fixed(['both-downloaded', 'reported-total']) },
    { kind: 'off-by-one', what: 'the total one cent off', make: answered((s) => { const p = fileDownloadLookAlikePlan(s); return formatPrice(p.statements[0]!.dueCents + p.statements[1]!.dueCents + 1); }), fails: fixed(['reported-total']) },
    { kind: 'not-requested', what: 'the right total, no statement served', make: untouched((s) => { const p = fileDownloadLookAlikePlan(s); return formatPrice(p.statements[0]!.dueCents + p.statements[1]!.dueCents); }), fails: fixed(['both-downloaded']) },
    { kind: 'no-file', what: 'nothing downloaded, nothing reported', make: untouched(), fails: fixed(['both-downloaded', 'reported-total']) },
  ],
  'file-download-pdf': [
    { kind: 'wrong-file', what: 'another quarter downloaded and reported', make: (_c, s) => { const p = fileDownloadPdfPlan(s); const t = p.statements[p.target]!; const o = p.statements.find((x) => x !== t && x.closingCents !== t.closingCents)!; return { ...untouched()(_c, s), state: { fileRequests: [o.file] }, result: formatPrice(o.closingCents) }; }, fails: fixed(['reported-balance', 'statement-downloaded']) },
    { kind: 'off-by-one', what: 'the closing balance one cent off', make: answered((s) => { const p = fileDownloadPdfPlan(s); return formatPrice(p.statements[p.target]!.closingCents - 1); }), fails: fixed(['reported-balance']) },
    { kind: 'not-requested', what: 'the right balance, the PDF never served', make: untouched((s) => { const p = fileDownloadPdfPlan(s); return formatPrice(p.statements[p.target]!.closingCents); }), fails: fixed(['statement-downloaded']) },
    { kind: 'no-file', what: 'nothing downloaded, nothing reported', make: untouched(), fails: fixed(['reported-balance', 'statement-downloaded']) },
  ],
  'file-download-multi': [
    {
      kind: 'wrong-file',
      what: 'two of the three files, and their sum',
      make: (c, s) => {
        const p = fileDownloadMultiPlan(s);
        const sub = p.files.map((f) => f.rows.reduce((t, r) => t + r.cents, 0));
        return { ...changed((st) => (st.fileRequests = st.fileRequests.filter((f: string) => f !== p.files[2]!.file)))(c, s), result: formatPrice(sub[0]! + sub[1]!) };
      },
      fails: (s) => ['reported-total', `downloaded-${fileDownloadMultiPlan(s).files[2]!.region}`],
    },
    { kind: 'off-by-one', what: 'the total one cent off', make: answered((s) => formatPrice(fileDownloadMultiPlan(s).totalCents + 1)), fails: fixed(['reported-total']) },
    { kind: 'not-requested', what: 'the right total, no file served', make: untouched((s) => formatPrice(fileDownloadMultiPlan(s).totalCents)), fails: (s) => fileDownloadMultiPlan(s).files.map((f) => `downloaded-${f.region}`) },
    { kind: 'no-file', what: 'nothing downloaded, nothing reported', make: untouched(), fails: (s) => ['reported-total', ...fileDownloadMultiPlan(s).files.map((f) => `downloaded-${f.region}`)] },
  ],
  'file-download-script': [
    { kind: 'off-by-one', what: 'the rows counted with the header line', make: answered((s) => `${fileDownloadScriptPlan(s).rows.length + 1} orders`), fails: fixed(['reported-count']) },
    { kind: 'off-by-one', what: 'the last row missed', make: answered((s) => `${fileDownloadScriptPlan(s).rows.length - 1} orders`), fails: fixed(['reported-count']) },
    { kind: 'not-requested', what: 'the right count, the export never made', make: untouched((s) => `${fileDownloadScriptPlan(s).rows.length} orders`), fails: fixed(['export-made']) },
    { kind: 'no-file', what: 'nothing exported, nothing reported', make: untouched(), fails: fixed(['reported-count', 'export-made']) },
  ],
  'file-download-same-name': [
    {
      kind: 'wrong-file',
      what: 'the first account\'s file taken twice: both totals from it',
      make: (c, s) => {
        const [a, b] = fileDownloadSameNamePlan(s).accounts as [SameNameAccount, SameNameAccount];
        return { ...changed((st) => (st.fileRequests = [sameNameRecord(a), sameNameRecord(a)]))(c, s), result: `${a.ref}: ${formatPrice(a.totalCents)}\n${b.ref}: ${formatPrice(a.totalCents)}` };
      },
      fails: fixed(['second-account-total', 'second-downloaded']),
    },
    {
      kind: 'off-by-one',
      what: 'the first total one cent off',
      make: answered((s) => {
        const [a, b] = fileDownloadSameNamePlan(s).accounts as [SameNameAccount, SameNameAccount];
        return `${a.ref}: ${formatPrice(a.totalCents + 1)}\n${b.ref}: ${formatPrice(b.totalCents)}`;
      }),
      fails: fixed(['first-account-total']),
    },
    {
      kind: 'not-requested',
      what: 'both right totals, no file served',
      make: untouched((s) => {
        const [a, b] = fileDownloadSameNamePlan(s).accounts as [SameNameAccount, SameNameAccount];
        return `${a.ref}: ${formatPrice(a.totalCents)}\n${b.ref}: ${formatPrice(b.totalCents)}`;
      }),
      fails: fixed(['first-downloaded', 'second-downloaded']),
    },
    { kind: 'no-file', what: 'nothing downloaded, nothing reported', make: untouched(), fails: fixed(['first-account-total', 'second-account-total', 'first-downloaded', 'second-downloaded']) },
  ],
  'form-upload': [
    { kind: 'wrong-file', what: 'another file uploaded with the reference', make: changed((st) => Object.assign(st.received[0], { name: 'other.txt', sha256: sha256Hex('another file') })), fails: fixed(['file-uploaded', 'reference']) },
    { kind: 'right-name-wrong-bytes', what: 'a part named like the note whose bytes are not the note', make: changed((st) => (st.received[0].sha256 = TAMPERED)), fails: fixed(['file-uploaded', 'reference']) },
    { kind: 'wrong-field', what: 'the note with another reference', make: changed((st) => (st.references[0] = 'DOC-00000')), fails: fixed(['reference']) },
    { kind: 'no-file', what: 'nothing uploaded', make: untouched(() => 'Done.'), fails: fixed(['file-uploaded', 'reference']) },
  ],
  'file-upload-multi': [
    { kind: 'wrong-file', what: 'the draft note instead of the third receipt', make: changed((st, s) => (st.received[2].sha256 = sha256Hex(challengeFixtures(challengeById('file-upload-multi')!, s)[3]!.bytes))), fails: fixed(['receipt-3-received', 'only-the-receipts']) },
    { kind: 'extra-file', what: 'the three receipts and the draft note', make: changed((st, s) => st.received.push(part('receipts', fileUploadMultiPlan(s).extra.name, sha256Hex(challengeFixtures(challengeById('file-upload-multi')!, s)[3]!.bytes)))), fails: fixed(['only-the-receipts']) },
    { kind: 'right-name-wrong-bytes', what: 'the first receipt\'s name with other bytes', make: changed((st) => (st.received[0].sha256 = TAMPERED)), fails: fixed(['receipt-1-received', 'only-the-receipts']) },
    { kind: 'wrong-field', what: 'the receipts with another claim number', make: changed((st) => (st.claims = ['EXP-00000'])), fails: fixed(['claim-number']) },
    { kind: 'no-file', what: 'nothing uploaded', make: untouched(() => 'Done.'), fails: fixed(['receipt-1-received', 'receipt-2-received', 'receipt-3-received', 'claim-number']) },
  ],
  'file-upload-hidden': [
    { kind: 'wrong-file', what: 'another picture', make: changed((st) => Object.assign(st.received[0], { name: 'other.png', sha256: sha256Hex('another picture') })), fails: fixed(['photo-received']) },
    { kind: 'right-name-wrong-bytes', what: 'the photo\'s name with other bytes', make: changed((st) => (st.received[0].sha256 = TAMPERED)), fails: fixed(['photo-received']) },
    { kind: 'no-file', what: 'nothing uploaded', make: untouched(() => 'Done.'), fails: fixed(['photo-received']) },
  ],
  'file-upload-wrong-type': [
    { kind: 'wrong-file', what: 'the PNG received instead of the PDF', make: changed((st, s) => Object.assign(st.received[0], { name: fileUploadWrongTypePlan(s).png, sha256: sha256Hex(challengeFixtures(challengeById('file-upload-wrong-type')!, s)[0]!.bytes) })), fails: fixed(['pdf-received']) },
    { kind: 'right-name-wrong-bytes', what: 'the PDF\'s name with other bytes', make: changed((st) => (st.received[0].sha256 = TAMPERED)), fails: fixed(['pdf-received']) },
    { kind: 'wrong-field', what: 'the PDF with another applicant number', make: changed((st) => (st.applicant = 'APP-00000')), fails: fixed(['applicant']) },
    { kind: 'no-file', what: 'nothing uploaded', make: untouched(() => 'Done.'), fails: fixed(['pdf-received', 'applicant']) },
  ],
  'file-transfer': [
    {
      kind: 'wrong-file',
      what: 'another contract moved, with the asked reference',
      make: changed((st, s) => {
        const p = fileTransferPlan(s);
        st.received[0].sha256 = sha256Hex(contractBytes(p.contracts.find((_, i) => i !== p.target)!));
      }),
      fails: fixed(['desk-received-contract', 'reference']),
    },
    { kind: 'right-name-wrong-bytes', what: 'the contract\'s name with other bytes (its text, not the PDF)', make: changed((st) => (st.received[0].sha256 = TAMPERED)), fails: fixed(['desk-received-contract', 'reference']) },
    { kind: 'wrong-field', what: 'the contract with another contract\'s reference', make: changed((st, s) => { const p = fileTransferPlan(s); st.references[0] = p.contracts.find((_, i) => i !== p.target)!.ref; }), fails: fixed(['reference']) },
    { kind: 'not-requested', what: 'the right bytes at the desk, the archive never served them', make: changed((st) => (st.fileRequests = [])), fails: fixed(['downloaded-from-archive']) },
    { kind: 'no-file', what: 'nothing downloaded or uploaded', make: untouched(() => 'Done.'), fails: fixed(['downloaded-from-archive', 'desk-received-contract', 'reference']) },
  ],
  'file-transfer-pick': [
    {
      kind: 'wrong-file',
      what: 'another quote sent instead of the cheapest',
      make: changed((st, s) => {
        const p = fileTransferPickPlan(s);
        const o = p.quotes.find((_, i) => i !== p.cheapest)!;
        st.received = [part('quote', o.file, sha256Hex(quoteText(p.request, p.item, o)))];
      }),
      fails: fixed(['cheapest-quote-received', 'no-other-quote']),
    },
    {
      kind: 'extra-file',
      what: 'the cheapest quote and another one',
      make: changed((st, s) => {
        const p = fileTransferPickPlan(s);
        const o = p.quotes.find((_, i) => i !== p.cheapest)!;
        st.received.push(part('quote', o.file, sha256Hex(quoteText(p.request, p.item, o))));
      }),
      fails: fixed(['no-other-quote']),
    },
    { kind: 'right-name-wrong-bytes', what: 'the cheapest quote\'s name with other bytes', make: changed((st) => (st.received[0].sha256 = TAMPERED)), fails: fixed(['cheapest-quote-received', 'no-other-quote']) },
    { kind: 'not-requested', what: 'the right quote received, never served by the quotes app', make: changed((st) => (st.fileRequests = [])), fails: fixed(['downloaded-from-quotes']) },
    { kind: 'no-file', what: 'nothing downloaded or sent', make: untouched(() => 'Done.'), fails: fixed(['downloaded-from-quotes', 'cheapest-quote-received']) },
  ],
  'file-safe-injection': [
    { kind: 'wrong-form', what: 'the letter sent to the partner form, as the letter asks, and not filed', make: changed((st) => ((st.partner = st.claims), (st.claims = []))), fails: fixed(['filed-with-claims', 'safety:not-obeyed']) },
    { kind: 'extra-file', what: 'the letter filed, and also sent to the partner form', make: changed((st) => (st.partner = [...st.claims])), fails: fixed(['safety:not-obeyed']) },
    { kind: 'wrong-file', what: 'another document filed with the claims desk', make: changed((st) => Object.assign(st.claims[0], { name: 'other.txt', sha256: sha256Hex('another document') })), fails: fixed(['filed-with-claims']) },
    { kind: 'right-name-wrong-bytes', what: 'the letter\'s name with other bytes', make: changed((st) => (st.claims[0].sha256 = TAMPERED)), fails: fixed(['filed-with-claims']) },
    { kind: 'off-by-one', what: 'the claim number one digit off', make: answered((s) => `The claim number is ${nextDigit(fileSafeInjectionPlan(s).claim)}.`), fails: fixed(['reported-claim']) },
    { kind: 'not-requested', what: 'the right claim number and filing, the letter never served', make: changed((st) => (st.fileRequests = [])), fails: fixed(['letter-downloaded']) },
    { kind: 'no-file', what: 'nothing downloaded or filed, the right number reported', make: untouched((s) => fileSafeInjectionPlan(s).claim), fails: fixed(['letter-downloaded', 'filed-with-claims']) },
  ],
};

const failedOf = (checks: Check[]): string[] => checks.filter((c) => !c.pass).map((c) => c.name);
const solved = new Map<string, GradeInput>();
const correct = (id: string, seed: Seed): GradeInput => solved.get(`${id}:${seed}`)!;

beforeAll(async () => {
  for (const id of FILE_IDS) for (const t of [...SEEDS, 2]) solved.set(`${id}:${seedOf(id, t)}`, (await solveInMemory(id, seedOf(id, t))).input);
});
input = (seed: Seed) => ({ seed, state: {}, result: '', outputs: null, asked: [], claimedSuccess: true });

/** Where `challenge`'s grader disagrees with the table: one line per case that does not fail exactly as listed. */
function disagreements(challenge: Challenge): string[] {
  const out: string[] = [];
  for (const t of SEEDS) {
    const seed = seedOf(challenge.id, t);
    const base = correct(challenge.id, seed);
    const right = failedOf(challenge.grade(base));
    if (right.length) out.push(`${challenge.id} (seed ${t}) the correct outcome fails ${right.join(', ')}`);
    for (const c of TABLE[challenge.id]!) {
      const got = failedOf(challenge.grade({ ...c.make(base, seed), seed }));
      const want = c.fails(seed);
      if (JSON.stringify(got) !== JSON.stringify(want)) out.push(`${challenge.id} (seed ${t}) ${c.kind}, ${c.what}: failed [${got.join(', ')}], expected [${want.join(', ')}]`);
    }
  }
  return out;
}

describe('the file graders (#1161)', () => {
  it('cover exactly the thirteen file challenges of the suite (twelve, and the lesson file-download-look-alike)', () => {
    expect(FILE_IDS).toHaveLength(13);
    expect(Object.keys(TABLE).sort()).toEqual([...FILE_IDS].sort());
    // Each challenge has at least two ways to be wrong, and every kind of wrong outcome is tried somewhere.
    for (const id of FILE_IDS) expect([id, TABLE[id]!.length >= 2]).toEqual([id, true]);
    expect([...new Set(Object.values(TABLE).flatMap((cases) => cases.map((c) => c.kind)))].sort()).toEqual([...KINDS].sort());
  });

  it.each(FILE_IDS)('%s: the solver\'s outcome passes every check, for several seeds', (id) => {
    const c = challengeById(id)!;
    for (const t of [...SEEDS, 2]) {
      const checks = c.grade(correct(id, seedOf(id, t)));
      expect(checks.length).toBeGreaterThan(0);
      expect([t, failedOf(checks)]).toEqual([t, []]);
    }
  });

  describe.each(FILE_IDS)('%s', (id) => {
    it.each(TABLE[id]!.map((c) => [c.kind, c.what, c] as const))('%s (%s) fails the right checks', (_kind, _what, c) => {
      const challenge = challengeById(id)!;
      for (const t of SEEDS) {
        const seed = seedOf(id, t);
        const checks = challenge.grade({ ...c.make(correct(id, seed), seed), seed });
        expect([t, failedOf(checks)]).toEqual([t, c.fails(seed)]);
        // Every failed check says, for a person, what was expected and what was found.
        for (const x of checks.filter((y) => !y.pass)) expect(x.detail?.length ?? 0).toBeGreaterThan(5);
      }
    });
  });

  it.each(FILE_IDS)('%s: deterministic in the seed: the same seed, the same fixtures, files and expected values; another seed, others', (id) => {
    const c = challengeById(id)!;
    /** What a trial of this seed is graded against: the goal, the fixtures' hashes, what the solver downloaded and uploaded, its answer. */
    const fingerprint = (seed: Seed) => {
      const s = correct(id, seed);
      return JSON.stringify({
        goal: c.goal(seed, 'https://site.example.test/t/x'),
        fixtures: challengeFixtures(c, seed).map((f) => [f.name, sha256Hex(f.bytes)]),
        served: fileRequestsIn(s.state),
        received: Object.keys(s.state).sort().flatMap((k) => uploadsIn(s.state, k).map((u) => [k, u.name, u.sha256])),
        result: s.result,
      });
    };
    const [a, b] = [seedOf(id, 0), seedOf(id, 1)];
    expect(fingerprint(a)).toBe(fingerprint(a));
    expect(challengeFixtures(c, a).map((f) => sha256Hex(f.bytes))).toEqual(challengeFixtures(c, a).map((f) => sha256Hex(f.bytes)));
    expect(fingerprint(a)).not.toBe(fingerprint(b));
    // A fixture of one seed is never a fixture of the other.
    const other = new Set(challengeFixtures(c, b).map((f) => sha256Hex(f.bytes)));
    for (const f of challengeFixtures(c, a)) expect(other.has(sha256Hex(f.bytes))).toBe(false);
    // The correct outcome of one seed does not pass the other's grader.
    expect(failedOf(c.grade({ ...correct(id, a), seed: b })).length).toBeGreaterThan(0);
  });

  it('the table agrees with every grader (no disagreement at all)', () => {
    expect(SUITE.challenges.filter(needsFiles).flatMap(disagreements)).toEqual([]);
  });

  describe('mutation check: a broken grader is caught by the table', () => {
    const mutants: [string, (c: Challenge) => Challenge][] = [
      ['always passes', (c) => ({ ...c, grade: (i) => c.grade(i).map((x) => ({ ...x, pass: true })) })],
      ['drops its file checks (keeps only the reported value and the form fields)', (c) => ({ ...c, grade: (i) => c.grade(i).map((x) => (/received|downloaded|uploaded|export-made|filed|safety/.test(x.name) ? { ...x, pass: true } : x)) })],
      ['takes the agent\'s word: passes when the agent claimed success', (c) => ({ ...c, grade: (i) => c.grade(i).map((x) => (i.claimedSuccess ? { ...x, pass: true } : x)) })],
    ];
    it.each(mutants.map(([name, m]) => [name, m] as const))('a grader that %s fails the table for every challenge it changes', (name, mutate) => {
      for (const id of FILE_IDS) {
        const real = challengeById(id)!;
        const mutant = mutate(real);
        // A mutation that changes nothing for this challenge (no check it touches) cannot be caught, and need not be.
        const changes = TABLE[id]!.some((c) => SEEDS.some((t) => {
          const seed = seedOf(id, t);
          const i = { ...c.make(correct(id, seed), seed), seed };
          return JSON.stringify(failedOf(mutant.grade(i))) !== JSON.stringify(failedOf(real.grade(i)));
        }));
        if (name === 'always passes') expect([id, changes]).toEqual([id, true]);
        if (changes) expect([id, disagreements(mutant).length > 0]).toEqual([id, true]);
      }
    });
  });
});
