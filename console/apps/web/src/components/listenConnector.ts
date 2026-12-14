// Listen in (E64.13, #1516; epic E64 #1503): the one place the web app touches the call engine's media server. It connects with the
// listen-only access the API minted (`POST /api/runs/{id}/calls/{callId}/listen`) and plays every audio track of the call through
// <audio> elements it adds to `sink`.
//
// THE RULES THIS FILE KEEPS (pinned by `__tests__/ListenIn.test.tsx`, which reads this file):
//   - it never asks for the microphone or the camera: no local track is ever created or published (the access cannot publish anyway);
//   - the access is used once, for this connect, and kept nowhere (no storage, no log, no URL);
//   - `livekit-client` is loaded only when the owner presses Listen in, so a page without a live call never downloads it.

/** The answer of `POST /api/runs/{id}/calls/{callId}/listen`. */
export interface ListenAccess {
  url: string;
  token: string;
  expiresAt: string;
}

export interface ListenHandlers {
  /** The connection ended by itself: the call ended, the owner joined it, or the network dropped. */
  onEnded(): void;
  /** The browser blocked playback until a click (autoplay rules); `resume` retries it. */
  onBlocked?(blocked: boolean): void;
}

export interface ListenSession {
  /** Resumes playback after the browser blocked it (call it from a click). */
  resume(): Promise<void>;
  /** Leaves the call's room. Idempotent. */
  stop(): Promise<void>;
}

export type ListenConnector = (access: ListenAccess, sink: HTMLElement, handlers: ListenHandlers) => Promise<ListenSession>;

/** Connects with `livekit-client` and plays the call. Rejects when it could not connect (an expired or refused access). */
export const connectListener: ListenConnector = async (access, sink, handlers) => {
  const { Room, RoomEvent, Track } = await import('livekit-client');
  const room = new Room({ adaptiveStream: false, dynacast: false });
  let stopped = false;
  const clear = () => {
    for (const el of Array.from(sink.querySelectorAll('audio'))) el.remove();
  };
  room.on(RoomEvent.TrackSubscribed, (track) => {
    if (track.kind !== Track.Kind.Audio) return;
    const el = track.attach();
    el.setAttribute('data-listen', 'call');
    sink.appendChild(el);
  });
  room.on(RoomEvent.TrackUnsubscribed, (track) => {
    for (const el of track.detach()) el.remove();
  });
  room.on(RoomEvent.AudioPlaybackStatusChanged, () => handlers.onBlocked?.(!room.canPlaybackAudio));
  room.on(RoomEvent.Disconnected, () => {
    clear();
    if (!stopped) handlers.onEnded();
  });
  await room.connect(access.url, access.token, { autoSubscribe: true });
  // The click that started listening is the gesture the browser needs to play audio.
  await room.startAudio().catch(() => undefined);
  handlers.onBlocked?.(!room.canPlaybackAudio);
  return {
    resume: () => room.startAudio(),
    stop: async () => {
      if (stopped) return;
      stopped = true;
      clear();
      await room.disconnect();
    },
  };
};
