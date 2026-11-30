// The part of an extracted text a call returns (E57.18, #1152). An extractor pushes text as it produces it; the window keeps only the
// characters from `offset` on, at most `maxChars` and a little more (to know that there is more and to end on a line), and says when it
// has seen enough, so an extractor stops early instead of producing the rest of a huge file.
//
// Text is cleaned as it is pushed, so an offset means the same on every call: control characters (but tab and line feed), zero-width and
// bidirectional controls and the byte order mark are dropped (invisible text is how an instruction is hidden from a person), and every
// line ending becomes a line feed.

const cp = (a: number, b: number) => `${String.fromCharCode(a)}-${String.fromCharCode(b)}`;
// Built from code points so the source holds no invisible character.
const INVISIBLE = new RegExp(`[${cp(0x00, 0x08)}${cp(0x0b, 0x0c)}${cp(0x0e, 0x1f)}${cp(0x7f, 0x9f)}${cp(0x200b, 0x200f)}${cp(0x202a, 0x202e)}${cp(0x2060, 0x2069)}${String.fromCharCode(0xfeff)}]`, 'g');
const LINE_SEPARATORS = new RegExp(`[${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`, 'g');

/** How far past `maxChars` the window keeps, to find out whether there is more. */
const LOOKAHEAD = 1;
/** A cut backs off to a line end this close to the limit, else to a space this close. */
const LINE_BACKOFF = 500;
const SPACE_BACKOFF = 200;

export class TextWindow {
  private readonly parts: string[] = [];
  private seen = 0;
  private pendingCr = false;
  /** Whether anything but white space was pushed, at any offset. */
  anyText = false;

  constructor(
    readonly offset: number,
    readonly maxChars: number,
  ) {}

  /** Enough was pushed to answer: the extractor may stop. */
  get full(): boolean {
    return this.seen >= this.offset + this.maxChars + LOOKAHEAD;
  }

  push(raw: string): void {
    if (raw === '') return;
    let s = raw;
    if (this.pendingCr) {
      // A carriage return ended the last piece: it was a line end of its own unless a line feed follows.
      this.pendingCr = false;
      if (!s.startsWith('\n')) s = `\n${s}`;
    }
    if (s.endsWith('\r')) {
      this.pendingCr = true;
      s = s.slice(0, -1);
    }
    s = s.replace(/\r\n?/g, '\n').replace(LINE_SEPARATORS, '\n').replace(INVISIBLE, '');
    if (s === '') return;
    if (!this.anyText && /\S/.test(s)) this.anyText = true;
    const start = this.seen;
    this.seen += s.length;
    const lo = Math.max(this.offset - start, 0);
    const hi = Math.min(this.offset + this.maxChars + LOOKAHEAD - start, s.length);
    if (hi > lo) this.parts.push(lo === 0 && hi === s.length ? s : s.slice(lo, hi));
  }

  /** The text of the call. When it is cut, the cut is at a line end (or a space) near the limit, never inside a surrogate pair. */
  finish(): { text: string; more: boolean; nextOffset: number } {
    if (this.pendingCr) {
      this.pendingCr = false;
      this.push('\n');
    }
    const joined = this.parts.join('');
    if (joined.length <= this.maxChars) return { text: joined, more: false, nextOffset: this.offset + joined.length };
    let cut = this.maxChars;
    const line = joined.lastIndexOf('\n', cut - 1);
    if (line >= 0 && cut - (line + 1) <= LINE_BACKOFF && line + 1 > 0) cut = line + 1;
    else {
      const space = joined.lastIndexOf(' ', cut - 1);
      if (space >= 0 && cut - (space + 1) <= SPACE_BACKOFF) cut = space + 1;
    }
    const last = joined.charCodeAt(cut - 1);
    if (cut > 1 && last >= 0xd800 && last <= 0xdbff) cut -= 1;
    return { text: joined.slice(0, cut), more: true, nextOffset: this.offset + cut };
  }
}
