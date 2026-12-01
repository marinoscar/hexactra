import type { ToolbarAction } from './MarkdownToolbar';

/** A text edit: the new text and where the selection goes. */
export interface TextEdit {
  text: string;
  start: number;
  end: number;
}

const wrap = (text: string, start: number, end: number, mark: string, placeholder: string): TextEdit => {
  const inner = text.slice(start, end) || placeholder;
  const before = text.slice(0, start);
  const after = text.slice(end);
  // Already wrapped: unwrap.
  if (before.endsWith(mark) && after.startsWith(mark) && start !== end) {
    return { text: before.slice(0, -mark.length) + inner + after.slice(mark.length), start: start - mark.length, end: end - mark.length };
  }
  return { text: `${before}${mark}${inner}${mark}${after}`, start: start + mark.length, end: start + mark.length + inner.length };
};

/** Puts `prefix` at the start of each selected line, or takes it off when every line has it. Numbered lists count from 1. */
const prefixLines = (text: string, start: number, end: number, prefix: (i: number) => string, test: RegExp): TextEdit => {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const nl = text.indexOf('\n', end);
  const lineEnd = nl < 0 ? text.length : nl;
  const lines = text.slice(lineStart, lineEnd).split('\n');
  const all = lines.every((l) => test.test(l));
  const next = lines.map((l, i) => (all ? l.replace(test, '') : `${prefix(i)}${l.replace(test, '')}`)).join('\n');
  const out = text.slice(0, lineStart) + next + text.slice(lineEnd);
  return { text: out, start: lineStart, end: lineStart + next.length };
};

/**
 * A toolbar action on the Text view (#1256): Markdown syntax around the selection, or at the start of its lines. Pure: the caller puts
 * the text in the field and the selection back.
 */
export function formatText(text: string, start: number, end: number, action: ToolbarAction, link?: string): TextEdit {
  switch (action) {
    case 'bold':
      return wrap(text, start, end, '**', 'bold text');
    case 'italic':
      return wrap(text, start, end, '*', 'italic text');
    case 'code':
      return wrap(text, start, end, '`', 'code');
    case 'heading':
      return prefixLines(text, start, end, () => '## ', /^#{1,6} /);
    case 'bullet':
      return prefixLines(text, start, end, () => '- ', /^(?:[-*+]|\d+\.) /);
    case 'number':
      return prefixLines(text, start, end, (i) => `${i + 1}. `, /^(?:[-*+]|\d+\.) /);
    case 'link': {
      const label = text.slice(start, end) || 'link text';
      const md = `[${label}](${link ?? 'https://'})`;
      return { text: text.slice(0, start) + md + text.slice(end), start: start + 1, end: start + 1 + label.length };
    }
  }
}
