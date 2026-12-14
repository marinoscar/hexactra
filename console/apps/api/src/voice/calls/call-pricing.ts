// The console prices a call (E64.25, #1581; epic E64 #1503). The engine reports the seconds a call used; when it reports no price with
// them (the LiveKit worker never does), the console prices those seconds from the administrator's per-minute prices of the three providers
// the call used (`VoiceSettingsService.costPerMinuteOf`: the Voice page's price, else the provider's built-in estimate).
//
// The rule (console `docs/phone-calls.md`, "Costs"):
//   - every provider of the call has a price: the call costs seconds / 60 × the sum of the three prices, and the cost is known;
//   - any of them has none: the parts that have a price are still added (a lower bound) and the call's and the run's cost are marked
//     unknown (`costKnown: false`). A missing price is never read as $0, and nothing is estimated in its place;
//   - a call that used no seconds (never answered) costs nothing and stays known.
// The run's cost budget counts the priced part, as for a model call with no price (`BudgetTracker`): an unknown part adds nothing.
import type { VoiceProviderKind } from '../voice.auth';

/** The per-minute prices of a call's providers, read once when the call is placed; null: that provider has no price. */
export type CallPrices = Record<VoiceProviderKind, number | null>;

/** What a call's seconds cost: the sum of the priced parts, and whether every part used had a price. */
export interface CallPrice {
  usd: number;
  known: boolean;
}

const price = (n: unknown): number | null => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null);

/** The cost of `seconds` of a call (cumulative): rounded to the micro-dollar, as every cost of a run. */
export function priceCallSeconds(seconds: number, prices: CallPrices): CallPrice {
  const s = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  if (s === 0) return { usd: 0, known: true };
  let usd = 0;
  let known = true;
  for (const p of [prices.telephony, prices.voice_model, prices.engine].map(price)) {
    if (p === null) known = false;
    else usd += (s / 60) * p;
  }
  return { usd: Math.round(usd * 1_000_000) / 1_000_000, known };
}

/** The prices of the call's three providers; a price that cannot be read is none (unknown, never $0). */
export async function callPricesOf(costPerMinuteOf: (kind: VoiceProviderKind, id: string) => Promise<number | null>, ids: Record<VoiceProviderKind, string>): Promise<CallPrices> {
  const read = async (kind: VoiceProviderKind): Promise<number | null> => {
    try {
      return price(await costPerMinuteOf(kind, ids[kind]));
    } catch {
      return null;
    }
  };
  const [telephony, voice_model, engine] = await Promise.all([read('telephony'), read('voice_model'), read('engine')]);
  return { telephony, voice_model, engine };
}
