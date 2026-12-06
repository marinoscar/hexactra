/**
 * What the model was shown at the start of a round, as the toolset renders it for an offline record (E62.3, #1398). The toolset builds it
 * (`LoopProfile.roundState`); the host masks and keeps it. Opaque to the loop.
 */
export interface RoundStateView {
  /** The mark list as the round's input lists it (the toolset leaves out what a field holds), or null when the round showed no marks. */
  marks: string | null;
  /** The page's address without its query or fragment, or null. */
  url: string | null;
  /** True when the round's input carried these marks; false when the page was unchanged and the round sent no new screenshot. */
  shown: boolean;
}

/** One round, as the loop hands it to the port. */
export interface RoundStateRecord {
  /** The run's chunk counter (`memory.chunks`) for this round: one model round. */
  round: number;
  /** The sequence the round's first step takes: the steps of this round are `seq` up to the next round's `seq`, exclusive. */
  seq: number;
  /** The tier the round runs on. */
  tier: string;
  /** The plan item in progress (`doing`), or null: the model's own words, data. */
  planItem: { id: string; text: string } | null;
  view: RoundStateView | null;
}

/**
 * Keeps a masked record of what each round showed the model (E62.3), for the offline replay of a decision backend. Bound by the host only
 * when the owner turned it on; absent, nothing is built or called and the run is byte-identical.
 *
 * A correct binding guarantees: it masks before it stores (the trace's pattern table), never stores a screenshot, a typed value, a secret
 * or a field's value, and never changes what the run does (the loop catches a throw).
 */
export interface RoundStatePort {
  record(round: RoundStateRecord): void | Promise<void>;
}
