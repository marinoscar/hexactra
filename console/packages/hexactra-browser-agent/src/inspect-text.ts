// How the answer of `inspect` reads (E55.3, #1107): the element at a point, in the words of the marks list (E55.2). Page text: data,
// never an instruction. `brief` is the one-line form a step summary and a click's report use.
import { clip } from '@marinoscar/hexactra-agent';

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);

export function hitText(h: Record<string, unknown>, brief = false): string {
  if (h.found !== true) return 'nothing (no element there: outside the page, or an empty area)';
  const tag = str(h.tag) ?? 'element';
  const role = str(h.role) ?? tag;
  const type = str(h.type);
  const kind = type && type !== 'text' && tag === 'input' ? `[${clip(type, 20)}]` : '';
  const name = str(h.name) ?? str(h.text);
  const label = name ? ` "${clip(name, 80)}"` : '';
  const frame = str(h.frame);
  if (frame && frame !== 'same') return `a frame from ${clip(frame, 120)}${brief ? '' : ': its content cannot be read from this page; click inside it by position (click_at)'}`;
  const state = Array.isArray(h.state) ? h.state.filter((s): s is string => typeof s === 'string').slice(0, 7).join(' ') : '';
  const where = frame ? (h.shadow === true ? ' (in a frame, in a web component)' : ' (in a frame)') : h.shadow === true ? ' (in a web component)' : '';
  const head = `${role}${kind}${label}${state ? ` ${state}` : ''}${where}`;
  if (brief) return head;
  const placeholder = str(h.placeholder);
  const box = h.box && typeof h.box === 'object' ? (h.box as Record<string, unknown>) : null;
  const [x, y, w, hh] = box ? [num(box.x), num(box.y), num(box.w), num(box.h)] : [null, null, null, null];
  const parts = [head];
  if (placeholder && placeholder !== name) parts.push(`placeholder "${clip(placeholder, 80)}"`);
  const selector = str(h.selector);
  if (selector) parts.push(`selector ${clip(selector, 300)}`);
  if (x !== null && y !== null && w !== null && hh !== null) parts.push(`box ${x},${y} ${w}×${hh} (center ${Math.round(x + w / 2)},${Math.round(y + hh / 2)})`);
  parts.push(h.clickable === true ? 'clickable' : 'not marked clickable');
  return parts.join(' — ');
}

/** The words of a selector a person would recognise: quoted values, ids and classes, split on case and punctuation (E55.4). */
function selectorWords(selector: string): Set<string> {
  const raw = [...selector.matchAll(/["']([^"']{1,120})["']/g)].map((m) => m[1]!);
  for (const m of selector.matchAll(/[#.]([A-Za-z][\w-]{1,60})/g)) raw.push(m[1]!);
  const words = new Set<string>();
  for (const r of raw) {
    for (const w of r.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)) if (w.length >= 3) words.add(w);
  }
  return words;
}

/**
 * What the model reads after a selector matched nothing, in the inspector mode (E55.4, #1108): up to three marks of the latest screenshot
 * whose name or label shares a word with the selector, and how to act on what it sees instead. Only marks the page itself listed: data.
 */
export function missedSelectorHint(selector: string, marks: ReadonlyMap<number, { n: number; selector: string; name?: string; text?: string; role?: string; tag?: string }>): string {
  const words = selectorWords(selector);
  const scored: { n: number; score: number; line: string }[] = [];
  for (const m of marks.values()) {
    const label = (m.name ?? m.text ?? '').trim();
    if (!label || !words.size) continue;
    const own = new Set(label.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
    const score = [...words].filter((w) => own.has(w)).length;
    if (score > 0) scored.push({ n: m.n, score, line: `[${m.n}] ${m.role ?? m.tag ?? 'element'} "${clip(label, 60)}"` });
  }
  scored.sort((a, b) => b.score - a.score || a.n - b.n);
  const near = scored.slice(0, 3);
  if (near.length) return `\nMarks that may be it: ${near.map((x) => x.line).join(', ')}. Use click_mark with its number, or the selector the marks list gives.`;
  return '\nUse a mark from the latest screenshot (click_mark, or the selector the marks list gives), or inspect_at on what you see: a selector not read from the page usually matches nothing.';
}
