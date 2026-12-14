// SPIKE (E64.3, #1506). The events one spike call emits, in order, with wall-clock milliseconds (`t`). The agent process sends them
// to the CLI over the room's data channel (topic `spike.events`); the CLI adds its own (stop signal, leg gone). Pure types.

export type Speaker = 'agent' | 'other';

export type SpikeEvent =
  | { t: number; type: 'dialing' }
  | { t: number; type: 'answered' }
  | { t: number; type: 'failed'; code: string }
  /** The other party stopped talking (end of their turn as the engine saw it). */
  | { t: number; type: 'other_stopped' }
  /** The agent's voice started playing on the line. */
  | { t: number; type: 'agent_started' }
  | { t: number; type: 'agent_stopped' }
  | { t: number; type: 'turn'; speaker: Speaker; text: string }
  | { t: number; type: 'tool'; name: 'send_dtmf' | 'end_call' | 'report'; args: Record<string, string> }
  /** CLI side: the outside stop signal was sent (removeParticipant of the phone leg). */
  | { t: number; type: 'stop_signal' }
  /** CLI side: the phone leg left the room. */
  | { t: number; type: 'leg_gone' }
  | { t: number; type: 'hangup'; by: 'agent' | 'other' | 'stop' | 'limit' | 'unknown' };

export type SpikeOutcome = 'completed' | 'no_answer' | 'busy' | 'voicemail' | 'failed' | 'stopped' | 'unknown';

export const EVENTS_TOPIC = 'spike.events';

/** The outcome of a call, from its events. A call with no hang-up and no failure is `unknown`, never `completed`. */
export function outcomeOf(events: readonly SpikeEvent[]): SpikeOutcome {
  const failed = events.find((e) => e.type === 'failed');
  if (failed && failed.type === 'failed') {
    if (failed.code === '486' || failed.code === '600') return 'busy';
    if (failed.code === '408' || failed.code === '480' || failed.code === '487' || failed.code === 'timeout') return 'no_answer';
    return 'failed';
  }
  const voicemail = events.some((e) => e.type === 'tool' && e.name === 'end_call' && e.args.outcome === 'voicemail');
  if (voicemail) return 'voicemail';
  if (events.some((e) => e.type === 'stop_signal')) return 'stopped';
  const answered = events.some((e) => e.type === 'answered');
  const ended = events.some((e) => e.type === 'hangup' || e.type === 'leg_gone');
  if (answered && ended) return 'completed';
  return 'unknown';
}

/** The shared names between the CLI and the agent process. */
export const AGENT_NAME = 'hexactra-call-spike';
export const CALLEE_IDENTITY = 'phone-leg';
