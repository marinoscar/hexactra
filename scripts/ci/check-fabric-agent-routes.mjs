#!/usr/bin/env node
// Every path the node's host agent calls on the fabric must be forwarded by the console's nginx (#1128). The agent reaches the fabric at
// https://<console>/fabric/, and `fabric-agents.conf` forwards only an allowlist of host-agent paths; a path missing from it answers 404
// (the sign-in reports of #935 did for weeks). This reads the host-agent paths from the Rust client and checks each against the allowlist.
//
// Usage: node scripts/ci/check-fabric-agent-routes.mjs [root]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ID = '00000000-0000-4000-8000-000000000000';

/**
 * The `v1/hosts/...` paths the node's host agent calls: those of `impl HostClient` in `crates/hexactra-client/src/lib.rs` (the console's
 * own `ControlClient` calls the fabric directly, inside the stack), with ids filled in and the query dropped.
 */
export function agentPaths(clientSource) {
  const at = clientSource.indexOf('impl HostClient');
  const host = at >= 0 ? clientSource.slice(at) : clientSource;
  const out = new Set();
  for (const m of host.matchAll(/"(v1\/hosts\/[^"?]*)/g)) {
    // `{n}` is a transfer's part number (#1141); every other placeholder is an id.
    const p = m[1].replace(/\{n\}/g, '0').replace(/\{[a-z_]+\}/g, ID);
    // `v1/hosts` itself is the admin listing, and a bare `v1/hosts/<id>` is admin too: only the host's own routes are forwarded.
    if (p === 'v1/hosts' || /^v1\/hosts\/[0-9a-f-]{36}$/.test(p)) continue;
    out.add(`/fabric/${p}`);
  }
  return [...out].sort();
}

/** The `location ~ "..."` regexes of the nginx file. */
export function locationPatterns(conf) {
  return [...conf.matchAll(/location\s+~\s+"([^"]+)"/g)].map((m) => new RegExp(m[1]));
}

export function check(root = process.cwd()) {
  const paths = agentPaths(readFileSync(join(root, 'crates/hexactra-client/src/lib.rs'), 'utf8'));
  const patterns = locationPatterns(readFileSync(join(root, 'console/infra/nginx/app.d/locations/fabric-agents.conf'), 'utf8'));
  return { paths, missing: paths.filter((p) => !patterns.some((re) => re.test(p))) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { paths, missing } = check(process.argv[2] ?? process.cwd());
  if (paths.length === 0) {
    console.error('No host-agent path found in crates/hexactra-client/src/lib.rs: the check would prove nothing.');
    process.exit(1);
  }
  if (missing.length) {
    console.error(`The console's nginx does not forward these host-agent paths to the fabric (console/infra/nginx/app.d/locations/fabric-agents.conf):\n${missing.map((p) => `  ${p}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`Every host-agent path is forwarded (${paths.length}): ok.`);
}
