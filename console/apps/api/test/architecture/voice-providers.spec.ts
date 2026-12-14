// A voice provider is one file that stands alone (E64.4, #1507; epic E64 #1503, decision record `docs/decisions/voice-calls.md`).
//
// A file under `apps/api/src/voice/**/providers/` imports its kind's interface, the shared voice files, the provider kits and the
// transport; it NEVER imports:
//   * another provider (`<kind>/providers/<id>.provider.ts` of any kind): replacing or removing one must not break another;
//   * the runner (`apps/api/src/runner/` or an agent package): the runner reaches voice through `VoicePort`, never the reverse;
//   * Prisma (`@prisma/*`, `src/prisma/`): calls and their transcript are written by the calls service (E64.6), not by a provider.
// The rule is a function over (file, source) pairs, so this spec also proves that it FIRES.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';

const API = join(__dirname, '../..');
const VOICE = join(API, 'src/voice');
const PROVIDER_FILE = /^src\/voice\/(.+\/)?providers\/[^/]+\.ts$/;
const PROVIDER_MODULE = /^src\/voice\/(.+\/)?providers\/[^/]+\.provider$/;

const IMPORT = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;

/** Every module specifier a source imports. */
export function specifiers(source: string): string[] {
  return [...source.matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]!).filter(Boolean);
}

/** Every violation in one file (`rel` is its path under apps/api/, forward slashes). */
export function violations(rel: string, source: string): string[] {
  if (!PROVIDER_FILE.test(rel)) return [];
  const self = rel.replace(/\.ts$/, '');
  const out: string[] = [];
  for (const spec of specifiers(source)) {
    if (/^@prisma\//.test(spec) || spec === '@prisma/client') {
      out.push(`${rel}: imports Prisma (${spec}); a provider never writes the database`);
      continue;
    }
    if (/^@marinoscar\/hexactra-(agent|browser-agent|web-agent|files-agent|voice-agent|kgraph)(\/|$)/.test(spec)) {
      out.push(`${rel}: imports an agent package (${spec}); the runner reaches voice through its port, never the reverse`);
      continue;
    }
    if (!spec.startsWith('.')) continue;
    const target = posix.normalize(posix.join(posix.dirname(rel), spec)).replace(/\.(ts|js)$/, '').replace(/\/index$/, '');
    if (/^src\/runner(\/|$)/.test(target)) out.push(`${rel}: imports the runner (${spec})`);
    else if (/^src\/prisma(\/|$)/.test(target)) out.push(`${rel}: imports Prisma (${spec}); a provider never writes the database`);
    else if (PROVIDER_MODULE.test(target) && target !== self) out.push(`${rel}: imports another provider (${spec}); a provider is one file that stands alone`);
  }
  return out;
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.ts$/.test(p) && !/\.spec\.ts$/.test(p) ? [p] : [];
  });
}

const rel = (p: string) => relative(API, p).split(sep).join('/');

describe('a voice provider imports no other provider, no runner and no Prisma (E64.4)', () => {
  // Vacuous until E64.7–E64.9 add the first provider files; the tests below prove the rule fires.
  it('holds in every file under src/voice/**/providers/', () => {
    const files = walk(VOICE).filter((p) => PROVIDER_FILE.test(rel(p)));
    const found = files.flatMap((p) => violations(rel(p), readFileSync(p, 'utf8')));
    expect(found).toEqual([]);
  });

  it('the voice folder exists and its provider slots are where the rule looks', () => {
    expect(existsSync(VOICE)).toBe(true);
    for (const kind of ['telephony', 'voice-model', 'engine']) expect(existsSync(join(VOICE, kind))).toBe(true);
  });

  it('fires on another provider (same kind or another kind), the runner, an agent package and Prisma', () => {
    const f = 'src/voice/telephony/providers/telnyx.provider.ts';
    expect(violations(f, "import { TwilioTelephonyProvider } from './twilio.provider';")).toHaveLength(1);
    expect(violations(f, "import { LIVEKIT_HOST } from '../../engine/providers/livekit.provider';")).toHaveLength(1);
    expect(violations(f, "export { x } from '../../voice-model/providers/openai.provider.js';")).toHaveLength(1);
    expect(violations(f, "import { RunnerHost } from '../../../runner/host/voice-port';")).toHaveLength(1);
    expect(violations(f, "const r = require('../../../runner');")).toHaveLength(1);
    expect(violations(f, "import { defineRunnerTool } from '@marinoscar/hexactra-agent';")).toHaveLength(1);
    expect(violations(f, "import type { PrismaClient } from '@prisma/client';")).toHaveLength(1);
    expect(violations(f, "import { PrismaService } from '../../../prisma/prisma.service';")).toHaveLength(1);
    expect(violations('src/voice/engine/providers/livekit.provider.ts', "const m = await import('../../telephony/providers/telnyx.provider');")).toHaveLength(1);
  });

  it('allows the kind interface, the shared voice files, a provider kit, the transport and itself; ignores files outside providers/', () => {
    const f = 'src/voice/telephony/providers/telnyx.provider.ts';
    const ok = [
      "import type { TelephonyProvider } from '../telephony-provider';",
      "import { VoiceError } from '../../voice.errors';",
      "import type { VoiceAuth } from '../../voice.auth';",
      "import { voiceProviderRequest } from './provider-kit';",
      "import { OutboundHttp } from '../../../oauth-client/outbound-http';",
      "import { Injectable } from '@nestjs/common';",
      "import { x } from './telnyx.provider';",
    ].join('\n');
    expect(violations(f, ok)).toEqual([]);
    expect(violations('src/voice/voice.registry.ts', "import { TelnyxTelephonyProvider } from './telephony/providers/telnyx.provider';")).toEqual([]);
    expect(violations('src/voice/calls/calls.service.ts', "import { PrismaService } from '../../prisma/prisma.service';")).toEqual([]);
  });
});
