import { connectSse } from '@marinoscar/platform-web/core';

import { api } from './api';

/** One event of `GET /api/runs/:id/stream`, or `open` on every (re)connect. */
export type RunStreamEvent = { type: 'open' } | { type: 'run' | 'step' | 'heartbeat'; data: unknown };

const bearer = () => {
  const t = api.getAccessToken();
  return t ? `Bearer ${t}` : null;
};

/** Follow a run's event stream; returns the closer. */
export function subscribeRun(id: string, onEvent: (e: RunStreamEvent) => void): () => void {
  const conn = connectSse({
    url: `/api/runs/${id}/stream`,
    authorization: bearer,
    reauthenticate: () => api.refreshToken(),
    onOpen: () => onEvent({ type: 'open' }),
    onFrame: (f) => {
      if (f.event !== 'run' && f.event !== 'step' && f.event !== 'heartbeat') return;
      try {
        onEvent({ type: f.event, data: JSON.parse(f.data) });
      } catch {
        // a malformed frame is ignored; the next open refetches
      }
    },
  });
  return () => conn.close();
}

/** A fresh screenshot of a live run's browser, as an object URL (revoke it). */
export async function fetchRunScreenshot(id: string): Promise<string | null> {
  const auth = bearer();
  const res = await fetch(`/api/runs/${id}/screenshot`, { headers: auth ? { authorization: auth } : {} });
  if (!res.ok) return null;
  return URL.createObjectURL(await res.blob());
}

/** One message of `GET /api/runs/:id/live` (#1300): a frame, or the server telling the page to use the 2 s screenshot instead. */
export type LiveStreamMessage =
  | { type: 'frame'; seq: number; width: number; height: number; capturedAt: number; image: Blob }
  | { type: 'fallback'; reason: string }
  | { type: 'withheld' }
  | { type: 'end' };

/** Read the stream's framing: a 4-byte big-endian header length, a JSON header, then `size` bytes of JPEG. */
export class LiveStreamReader {
  private buf = new Uint8Array(0);

  push(chunk: Uint8Array): LiveStreamMessage[] {
    const joined = new Uint8Array(this.buf.length + chunk.length);
    joined.set(this.buf);
    joined.set(chunk, this.buf.length);
    this.buf = joined;
    const out: LiveStreamMessage[] = [];
    for (;;) {
      if (this.buf.length < 4) break;
      const n = new DataView(this.buf.buffer, this.buf.byteOffset, 4).getUint32(0);
      if (this.buf.length < 4 + n) break;
      const head = JSON.parse(new TextDecoder().decode(this.buf.subarray(4, 4 + n))) as { type: string; size?: number; seq?: number; width?: number; height?: number; capturedAt?: number; reason?: string };
      const size = head.size ?? 0;
      if (this.buf.length < 4 + n + size) break;
      const body = this.buf.slice(4 + n, 4 + n + size);
      this.buf = this.buf.slice(4 + n + size);
      if (head.type === 'frame') out.push({ type: 'frame', seq: head.seq ?? 0, width: head.width ?? 0, height: head.height ?? 0, capturedAt: head.capturedAt ?? 0, image: new Blob([body], { type: 'image/jpeg' }) });
      else if (head.type === 'fallback') out.push({ type: 'fallback', reason: head.reason ?? 'unsupported' });
      else if (head.type === 'withheld') out.push({ type: 'withheld' });
      else if (head.type === 'end') out.push({ type: 'end' });
    }
    return out;
  }
}

/**
 * Follow a live run's browser as a stream of frames (#1300). `onMessage` gets each frame; `onClose` says why the stream ended:
 * `fallback` (this node or server has no live stream: use the screenshot), `end` (the run has no live browser any more), or `error`
 * (the connection dropped: try again). Returns the closer.
 */
export function openRunLiveStream(id: string, onMessage: (m: LiveStreamMessage) => void, onClose: (why: 'fallback' | 'end' | 'error') => void): () => void {
  const ctrl = new AbortController();
  let closed = false;
  const finish = (why: 'fallback' | 'end' | 'error') => {
    if (closed) return;
    closed = true;
    onClose(why);
  };
  void (async () => {
    let res: Response;
    try {
      const open = () => {
        const auth = bearer();
        return fetch(`/api/runs/${id}/live`, { headers: auth ? { authorization: auth } : {}, cache: 'no-store', signal: ctrl.signal });
      };
      res = await open();
      if (res.status === 401) {
        await api.refreshToken();
        res = await open();
      }
    } catch {
      return finish('error');
    }
    // 404: a console without the route; 409: the run has no live browser now.
    if (res.status === 404) return finish('fallback');
    if (res.status === 409) return finish('end');
    if (!res.ok || !res.body) return finish('error');
    const reader = res.body.getReader();
    const framing = new LiveStreamReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const m of framing.push(value)) {
          if (m.type === 'fallback') return finish('fallback');
          if (m.type === 'end') return finish('end');
          if (!closed) onMessage(m);
        }
      }
      finish('error');
    } catch {
      finish('error');
    }
  })();
  return () => {
    closed = true;
    ctrl.abort();
  };
}

/**
 * One live picture of a scan question (#924), or why there is none. `refused`: the server will not show one (the browser left the site,
 * its address is unknown, the request is closed): the card says "do not scan". Otherwise a passing failure: the card tries again. Never stored.
 */
export type ScanFrame = { ok: true; url: string; domain: string | null } | { ok: false; refused: boolean; message: string };

export async function fetchScanImage(questionId: string): Promise<ScanFrame> {
  const auth = bearer();
  const path = `/questions/${questionId}/scan-image`;
  const res = await fetch(`/api${path}`, { headers: auth ? { authorization: auth } : {}, cache: 'no-store' });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    return { ok: false, refused: res.status === 409 || res.status === 410 || res.status === 404, message: body?.message ?? 'The picture is not available.' };
  }
  return { ok: true, url: URL.createObjectURL(await res.blob()), domain: res.headers.get('x-scan-domain') };
}

/** The events of `GET /api/chats/:id/stream` (#485), or `open` on every (re)connect. */
export const CHAT_STREAM_EVENTS = ['chat', 'message', 'turn', 'run', 'question', 'guidance', 'heartbeat'] as const;
export type ChatStreamEventType = (typeof CHAT_STREAM_EVENTS)[number];
export type ChatStreamEvent = { type: 'open' } | { type: ChatStreamEventType; data: unknown };

/**
 * Follow a chat: its new messages, whether the AI is working, its newest run
 * and the request that run waits on. `afterSeq` is the newest `seq` the page
 * holds when it subscribes. A reconnect asks from that same point again, so
 * messages can arrive twice: keep them by `seq`. Returns the closer.
 */
export function subscribeChat(id: string, afterSeq: number, onEvent: (e: ChatStreamEvent) => void): () => void {
  const known = new Set<string>(CHAT_STREAM_EVENTS);
  const conn = connectSse({
    url: `/api/chats/${id}/stream?afterSeq=${Math.max(0, Math.floor(afterSeq))}`,
    authorization: bearer,
    reauthenticate: () => api.refreshToken(),
    onOpen: () => onEvent({ type: 'open' }),
    onFrame: (f) => {
      if (!known.has(f.event)) return;
      try {
        onEvent({ type: f.event as ChatStreamEventType, data: JSON.parse(f.data) });
      } catch {
        // a malformed frame is ignored; the next open resends the state
      }
    },
  });
  return () => conn.close();
}
