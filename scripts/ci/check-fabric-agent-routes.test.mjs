// The host-agent route check (#1128): node --test scripts/ci/check-fabric-agent-routes.test.mjs
import assert from 'node:assert/strict';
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
