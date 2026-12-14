// Masking a released keypad value out of a transcript line (E64.11, #1514). A value sent as tones can come back in words: the other
// party reads it back ("that's 4 4 1 2, right?", "cuatro cuatro uno dos"), or the speech recogniser writes it with spaces, dashes or
// dots between the digits. An exact string match misses all of those, so a line is read as runs of digit tokens (a digit, or a digit
// word in English or Spanish, with only separators between them), and every place where a released value appears inside a run, the
// tokens that spell it are replaced by one mask. Nothing else in the line changes.
//
// The console keeps the same reader (`apps/api/src/voice/call-secrets.ts`) for its second pass: the worker and the console are
// separate programs and share no code.

/** What a masked value becomes. */
export const DIGITS_MASK = '•••';

const WORDS: Readonly<Record<string, string>> = {
  zero: '0',
  oh: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  cero: '0',
  uno: '1',
  una: '1',
  dos: '2',
  tres: '3',
  cuatro: '4',
  cinco: '5',
  seis: '6',
  siete: '7',
  ocho: '8',
  nueve: '9',
  star: '*',
  asterisk: '*',
  asterisco: '*',
  estrella: '*',
  pound: '#',
  hash: '#',
  numeral: '#',
};

/** A digit, a keypad sign, or a word for one; the separators that may stand between two of them. */
const TOKEN = /[0-9*#]|[A-Za-zÀ-ÿ]+/g;
const SEPARATOR = /^[\s.,\-–/:;]*$/;

interface Token {
  start: number;
  end: number;
  char: string;
}

/** The runs of keypad tokens in `text`, in order. */
function runsOf(text: string): Token[][] {
  const runs: Token[][] = [];
  let run: Token[] = [];
  let last = -1;
  for (const m of text.matchAll(TOKEN)) {
    const raw = m[0];
    const start = m.index ?? 0;
    const char = raw.length === 1 && /[0-9*#]/.test(raw) ? raw : WORDS[raw.toLowerCase()];
    if (!char) {
      if (run.length) runs.push(run);
      run = [];
      last = -1;
      continue;
    }
    if (run.length && !SEPARATOR.test(text.slice(last, start))) {
      runs.push(run);
      run = [];
    }
    run.push({ start, end: start + raw.length, char });
    last = start + raw.length;
  }
  if (run.length) runs.push(run);
  return runs;
}

/**
 * `text` with every appearance of a released value masked. `matches(candidate)` says whether a string of keypad characters, as long
 * as a released value, is one of them (the worker compares the values it holds; the console compares keyed digests). `lengths` are the
 * lengths of the released values.
 */
export function maskKeypadRuns(text: string, lengths: readonly number[], matches: (candidate: string) => boolean): string {
  if (!lengths.length || !text) return text;
  const cuts: { start: number; end: number }[] = [];
  for (const run of runsOf(text)) {
    const chars = run.map((t) => t.char).join('');
    let i = 0;
    while (i < run.length) {
      let hit = 0;
      for (const n of lengths) if (n > hit && i + n <= run.length && matches(chars.slice(i, i + n))) hit = n;
      if (hit) {
        cuts.push({ start: run[i]!.start, end: run[i + hit - 1]!.end });
        i += hit;
      } else i += 1;
    }
  }
  if (!cuts.length) return text;
  let out = '';
  let at = 0;
  for (const c of cuts) {
    out += text.slice(at, c.start) + DIGITS_MASK;
    at = c.end;
  }
  return out + text.slice(at);
}
