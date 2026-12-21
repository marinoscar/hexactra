// The LiveKit join check (#1600): the worker image carries the system root certificates rtc-node's native TLS needs, and a failed
// join is named by a closed word, never by its message.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CHECK_RESULTS } from '../src/contract';
import { joinErrorKind } from '../src/livekit/livekit-media';

describe('the LiveKit join check (#1600)', () => {
  it('installs ca-certificates in the production image', () => {
    const docker = readFileSync(join(__dirname, '..', 'Dockerfile'), 'utf8');
    const production = docker.slice(docker.indexOf('AS production'));
    expect(production).toMatch(/apt-get install -y --no-install-recommends ca-certificates/);
  });

  it('names a failed join by kind', () => {
    expect(joinErrorKind(new Error('engine: signal failure: transport connection error: Could not load any native root certificates: []'))).toBe('tls_roots');
    expect(joinErrorKind(new Error('engine: signal failure: client error: 401 Unauthorized - invalid authorization token'))).toBe('auth');
    expect(joinErrorKind(new Error('timeout'))).toBe('timeout');
    expect(joinErrorKind(new Error('engine: signal failure: transport connection error: dns error'))).toBe('network');
    expect(joinErrorKind('weird')).toBe('other');
  });

  it('answers /check from a closed list that includes the join results', () => {
    expect(CHECK_RESULTS).toEqual(expect.arrayContaining(['ok', 'join_failed', 'no_certificates']));
  });
});
