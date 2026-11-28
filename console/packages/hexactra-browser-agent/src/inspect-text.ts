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
