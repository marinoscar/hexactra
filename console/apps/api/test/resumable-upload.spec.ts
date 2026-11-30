// The resumable upload loop both drive adapters share (E57.20, #1154, connections/files/resumable-upload.ts), against a scripted
// session: what is certain and what is open, and that a part is resumed from what the provider holds, never sent twice.
import { Readable } from 'node:stream';

import { CapabilityError } from '../src/connections/capabilities';
import { connectionFileCode } from '../src/connections/files/connection-file-port';
import { readParts, resumableUpload, type PartAnswer, type UploadSession } from '../src/connections/files/resumable-upload';

const bytes = (n: number) => Buffer.alloc(n, 7);

/** A session that holds what it was sent, with scripted failures per send call (1-based). */
function scripted(total: number, fail: Record<number, 'before' | 'after' | '400' | 'abort'> = {}, opts: { statusFails?: number; gone?: boolean } = {}) {
  let held = 0;
  let sends = 0;
  let statusFails = opts.statusFails ?? 0;
  const log: string[] = [];
  let cancelled = 0;
  const session: UploadSession<{ id: string }> = {
    send: async (part, from) => {
      sends += 1;
      log.push(`send ${from}+${part.length}`);
      const f = fail[sends];
      if (f === 'before') throw new CapabilityError('PROVIDER_ERROR', { status: 503, outcomeUnknown: true });
      if (f === '400') throw new CapabilityError('INVALID_INPUT', { issues: ['range'] });
      if (from !== held) return { next: held };
      held = from + part.length;
      if (f === 'after') throw new CapabilityError('PROVIDER_ERROR', { status: 0, outcomeUnknown: true });
      if (f === 'abort') throw new CapabilityError('ABORTED');
      return held >= total ? { done: { id: 'F1' } } : { next: held };
    },
    status: async (): Promise<PartAnswer<{ id: string }>> => {
      log.push('status');
      if (opts.gone) throw new CapabilityError('NOT_FOUND');
      if (statusFails > 0) {
        statusFails -= 1;
        throw new CapabilityError('PROVIDER_ERROR', { status: 0 });
      }
      return held >= total ? { done: { id: 'F1' } } : { next: held };
    },
    cancel: async () => void (cancelled += 1),
  };
  return { session, log, cancelled: () => cancelled, held: () => held };
}

const run = (total: number, s: ReturnType<typeof scripted>, signal?: AbortSignal) => resumableUpload({ stream: Readable.from([bytes(total)]), size: total, partBytes: 10, session: s.session, signal, sleep: async () => undefined });
const failure = async (p: Promise<unknown>): Promise<CapabilityError> => {
  try {
    await p;
  } catch (e) {
    return e as CapabilityError;
  }
  throw new Error('expected a failure');
};

describe('resumableUpload', () => {
  it('sends the parts in order and answers the file', async () => {
    const s = scripted(25);
    expect(await run(25, s)).toEqual({ id: 'F1' });
    expect(s.log).toEqual(['send 0+10', 'send 10+10', 'send 20+5']);
    expect(s.cancelled()).toBe(0);
  });

  it('a part that failed before it was taken is resumed after the status; one whose answer was lost is not sent again', async () => {
    const s = scripted(30, { 2: 'before', 4: 'after' });
    expect(await run(30, s)).toEqual({ id: 'F1' });
    expect(s.log).toEqual(['send 0+10', 'send 10+10', 'status', 'send 10+10', 'send 20+10', 'status']);
  });

  it('a failure before the last part is certain: the session is cancelled and the error says nothing is open', async () => {
    const s = scripted(30, { 2: 'before', 3: 'before', 4: 'before', 5: 'before', 6: 'before' });
    const e = await failure(run(30, s));
    expect(e.code).toBe('PROVIDER_ERROR');
    expect(e.details.outcomeUnknown).toBeUndefined();
    expect(s.cancelled()).toBe(1);
  });

  it('a last part with no definite answer is open: outcomeUnknown, and the session is left alone', async () => {
    const s = scripted(20, { 2: 'after' }, { statusFails: 99 });
    const e = await failure(run(20, s));
    expect(e.details.outcomeUnknown).toBe(true);
    expect(s.cancelled()).toBe(0);
  });

  it('a lost answer to the last part that the status settles is a success', async () => {
    const s = scripted(20, { 2: 'after' });
    expect(await run(20, s)).toEqual({ id: 'F1' });
  });

  it('a definite refusal of the last part is certain', async () => {
    const s = scripted(20, { 2: '400' });
    const e = await failure(run(20, s));
    expect({ code: e.code, unknown: e.details.outcomeUnknown }).toEqual({ code: 'INVALID_INPUT', unknown: undefined });
    expect(s.cancelled()).toBe(1);
  });

  it('a session that is gone cannot be resumed: INTERRUPTED, certain', async () => {
    const s = scripted(30, { 2: 'before' }, { gone: true });
    const e = await failure(run(30, s));
    expect(connectionFileCode(e)).toBe('INTERRUPTED');
    expect(e.details.outcomeUnknown).toBeUndefined();
  });

  it('Stop between parts is ABORTED and certain; Stop during the last part is open', async () => {
    const stop = new AbortController();
    const s = scripted(30);
    const orig = s.session.send;
    s.session.send = async (part, from, total, last) => {
      const r = await orig(part, from, total, last);
      if (from === 0) stop.abort();
      return r;
    };
    const e = await failure(run(30, s, stop.signal));
    expect({ code: e.code, unknown: e.details.outcomeUnknown }).toEqual({ code: 'ABORTED', unknown: undefined });
    expect(s.cancelled()).toBe(1);

    const last = scripted(20, { 2: 'abort' });
    const open = await failure(run(20, last));
    expect({ code: open.code, unknown: open.details.outcomeUnknown }).toEqual({ code: 'ABORTED', unknown: true });
    expect(last.cancelled()).toBe(0);
  });

  it('a source shorter or longer than its size is refused, and nothing is created', async () => {
    const short = scripted(30);
    const e1 = await failure(resumableUpload({ stream: Readable.from([bytes(25)]), size: 30, partBytes: 10, session: short.session, sleep: async () => undefined }));
    expect(connectionFileCode(e1)).toBe('INTERRUPTED');
    expect(short.cancelled()).toBe(1);
    const long = scripted(20);
    const e2 = await failure(resumableUpload({ stream: Readable.from([bytes(25)]), size: 20, partBytes: 10, session: long.session, sleep: async () => undefined }));
    expect(e2.code).toBe('INVALID_INPUT');
  });
});

describe('readParts', () => {
  it('cuts a stream of odd chunks into parts of exactly the size, the last one shorter, and one empty part for an empty file', async () => {
    const parts: number[] = [];
    for await (const p of readParts(Readable.from([bytes(3), bytes(14), bytes(9)]), 26, 10)) parts.push(p.length);
    expect(parts).toEqual([10, 10, 6]);
    const empty: number[] = [];
    for await (const p of readParts(Readable.from([]), 0, 10)) empty.push(p.length);
    expect(empty).toEqual([0]);
  });
});
