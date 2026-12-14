// Join a call (E64.12, #1515; epic E64 #1503): the voice equivalent of browser takeover. The live call moves to the owner's phone, started
// by the owner (the run page's Join: `POST /api/runs/{id}/calls/{callId}/join`, through `LiveCalls`) or asked by the agent on the line
// (`transfer_to_owner`, `InCallHooks.transferRequested`). Either way the console calls the engine's `join(transferNumber)`; the worker says
// the transfer line, rings the owner's number for 30 seconds while the agent stays (a warm transfer), and then:
//
//   * the owner answers: the agent leaves (`InCallHooks.ownerJoined`). A `system` turn marks the point and the call row gets
//     `joinedByOwner`; from then on no turn is kept (the owner's own conversation is not captured; the calls service refuses a person's
//     turn too) and the call ends `transferred`. The run's cost budget no longer hangs the call up: the call is the owner's;
//   * the owner does not answer: the agent says the owner will call back, reports `follow_up: owner to call back` and ends `completed`.
//
// The rules this file keeps:
//   - Join goes only to the owner's own transfer number (Settings → Phone, `voice.transferNumber`), read on the server when the call is
//     placed; no route, model or page names another. Without one, Join is refused (`CALL_NO_TRANSFER_NUMBER`) and the agent calls back;
//   - the agent's ask is followed only when the owner's out-of-brief setting is `transfer` (the default); with `call_back` the worker does
//     not even send it. The reason the model gave is data: it is never stored, notified or logged;
//   - the owner is notified when the agent starts a transfer (the platform's notification service, as for a question); his own Join is his
//     act and is not notified;
//   - a hook's error never ends the call and never fails the run.
import type { RunNotifier, RunRef } from '../../tasks/run-notifier';
import type { CallHandle, InCallHooks } from '../../voice/engine/call-engine-provider';
import { isE164, maskCallNumber } from '../../voice/calls/call-number';
import type { JoinResult, JoinState, LiveCall } from '../../voice/calls/live-calls';
import type { HostDeps, RunVoiceDeps } from './deps';

/** The `system` turn that marks the point the owner took the call. */
export const OWNER_JOINED_TURN = 'The owner joined the call. Nothing after this point is kept.';

