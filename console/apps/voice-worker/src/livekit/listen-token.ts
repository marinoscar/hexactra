// Listen in (E64.13, #1516): the room token a listener connects with. Its own file so a test checks the grant without loading the
// LiveKit media stack (`livekit-media.ts` imports `@livekit/rtc-node` and `@livekit/agents`).
//
// The grant is the whole rule: it joins ONE room, it can subscribe, it cannot publish audio or video, it cannot send data, it cannot change
// its own metadata, and it is hidden (the other participants, the callee's SIP leg included, are not told it is there). It is valid
// `ttlSeconds` to connect; LiveKit checks the token at connect time, and the worker removes the listener at the transfer point of a Join
// and deletes the room at the end of the call.
import { randomBytes } from 'node:crypto';

import { AccessToken, type VideoGrant } from 'livekit-server-sdk';

/** A listener's identity in the room: never the owner's name or id. */
export const LISTENER_PREFIX = 'listener-';

/** The grant of a listener: subscribe only, hidden. */
export function listenVideoGrant(room: string): VideoGrant {
  return { room, roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false, canUpdateOwnMetadata: false, hidden: true, roomCreate: false, roomAdmin: false, roomList: false, roomRecord: false };
}

/** Mints one listener's token for `room`. */
export async function mintListenToken(apiKey: string, apiSecret: string, room: string, ttlSeconds: number): Promise<{ identity: string; token: string }> {
  const identity = `${LISTENER_PREFIX}${randomBytes(6).toString('hex')}`;
  const at = new AccessToken(apiKey, apiSecret, { identity, ttl: ttlSeconds });
  at.addGrant(listenVideoGrant(room));
  return { identity, token: await at.toJwt() };
}
