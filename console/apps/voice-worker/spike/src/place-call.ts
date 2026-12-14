// SPIKE (E64.3, #1506). `placeCall(brief) -> { events, outcome }` behind a tiny interface, so E64.9 (#1512) can lift the shape into the
// voice worker. The LiveKit implementation: create a room, join it as a hidden observer, dispatch the spike agent (`agent.ts`) with
// the brief as metadata, collect the agent's events from the data channel, and (optionally) send the outside stop signal.
//
// One dial per call, no retry: a call whose outcome is unknown is never redialled (decision record §7, rule 5).
import { randomUUID } from 'node:crypto';
import { Room, RoomEvent, type RemoteParticipant } from '@livekit/rtc-node';
import { AccessToken, AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';

import type { SpikeBrief, SpikeEnv } from './brief.ts';
import { AGENT_NAME, CALLEE_IDENTITY, EVENTS_TOPIC, outcomeOf, type SpikeEvent } from './events.ts';
import type { CallRecord } from './measure.ts';

export interface PlaceCallOptions {
  /** Send the outside stop signal this many ms after the answer (question 8). */
  stopAfterAnswerMs?: number;
}

/** The tiny interface. A fake implements it in tests; LiveKit implements it for real calls. */
export interface CallPlacer {
  placeCall(brief: SpikeBrief, opts?: PlaceCallOptions): Promise<CallRecord>;
}

/** The server SDK wants https; `LIVEKIT_URL` is the wss address the agents and rooms use. */
export function httpUrl(livekitUrl: string): string {
  return livekitUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
}

export function createLiveKitCallPlacer(env: SpikeEnv): CallPlacer {
  const host = httpUrl(env.LIVEKIT_URL);
  const rooms = new RoomServiceClient(host, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);
  const dispatch = new AgentDispatchClient(host, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET);

  return {
    async placeCall(brief, opts = {}) {
      const roomName = `spike-${randomUUID().slice(0, 8)}`;
      const events: SpikeEvent[] = [];
      const push = (e: SpikeEvent) => events.push(e);
      await rooms.createRoom({ name: roomName, emptyTimeout: 60 });

      const at = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, { identity: 'spike-observer', ttl: '1h' });
      at.addGrant({ room: roomName, roomJoin: true, canPublish: false, canPublishData: false, canSubscribe: false, hidden: true });
      const room = new Room();

      let finish!: () => void;
      const done = new Promise<void>((r) => (finish = r));
      let stopTimer: NodeJS.Timeout | undefined;
      const guard = setTimeout(() => {
        push({ t: Date.now(), type: 'hangup', by: 'limit' });
        void rooms.removeParticipant(roomName, CALLEE_IDENTITY).catch(() => undefined);
        setTimeout(finish, 5000);
      }, (brief.maxMinutes * 60 + 90) * 1000);

      room.on(RoomEvent.DataReceived, (payload: Uint8Array, _p?: RemoteParticipant, _k?: unknown, topic?: string) => {
        if (topic !== EVENTS_TOPIC) return;
        let e: SpikeEvent;
        try {
          e = JSON.parse(new TextDecoder().decode(payload)) as SpikeEvent;
        } catch {
          return;
        }
        push(e);
        if (e.type === 'answered' && opts.stopAfterAnswerMs !== undefined) {
          stopTimer = setTimeout(() => {
            push({ t: Date.now(), type: 'stop_signal' });
            void rooms.removeParticipant(roomName, CALLEE_IDENTITY).catch(() => undefined);
          }, opts.stopAfterAnswerMs);
        }
        if (e.type === 'failed' || e.type === 'hangup') setTimeout(finish, 3000);
      });
      room.on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
        if (p.identity !== CALLEE_IDENTITY) return;
        push({ t: Date.now(), type: 'leg_gone' });
        setTimeout(finish, 3000);
      });

      try {
        await room.connect(env.LIVEKIT_URL, await at.toJwt(), { autoSubscribe: false, dynacast: false });
        await dispatch.createDispatch(roomName, AGENT_NAME, { metadata: JSON.stringify(brief) });
        await done;
      } finally {
        clearTimeout(guard);
        if (stopTimer) clearTimeout(stopTimer);
        await room.disconnect().catch(() => undefined);
        await rooms.deleteRoom(roomName).catch(() => undefined);
      }
      events.sort((a, b) => a.t - b.t);
      return { events, outcome: outcomeOf(events) };
    },
  };
}
