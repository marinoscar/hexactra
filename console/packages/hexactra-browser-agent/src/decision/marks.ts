// The marks a decision question is built from (E62.4, #1399; decision record console/docs/decisions/decision-model.md, "What the state is").
// Two inputs give the same marks: the live view's marks (`ScreenMark[]`, numbered by the extension) and a recorded round's mark list (the
// `dm_round_states.marks` text, E62.3, which is `recordedViewText` of that view). A mark's id is its number; its label is page text, data.
import { sanitizeText } from '@marinoscar/hexactra-agent';
import { recordedMark } from '../round';
import { MARK_STATES, MAX_MARKS_LISTED, markCenter, type ScreenMark } from '../vision';

/** One mark as the decision templates read it. */
export interface DecisionMark {
  /** The number the extension gave it: the only part that becomes an option id. */
  n: number;
  /** The explicit role, else the tag (`link`, `button`, `a`, `input`, ...), as the round's mark list names it. */
  role: string;
  /** An input's type when it is not plain text (`checkbox`, `submit`, `file`, ...); null otherwise. */
  kind: string | null;
  /** The accessible name or text: page text, cleaned to one line. A field never carries its value (E62.3). */
  label: string;
  placeholder: string | null;
  state: string[];
  /** Where it is: the page, a same-origin frame, or a cross-origin frame (clicked by position only). */
  frame: 'page' | 'same' | 'cross';
  /** The selector the mark list shows (cut as it cuts it); page-controlled text, read only to exclude a mark. */
  selector: string;
  /** The mark's centre, where `click_mark` clicks. */
  x: number;
  y: number;
}

/** A label is cut to this many characters (the round's mark list cuts at 60). */
export const DECISION_LABEL_MAX = 80;

const STATES = new Set<string>(MARK_STATES);
const clean = (s: string | null | undefined, max = DECISION_LABEL_MAX): string => sanitizeText(s ?? '', max);

/** A live mark, read as the record reads it: a field's text (which can be its value) is left out. */
function fromScreenMark(raw: ScreenMark): DecisionMark {
  const m = recordedMark(raw);
  const c = markCenter(m);
  const kind = m.type && m.type !== 'text' && m.tag === 'input' ? m.type : null;
  return {
    n: m.n,
    role: (m.role ?? m.tag ?? 'element').toLowerCase(),
    kind,
    label: clean(m.name ?? m.text),
    placeholder: m.placeholder ? clean(m.placeholder) : null,
    state: (m.state ?? []).filter((s) => STATES.has(s)),
    frame: m.frame ? (m.frame === 'same' ? 'same' : 'cross') : 'page',
    selector: m.selector.slice(0, 240),
    x: c.x,
    y: c.y,
  };
}

// One line of the round's mark list (`describeView`): `[n] role[kind] "label" (placeholder "p") states (where) at x,y — selector`.
const LINE = /^\[(\d{1,5})\] ([A-Za-z][\w-]{0,39})(?:\[([a-z-]{1,20})\])?(.*) at (-?\d{1,6}),(-?\d{1,6}) — (.*)$/;
const MIDDLE = new RegExp(`^(?: "(.*?)")?(?: \\(placeholder "(.*?)"\\))?((?: (?:${MARK_STATES.join('|')}))*)( \\((?:a frame from [^)]*|in a frame(?:, in a web component)?|in a web component)\\))?$`);

function fromLine(line: string): DecisionMark | null {
  const m = LINE.exec(line);
  if (!m) return null;
  const middle = MIDDLE.exec(m[4]!);
  const where = middle?.[4] ?? '';
  return {
    n: Number(m[1]),
    role: m[2]!.toLowerCase(),
    kind: m[3] ?? null,
    label: clean(middle ? middle[1] : m[4]!.replace(/^ "|"$/g, '')),
    placeholder: middle?.[2] ? clean(middle[2]) : null,
    state: (middle?.[3] ?? '').split(' ').filter((s) => STATES.has(s)),
    frame: where.startsWith(' (a frame ') ? 'cross' : where.startsWith(' (in a frame') ? 'same' : 'page',
    selector: m[7]!,
    x: Number(m[5]),
    y: Number(m[6]),
  };
}

/**
 * The marks of a round, from the live marks or from a recorded mark list. A recorded list is trusted only whole: after its `Marks:` line,
 * every line must be a mark line and the numbers must rise; anything else (a label that carried a line break, so page text could pose as
 * a mark) gives null, and no question is built on it. Null too for no marks. At most {@link MAX_MARKS_LISTED}.
 */
export function parseDecisionMarks(marks: string | readonly ScreenMark[] | null | undefined): DecisionMark[] | null {
  if (marks === null || marks === undefined) return null;
  if (typeof marks !== 'string') {
    const out = marks.slice(0, MAX_MARKS_LISTED).map(fromScreenMark);
    return out.length ? out : null;
  }
  const lines = marks.split('\n');
  const start = lines.indexOf('Marks:');
  if (start < 0) return null;
  const out: DecisionMark[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line === '') continue;
    const mark = fromLine(line);
    if (!mark || (out.length && mark.n <= out[out.length - 1]!.n)) return null;
    out.push(mark);
  }
  return out.length ? out.slice(0, MAX_MARKS_LISTED) : null;
}

/** A mark as the state lists it: number, kind, label, placeholder, states and place; no position, no selector. */
export function decisionMarkLine(m: DecisionMark): string {
  const kind = m.kind ? `[${m.kind}]` : '';
  const label = m.label ? ` "${m.label}"` : '';
  const hint = m.placeholder && m.placeholder !== m.label ? ` (placeholder "${m.placeholder}")` : '';
  const state = m.state.length ? ` ${m.state.join(' ')}` : '';
  const where = m.frame === 'cross' ? ' (in a frame from another site)' : m.frame === 'same' ? ' (in a frame)' : '';
  return `[${m.n}] ${m.role}${kind}${label}${hint}${state}${where}`;
}
