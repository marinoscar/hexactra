// The host-agent route check (#1128): node --test scripts/ci/check-fabric-agent-routes.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { agentPaths, check, locationPatterns } from './check-fabric-agent-routes.mjs';

test('the tree forwards every host-agent path, profile-status included', () => {
  const { paths, missing } = check();
  assert.ok(paths.some((p) => p.endsWith('/profile-status')));
  assert.ok(paths.length >= 6);
  assert.deepEqual(missing, []);
});

test('the allowlist before #1128 would have failed on profile-status', () => {
  const old = 'location ~ "^/fabric/v1/hosts/(enroll|register|[0-9a-fA-F-]{36}/(next|offline|operations/[0-9a-fA-F-]{36}/result|commands/[0-9a-fA-F-]{36}/result))$" {';
  const [re] = locationPatterns(old);
  const paths = agentPaths('"v1/hosts/{host_id}/next?wait_ms=1" "v1/hosts/{host_id}/profile-status" "v1/hosts/register" "v1/hosts"');
  assert.deepEqual(paths.filter((p) => !re.test(p)), ['/fabric/v1/hosts/00000000-0000-4000-8000-000000000000/profile-status']);
});

test('the transfer routes are forwarded, and nothing beside them (#1141)', () => {
  const { paths, missing } = check();
  const id = '00000000-0000-4000-8000-000000000000';
  for (const p of [`sessions/${id}/transfers`, `transfers/${id}`, `transfers/${id}/parts/0`, `transfers/${id}/content`, `transfers/${id}/complete`]) {
    assert.ok(paths.includes(`/fabric/v1/hosts/${id}/${p}`), p);
  }
  assert.deepEqual(missing, []);
  const patterns = locationPatterns(readFileSync(new URL('../../console/infra/nginx/app.d/locations/fabric-agents.conf', import.meta.url), 'utf8'));
  const forwarded = (p) => patterns.some((re) => re.test(p));
  assert.ok(forwarded(`/fabric/v1/hosts/${id}/transfers/${id}/parts/62`));
  // The client routes, a path inside a transfer and a part that is not a number stay private.
  for (const p of [`/fabric/v1/transfers/${id}`, `/fabric/v1/transfers/${id}/content`, `/fabric/v1/sessions/${id}/transfers`, `/fabric/v1/hosts/${id}/transfers/${id}/parts/../content`, `/fabric/v1/hosts/${id}/transfers/${id}/parts/x`, `/fabric/v1/hosts/${id}/transfers`]) {
    assert.ok(!forwarded(p), p);
  }
});

test('a part number is not taken for an id', () => {
  assert.deepEqual(agentPaths('impl HostClient "v1/hosts/{host_id}/transfers/{id}/parts/{n}"'), [
    '/fabric/v1/hosts/00000000-0000-4000-8000-000000000000/transfers/00000000-0000-4000-8000-000000000000/parts/0',
  ]);
});
