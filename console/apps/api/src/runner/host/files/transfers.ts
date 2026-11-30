// The client routes of the fabric's transfer store (#1141), for the session of one run: every call carries the owner the session was opened
// for. Shared by the download port (it reads `up` transfers, #1146) and the upload port (it fills `down` transfers, #1150).
//
// A session opened without an owner (a run without saved logins) is reached without `owner_id`. The fabric answers 404 for a transfer
// reached with the wrong one, and 403 for a create with the wrong one, so the other form is tried once and remembered.
import { FabricError, type FabricClient } from '../../../fabric/fabric.client';

export interface TransferCall {
  timeoutMs: number;
  signal?: AbortSignal;
  /** A JSON body (`complete`). */
  body?: Record<string, unknown>;
  /** A part's bytes. */
  bytes?: Uint8Array;
}

export class SessionTransfers {
  /** Whether the session's transfers are reached with the owner's id. Learned at the first call that answers. */
  private withOwner: boolean | null = null;

  constructor(
    private readonly fabric: Pick<FabricClient, 'raw'>,
    private readonly ownerId: string,
  ) {}

  private async attempt<T>(run: (withOwner: boolean) => Promise<T>, wrongOwnerStatus: number): Promise<T> {
    const first = this.withOwner ?? true;
    try {
      const res = await run(first);
      this.withOwner = first;
      return res;
    } catch (e) {
      if (this.withOwner !== null || !(e instanceof FabricError) || e.status !== wrongOwnerStatus) throw e;
      const res = await run(!first);
      this.withOwner = !first;
      return res;
    }
  }

  /** One route of an existing transfer (`/v1/transfers/{id}...`): the owner goes in the query. */
  call(method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, opts: TransferCall): Promise<Response> {
    return this.attempt(
      (withOwner) =>
        this.fabric.raw(method, path, {
          ...(withOwner ? { query: { owner_id: this.ownerId } } : {}),
          ...(opts.bytes !== undefined ? { bytes: opts.bytes } : opts.body !== undefined ? { body: opts.body } : {}),
          timeoutMs: opts.timeoutMs,
          retries: 0,
          ...(opts.signal ? { signal: opts.signal } : {}),
        }),
      404,
    );
  }

  /** Opens a transfer for the session: the owner goes in the body. */
  create(sessionId: string, input: { direction: 'up' | 'down'; size: number; sha256?: string }, opts: Pick<TransferCall, 'timeoutMs' | 'signal'>): Promise<Response> {
    return this.attempt(
      (withOwner) =>
        this.fabric.raw('POST', `/v1/sessions/${sessionId}/transfers`, {
          body: { ...input, ...(withOwner ? { owner_id: this.ownerId } : {}) },
          timeoutMs: opts.timeoutMs,
          retries: 0,
          ...(opts.signal ? { signal: opts.signal } : {}),
        }),
      403,
    );
  }
}
