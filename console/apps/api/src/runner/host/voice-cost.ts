// The cost of one call of a run as it runs (E64.25, #1581; epic E64 #1503): the console prices the call (`voice/calls/call-pricing.ts`) and
// adds it to the call, the run and the job's budget as it arrives (`voice-port.ts`, `follow`).
import type { BudgetTracker } from '@marinoscar/hexactra-agent';

import { priceCallSeconds, type CallPrices } from '../../voice/calls/call-pricing';

/**
 * The cost of one call as it runs (E64.25). An engine that prices its usage (a cost event with `usd`) is taken at its word, as before. An
 * engine that reports seconds with no price (`usd: null`, the LiveKit worker), or reports no cost at all, is priced here from the
 * providers' per-minute prices (`priceCallSeconds`). Every amount is cumulative; only the rise is added, so nothing counts twice.
 */
export class CallCost {
  private last = 0;
  private seconds = 0;
  private enginePriced = false;
  private unknownWritten = false;

  constructor(
    private readonly prices: CallPrices,
    private readonly tracker: Pick<BudgetTracker, 'add'> | null,
    /** Adds to the call and its run (`CallsService.addCost`); a failed write is logged by the caller and never ends the call. */
    private readonly addCost: (usd: number, known: boolean) => Promise<unknown>,
  ) {}

  /** A cost event (cumulative). True when money was added (the caller checks the budget). */
  async report(usd: number | null, seconds: number): Promise<boolean> {
    this.seconds = Math.max(this.seconds, Number.isFinite(seconds) && seconds > 0 ? seconds : 0);
    if (usd !== null) {
      this.enginePriced = true;
      return this.raiseTo(usd, true);
    }
    if (this.enginePriced) return false;
    const p = priceCallSeconds(this.seconds, this.prices);
    return this.raiseTo(p.usd, p.known);
  }

  /** What `CallsService.end` is given: the engine's own total, when it priced the call. */
  endInput(): { totalCostUsd?: number } {
    return this.enginePriced && this.last > 0 ? { totalCostUsd: this.last } : {};
  }

  /** After the end: the call's seconds, priced by the console unless the engine priced them (a short call may end before any usage). */
  async settle(callSeconds: number): Promise<void> {
    if (this.enginePriced) return;
    const p = priceCallSeconds(Math.max(this.seconds, callSeconds), this.prices);
    await this.raiseTo(p.usd, p.known);
  }

  private async raiseTo(total: number, known: boolean): Promise<boolean> {
    const delta = Math.max(0, Math.round((total - this.last) * 1e6) / 1e6);
    this.last = Math.max(this.last, total);
    // A part with no price: the call's and the run's cost become a lower bound, once (never $0 shown as known).
    const flag = !known && !this.unknownWritten;
    if (delta <= 0 && !flag) return false;
    if (flag) this.unknownWritten = true;
    await this.addCost(delta, !flag);
    this.tracker?.add({ costUsd: delta, ...(flag ? { costKnown: false } : {}) });
    return delta > 0;
  }
}
