// The calls under way in this API process (E64.12, #1515; epic E64 #1503): what the run page's controls reach while a call lasts. The
// runner host (`runner/host/voice-join.ts`) adds a call when the engine accepted it and removes it when the call ended; the run's calls
// routes (`calls.controller.ts`) find it here, after reading the run as the caller's (another user's run is 404 before this is read).
//
// Join (E64.12) is here; Listen in (E64.13, #1516) reads `listenLink`, and the live call panel (E64.18, #1521) reads `joinState` to offer
// Join, and may call `hangUp('owner')`. Nothing here is stored: a call is reachable only from the process that placed it (the worker's
// events already need that, `voice-worker-link.ts`), and a call another process placed answers `CALL_NOT_LIVE`.
import { Injectable } from '@nestjs/common';

import type { ListenAccess } from '../engine/call-engine-provider';
import type { HangUpReason } from '../voice.events';

/**
 * Why Join is refused, as the route answers it (`calls.errors.ts`). In `joinState()`, `CALL_TRANSFER_UNAVAILABLE` means the call engine
 * cannot transfer a call at all (its `capabilities.transfer`): the run page then shows no Join (E64.18).
 */
export const JOIN_REFUSALS = ['CALL_NOT_LIVE', 'CALL_NO_TRANSFER_NUMBER', 'CALL_TRANSFER_UNAVAILABLE', 'CALL_ALREADY_JOINED'] as const;
export type JoinRefusal = (typeof JOIN_REFUSALS)[number];

export type JoinResult = { ok: true } | { ok: false; code: JoinRefusal };

/** Whether Join is offered now, and why not. */
export interface JoinState {
  available: boolean;
  /** Null when available; `CALL_NO_TRANSFER_NUMBER` tells the owner to set one in Settings → Phone. */
  reason: JoinRefusal | null;
  /** The owner's phone is ringing (a Join is under way). */
  joining: boolean;
  /** The owner answered: the call is his now. */
  joined: boolean;
  /** The owner's transfer number, only its last 4 digits (`(•••) •••-1234`), for the run page's "We'll call you at …"; null without one. */
  to: string | null;
}

/** One call under way, as the runner host registers it. */
export interface LiveCall {
  callId: string;
  runId: string;
  userId: string;
  /** The owner's Join: the call is transferred to his phone (E64.12). */
  join(): Promise<JoinResult>;
  joinState(): JoinState;
  /** Listen in is offered now (E64.13): the engine can, the call is live and the owner has not taken it. Mints nothing. */
  canListen(): boolean;
  /** A short-lived, listen-only access, or null (E64.13). Never stored, never given to a model. */
  listenLink(): Promise<ListenAccess | null>;
  /** Hangs the call up (the run page's Hang up: `owner`). */
  hangUp(reason: HangUpReason): Promise<void>;
}

@Injectable()
export class LiveCalls {
  private readonly calls = new Map<string, LiveCall>();

  /** Adds a call; the returned function removes it (only that registration). */
  add(call: LiveCall): () => void {
    this.calls.set(call.callId, call);
    return () => {
      if (this.calls.get(call.callId) === call) this.calls.delete(call.callId);
    };
  }

  /** The call, only when it is this user's and this run's; otherwise null. */
  get(userId: string, runId: string, callId: string): LiveCall | null {
    const c = this.calls.get(callId);
    return c && c.userId === userId && c.runId === runId ? c : null;
  }

  get size(): number {
    return this.calls.size;
  }
}
