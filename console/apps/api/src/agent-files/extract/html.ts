// The text of an HTML file (E57.18, #1152). The file is tokenised (htmlparser2) and its text nodes are read: it is never rendered, no
// script in it runs, and no image, stylesheet, frame or link in it is fetched. Scripts, styles, embedded objects and hidden elements
// (`hidden`, `aria-hidden`, `display:none`, `visibility:hidden`, a hidden input) are dropped: text a person would not see is how an
// instruction is hidden from them.
import { Parser } from 'htmlparser2';

import { decodeInto, detectEncoding } from './text';
import { PARSE_LIMITS } from './types';
import type { TextWindow } from './window';

const DROPPED = new Set(['script', 'style', 'noscript', 'template', 'svg', 'math', 'canvas', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'video', 'audio', 'meta', 'link', 'base']);
const BLOCK = new Set([
  'address', 'article', 'aside', 'blockquote', 'body', 'caption', 'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'header', 'hr', 'html', 'li', 'main', 'nav', 'ol', 'option',
  'section', 'summary', 'table', 'tbody', 'tfoot', 'thead', 'title', 'tr', 'ul',
]);
const PARAGRAPH = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'table', 'blockquote', 'title']);
const LINK_URL_MAX = 300;

function hidden(attribs: Record<string, string>): boolean {
  if ('hidden' in attribs) return true;
  if ((attribs['aria-hidden'] ?? '').toLowerCase() === 'true') return true;
  if ((attribs.type ?? '').toLowerCase() === 'hidden') return true;
  const style = (attribs.style ?? '').toLowerCase().replace(/\s+/g, '');
  return style.includes('display:none') || style.includes('visibility:hidden') || style.includes('font-size:0');
}

/** An absolute http(s) address, short enough to show; else null. Never resolved, never fetched. */
function shownUrl(href: string | undefined): string | null {
  const t = (href ?? '').trim();
  if (!/^https?:\/\//i.test(t) || t.length > LINK_URL_MAX || /\s/.test(t)) return null;
  return t;
}

/** Lines out of a token stream: white space collapsed, a block element on its own line, a paragraph after a blank line. */
class LineWriter {
  private cur = '';
  private pre = 0;
  private lastBlank = true;
  constructor(private readonly window: TextWindow) {}

  text(s: string): void {
    if (this.pre > 0) {
      this.cur += s;
      this.overflow();
      return;
    }
    const collapsed = s.replace(/\s+/g, ' ');
    this.cur += this.cur === '' || this.cur.endsWith(' ') || this.cur.endsWith('\t') ? collapsed.replace(/^ /, '') : collapsed;
    this.overflow();
  }
  /** A line without end is given out in pieces, so it is never held whole. */
  private overflow(): void {
    if (this.cur.length <= PARSE_LIMITS.lineChars) return;
    this.window.push(this.cur);
    this.cur = '';
    this.lastBlank = false;
  }
  cell(): void {
    this.cur = `${this.cur.replace(/ $/, '')}\t`;
  }
  line(): void {
    const line = this.pre > 0 ? this.cur.replace(/\s+$/, '') : this.cur.replace(/[ \t]+$/, '');
    this.cur = '';
    if (line === '') return;
    this.window.push(`${line}\n`);
    this.lastBlank = false;
  }
  blank(): void {
    this.line();
    if (!this.lastBlank) this.window.push('\n');
    this.lastBlank = true;
  }
  enterPre(): void {
    this.pre += 1;
  }
  leavePre(): void {
    this.pre = Math.max(0, this.pre - 1);
  }
}

export function extractHtmlText(bytes: Uint8Array, window: TextWindow): void {
  const detected = detectEncoding(bytes);
  let encoding: string = detected.encoding;
  if (detected.bom === 0) {
    // The page's own declaration, read from its first bytes as Latin-1 (it is ASCII wherever it matters).
    const named = /<meta[^>]+charset\s*=\s*["']?([A-Za-z0-9_.:-]+)/i.exec(Buffer.from(bytes.subarray(0, 2048)).toString('latin1'))?.[1];
    if (named && detected.encoding !== 'utf-16le' && detected.encoding !== 'utf-16be') encoding = named;
  }
  const out = new LineWriter(window);
  /** Open elements inside a dropped or hidden one, counting it: text is read only at zero. */
  let skip = 0;
  const hrefs: (string | null)[] = [];
  const parser = new Parser(
    {
      onopentag(name, attribs) {
        if (skip > 0) {
          skip += 1;
          return;
        }
        if (DROPPED.has(name) || hidden(attribs)) {
          skip = 1;
          return;
        }
        if (name === 'br') return out.line();
        if (name === 'img') {
          const alt = (attribs.alt ?? '').trim();
          if (alt) out.text(` ${alt} `);
          return;
        }
        if (name === 'a') hrefs.push(shownUrl(attribs.href));
        if (PARAGRAPH.has(name)) out.blank();
        else if (BLOCK.has(name)) out.line();
        if (name === 'li') out.text('- ');
        if (name === 'pre') out.enterPre();
      },
      ontext(text) {
        if (skip === 0) out.text(text);
      },
      onclosetag(name) {
        if (skip > 0) {
          skip -= 1;
          return;
        }
        if (name === 'a') {
          const url = hrefs.pop();
          if (url) out.text(` (${url})`);
          return;
        }
        if (name === 'td' || name === 'th') return out.cell();
        if (name === 'pre') {
          out.line();
          out.leavePre();
        }
        if (PARAGRAPH.has(name)) out.blank();
        else if (BLOCK.has(name)) out.line();
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  decodeInto(bytes, encoding, detected.bom, (t) => parser.write(t), () => window.full);
  parser.end();
  out.line();
}
