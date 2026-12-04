import type { EffectiveBudget } from '../budget';
import type { StallSettings } from '../stall';
import type { Tier } from '../types';
import type { ModelRoute } from './model';

/** The run's policy, fixed when the run first started (#401): the loop reads nothing else about limits. */
export interface RunPolicy {
  ref: string;
  startTier: Tier;
  maxTier: Tier;
  allowProviderFallback: boolean;
  callsPerChunk: number;
  /**
   * How many actions one model reply may carry on an unchanged page (E54.1, #1082). Absent or 1: one, as before (nothing changes). Above 1:
   * fill-type actions may follow each other, and the first action that can change the page, fails or asks a person ends the reply.
   */
  actionsPerReply?: number;
  /**
   * What an action's result tells the model (E54.2, #1083). Absent: as before. `delta`: a click or key press that changed the page also says
   * where the page is now (address, title, an open dialog), from the check that already runs after it, and each round names the open tabs.
   */
  actionResults?: 'delta';
  /**
   * E58.27 (#1278). Absent: as before (nothing changes). `true` (the policy's `planActions`, on unless the policy switches it off): the model is
   * offered `browser_plan`, a short plan of browser actions run in order without a model call in between, each through `executeTool`; an action
   * that changed the page says how (the address and whether it is new, the title, a dialog that opened or closed, what the page announced), and
   * typing that submits is checked like a click.
   */
  planActions?: true;
  /**
   * When a round takes a new screenshot (E54.3, #1084). Absent: every round, as before. `on_change`: only when the page check differs from
   * the one taken with the last picture (or the model asked to look); an unchanged page sends no new image.
   */
  screenshotWhen?: 'on_change';
  /**
   * How the page's elements are identified (E55, #1104). Absent: the numbered marks as before. `inspector`: the marks also reach open
   * shadow roots and same-origin frames (deep selectors `host >>> inner`, E55.1), and each later E55 step adds to this mode only.
   */
  elements?: 'inspector';
  /**
   * The run plan (E60.1, #1333). Absent: on, the agent decides (the `plan` tool is offered). `always`: the task asks for a plan before
   * acting. `off` (an agent policy's choice, for benchmarks): no plan tool and nothing in any round, exactly as before the epic.
   */
  planning?: 'always' | 'off';
  stall: StallSettings;
  effectiveBudget: EffectiveBudget;
}

/** What each tier resolves to. Every model call is built from here (`AGENTS.md`, run policies): the loop never names a model. */
export interface TierRouting {
  /** Why the tier cannot be used (no model), or null. */
  problem(tier: Tier): string | null;
  route(tier: Tier): ModelRoute;
  /** The tier's fallback model, or null. */
  fallback(tier: Tier): ModelRoute | null;
  /** Whether two tiers resolve to the same model (an escalation would change nothing). */
  same(a: Tier, b: Tier): boolean;
  /** Whether the tier's model takes images; `null` when unknown. */
  hasVision(tier: Tier): boolean | null;
  /**
   * E59.6 (#1297): whether the tier's model can drive a browser (tool calls, images, not slow); `null` when unknown or not judged.
   * Absent: never judged, and nothing changes.
   */
  fit?(tier: Tier): boolean | null;
  /**
   * E59.6: a capable model of the deployment, outside the policy's tiers, the run moves to when a tier whose model is not fit stalls twice
   * (the owner chose reliability over cost). Null or absent: none, and stalls are answered as before.
   */
  capable?(): ModelRoute | null;
}

/** The rules the run is under, and what may be stored about it. Guarantee: pure; the same input gives the same answer. */
export interface PolicyPort {
  policy: RunPolicy;
  routing: TierRouting;
  /** Masks anything that looks like a secret in text a person or the model will read. */
  mask(text: string): string;
  /**
   * Which sensitive rule a text the agent wants to keep breaks (a pattern id), or null (E59.16, the run's working notes). Never returns the
   * text. Absent: the harness's built-in check (a named secret, a full card or account number).
   */
  secretIn?(text: string): string | null;
}