/** A first name the worker accepts for the transfer line (the worker's `OWNER_NAME`, `apps/voice-worker/src/contract.ts`). */
export const OWNER_NAME = /^[\p{L}][\p{L}' -]{0,39}$/u;

/** The first word of the owner's display name, when it is a plain name; otherwise null (the transfer line then names nobody). */
export function ownerFirstName(displayName: string | null | undefined): string | null {
  const first = (displayName ?? '').trim().split(/\s+/)[0]?.replace(/[.,;:!?]+$/, '') ?? '';
  return first && OWNER_NAME.test(first) ? first : null;
}

/** What a job's port needs for Join, bound once per job (`bindVoice`). */
export interface JoinBinding {
  /** The run, for the owner's notification (its goal and its page; never a number). */
  run: RunRef;
  notifier?: Pick<RunNotifier, 'callTransferring'>;
  /** The owner's first name for the transfer line, read when a call is placed. */
  ownerName(): Promise<string | null>;
}

export function joinBinding(d: Pick<HostDeps, 'prisma' | 'notifier' | 'log'>, userId: string, run: RunRef): JoinBinding {
  return {
    run,
    notifier: d.notifier,
    ownerName: async () => {
      try {
        const u = await d.prisma.user.findUnique({ where: { id: userId }, select: { displayName: true, providerDisplayName: true } });
        return ownerFirstName(u?.displayName ?? u?.providerDisplayName);
      } catch {
        return null;
      }
    },
  };
}

interface JoinContext {
  userId: string;
  runId: string;
  log: HostDeps['log'];
}

/** One call's Join: the in-call hooks, the owner's Join through `LiveCalls`, and what `follow` reads (`joined`, `settled`). */
export class CallJoin {
  /** The owner answered: from here nothing of the call is kept. */
  joined = false;
  private joining = false;
  private ended = false;
  private handle: CallHandle | null = null;
  private writes: Promise<void> = Promise.resolve();
  private unregister: (() => void) | null = null;

  constructor(
    private readonly v: Pick<RunVoiceDeps, 'calls' | 'live'>,
    private readonly c: JoinContext,
    readonly callId: string,
    /** `transfer`: the call engine can transfer a call (its `capabilities.transfer`; true when not said). */
    private readonly settings: { transferNumber: string | null; onOutOfBrief: 'transfer' | 'call_back'; transfer?: boolean },
    private readonly binding?: JoinBinding,
  ) {}

  /** The engine's side (`deps.inCall`). */
  readonly hooks: Pick<InCallHooks, 'transferRequested' | 'ownerJoined'> = {
    transferRequested: () => {
      // The owner chose "call back" for decisions outside the brief: the agent's ask is not followed (the worker already said so).
      if (this.settings.onOutOfBrief === 'call_back') return;
      void this.join('agent');
    },
    ownerJoined: () => {
      if (this.joined) return;
      this.joined = true;
      this.joining = false;
      this.write('owner joined', async () => {
        await this.v.calls.appendTurn(this.callId, { speaker: 'system', text: OWNER_JOINED_TURN });
        await this.v.calls.setStatus(this.callId, 'transferring', { joinedByOwner: true });
      });
    },
  };

  /**
   * The call was placed: the run page can reach it until it ends. `listen` is the engine's `capabilities.listen` (E64.13): Listen in is
   * offered only while the call is live and the owner has not taken it (from the transfer point the call is his, and the engine drops
   * every listener). An access is minted per request, returned to the route and kept nowhere.
   */
  attach(handle: CallHandle, listen = false): void {
    this.handle = handle;
    const listenable = () => listen && !this.ended && !this.joined;
    const live: LiveCall = {
      callId: this.callId,
      runId: this.c.runId,
      userId: this.c.userId,
      join: () => this.join('owner'),
      joinState: () => this.state(),
      canListen: listenable,
      listenLink: async () => {
        if (!listenable()) return null;
        try {
          const access = await handle.listenLink();
          return listenable() ? access : null;
        } catch (e) {
          this.c.log.warn(`run ${this.c.runId}: no listen access (${e instanceof Error ? e.name : 'error'})`);
          return null;
        }
      },
      hangUp: (reason) => handle.hangUp(reason),
    };
    this.unregister = this.v.live?.add(live) ?? null;
  }

  /** The call ended: no Join any more. */
  detach(): void {
    this.ended = true;
    this.unregister?.();
    this.unregister = null;
  }

  /** The writes of the hooks so far are done (the end of the call waits for them). */
  settled(): Promise<void> {
    return this.writes;
  }

  state(): JoinState {
    const reason = this.refusal();
    const n = this.settings.transferNumber;
    return { available: reason === null && !this.joining, reason, joining: this.joining, joined: this.joined, to: n && isE164(n) ? maskCallNumber(n) : null };
  }

  private refusal(): Exclude<JoinResult, { ok: true }>['code'] | null {
    if (this.ended || !this.handle) return 'CALL_NOT_LIVE';
    if (this.joined) return 'CALL_ALREADY_JOINED';
    if (this.settings.transfer === false) return 'CALL_TRANSFER_UNAVAILABLE';
    if (!this.settings.transferNumber) return 'CALL_NO_TRANSFER_NUMBER';
    return null;
  }

  /** Starts the transfer to the owner's transfer number. A second Join while the owner's phone rings is the same Join. */
  async join(by: 'owner' | 'agent'): Promise<JoinResult> {
    const refused = this.refusal();
    if (refused) return { ok: false, code: refused };
    if (this.joining) return { ok: true };
    this.joining = true;
    try {
      await this.handle!.join(this.settings.transferNumber!);
    } catch (e) {
      this.joining = false;
      this.c.log.warn(`run ${this.c.runId}: the call could not be transferred (${e instanceof Error ? e.name : 'error'})`);
      return { ok: false, code: 'CALL_TRANSFER_UNAVAILABLE' };
    }
    if (by === 'agent' && this.binding?.notifier) {
      const { notifier, run } = this.binding;
      // Not awaited and not one of the call's writes: a slow notification never holds the call up.
      void Promise.resolve()
        .then(() => notifier.callTransferring(this.c.userId, run, this.callId))
        .catch(() => this.c.log.warn(`run ${this.c.runId}: the transfer notification failed`));
    }
    return { ok: true };
  }

  private write(what: string, fn: () => Promise<void>): void {
    this.writes = this.writes.then(fn).catch((e: unknown) => {
      this.c.log.warn(`run ${this.c.runId}: the call's ${what} could not be written (${e instanceof Error ? e.name : 'error'})`);
    });
  }
}
