// A file a provider sends inside JSON, as one base64 string field (Gmail's `attachments.get`: `{ "size": 123, "data": "<base64url>" }`),
// streamed (E57.21, #1155): the field's value is decoded as it arrives and nothing else of the document is kept. Memory stays flat
// whatever the size: a 25 MB attachment is about 34 MB of JSON, and it is never held.
//
// What it accepts: the field may come anywhere in the top-level object; whitespace around the colon; base64 or base64url, padded or
// not (no JSON escape can occur in either alphabet). A document without the field, or one that ends inside the value, is a
// `PROVIDER_ERROR` (`BAD_RESPONSE`). Destroying this stream destroys the source; a source that fails or closes early fails it.
import { Transform, type Readable, type TransformCallback } from 'node:stream';

import { CapabilityError } from '../capabilities';

type State = 'seek' | 'colon' | 'quote' | 'value' | 'done';

const WS = new Set([' ', '\t', '\r', '\n']);

class Base64FieldDecoder extends Transform {
  private state: State = 'seek';
  /** The tail of what was scanned for the key, so a key split over two chunks is found. */
  private tail = '';
  /** Base64 characters not yet decoded (fewer than four). */
  private carry = '';
  private readonly key: string;

  constructor(
    private readonly source: Readable,
    field: string,
  ) {
    super();
    this.key = `"${field}"`;
    source.once('error', (e) => this.destroy(e));
    source.once('close', () => {
      if (!source.readableEnded && !this.destroyed) this.destroy(new Error('closed'));
    });
    source.pipe(this);
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    const text = chunk.toString('latin1');
    let i = 0;
    while (i < text.length) {
      if (this.state === 'done') break;
      if (this.state === 'seek') {
        const scan = this.tail + text.slice(i);
        const at = scan.indexOf(this.key);
        if (at < 0) {
          this.tail = scan.slice(-(this.key.length - 1));
          break;
        }
        // Continue right after the key, in this chunk.
        i += at + this.key.length - this.tail.length;
        this.tail = '';
        this.state = 'colon';
        continue;
      }
      const c = text[i]!;
      if (this.state === 'colon') {
        if (c === ':') this.state = 'quote';
        // `"data"` was a value, not a key: look further.
        else if (!WS.has(c)) this.state = 'seek';
        i++;
        continue;
      }
      if (this.state === 'quote') {
        if (c === '"') this.state = 'value';
        else if (!WS.has(c)) return cb(badResponse());
        i++;
        continue;
      }
      // value
      const end = text.indexOf('"', i);
      const piece = this.carry + text.slice(i, end < 0 ? text.length : end);
      const whole = end < 0 ? piece.length - (piece.length % 4) : piece.length;
      if (whole > 0) this.push(Buffer.from(piece.slice(0, whole), 'base64url'));
      this.carry = piece.slice(whole);
      if (end < 0) break;
      this.state = 'done';
      i = end + 1;
    }
    cb();
  }

  override _flush(cb: TransformCallback): void {
    cb(this.state === 'done' ? null : badResponse());
  }

  override _destroy(error: Error | null, cb: (error: Error | null) => void): void {
    this.source.unpipe(this);
    if (!this.source.destroyed) this.source.destroy();
    cb(error);
  }
}

const badResponse = (): CapabilityError => new CapabilityError('PROVIDER_ERROR', { status: 502, reason: 'BAD_RESPONSE' });

/** The decoded bytes of the base64 string field `field` of the JSON document `source` streams. */
export function jsonBase64Field(source: Readable, field: string): Readable {
  return new Base64FieldDecoder(source, field);
}
