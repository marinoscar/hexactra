// Phone calls: the rules of epic E64 (#1503; decision record `docs/decisions/voice-calls.md`) pinned mechanically (E64.23, #1526).
// Each rule is a function over (file, source) pairs, so this spec also proves that every rule FIRES (the `fires` cases break it on purpose):
//   1. `phone_call` is registered once, through `registerRunTools` in `build-context.ts`; nothing calls the tool's `execute`, a `VoicePort`
//      or a call engine provider's `placeCall` around `executeTool` (only the port, which the tool reaches through `executeTool`);
//   2. no file under `src/mcp/` returns call audio, a recording link or a listen access (and the capability registry says so);
//   3. the voice package imports only the harness (with zod and `node:`); the web, browser, files and Knowledge Graph packages and the
//      harness never import it;
//   4. nothing writes `run_call_turns` but `CallsService.appendTurn`, so no turn bypasses the masking;
//   5. `benchmarkIsolated` covers voice: a benchmark trial is never offered a call and nothing of the owner's voice settings is read for it;
//   6. the worker dials only for a signed `POST /calls` with a brief from the console: no other entry dials, the only other number it
//      ever rings is the brief's transfer number (Join).
// The seventh rule, "no voice model client or call planning in crates/", is the Rust test `tests/one_agent_loop.rs` (the workspace's `hexactra-tests` crate).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { z } from 'zod';

import { progressCallSchema } from '../../src/mcp/run-calls';
import { runVoice, voiceAvailability } from '../../src/runner/host/voice-availability';

const CONSOLE = join(__dirname, '../../../..');
const SRC = join(CONSOLE, 'apps/api/src');
const WORKER_SRC = join(CONSOLE, 'apps/voice-worker/src');
const posix = (p: string) => p.split(sep).join('/');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(p) && !/\.d\.ts$/.test(p) && !/\.spec\.tsx?$/.test(p) ? [p] : [];
  });
}
/** The API's sources as `[path under src/, source]` (specs left out). */
const apiSources = (): [string, string][] => walk(SRC).map((p) => [posix(relative(SRC, p)), readFileSync(p, 'utf8')]);
/** Every package's sources as `[path under console/, source]`. */
const packageSources = (): [string, string][] =>
  readdirSync(join(CONSOLE, 'packages'))
    .filter((p) => p.startsWith('hexactra-'))
    .flatMap((p) => walk(join(CONSOLE, 'packages', p, 'src')))
    .map((p) => [posix(relative(CONSOLE, p)), readFileSync(p, 'utf8')]);
const read = (rel: string) => readFileSync(join(CONSOLE, rel), 'utf8');

// --- 1. registered once, run only through executeTool ---

const WIRING = 'runner/host/build-context.ts';
const PORT_HOME = 'runner/host/voice-port.ts';
const VOICE_TESTING = /^voice\/testing\//;

/** A file of the API (`rel` under src/). */
export function apiRegistrationViolations(rel: string, source: string): string[] {
  const out: string[] = [];
  if (/\b(phoneCall|voiceTools)\b[^\n;]*\.execute\s*\(/.test(source)) out.push(`${rel}: calls phone_call's execute itself; every call goes through executeTool`);
  if (/\bvoiceTools\b/.test(source) && rel !== WIRING) out.push(`${rel}: uses voiceTools; they are registered once, through registerRunTools in ${WIRING}`);
  if (/\bphoneCall\b/.test(source) && /hexactra-voice-agent/.test(source)) out.push(`${rel}: imports the phone_call tool itself; it is registered through voiceTools in ${WIRING}`);
  if (rel === WIRING && !(/\bregisterRunTools\b/.test(source) && /voice:\s*voice\s*\?\s*\{\s*tools:\s*voiceTools\b/.test(source))) out.push(`${rel}: voiceTools must be handed to registerRunTools`);
  if (/\.placeCall\s*\(/.test(source) && rel !== PORT_HOME && !VOICE_TESTING.test(rel)) out.push(`${rel}: calls an engine's placeCall; only the run's VoicePort (${PORT_HOME}) does, behind executeTool`);
  if (/\bvoicePort\s*\(/.test(source) && rel !== PORT_HOME) out.push(`${rel}: builds a VoicePort; only bindVoice (${PORT_HOME}) does, for the run's context`);
  if (/\.port\??\.placeCall\b|\bext\??\.voice\??\.port\b/.test(source)) out.push(`${rel}: reaches the run's VoicePort directly; only phone_call does, through executeTool`);
  return out;
}

/** A file of a package (`rel` under console/). */
export function packageRegistrationViolations(rel: string, source: string): string[] {
  if (/^packages\/hexactra-voice-agent\/src\/(call\.ts|testing\/)/.test(rel)) return [];
  const out: string[] = [];
  if (/\.placeCall\s*\(/.test(source)) out.push(`${rel}: calls a VoicePort; only the phone_call tool (src/call.ts of the voice package) does, run by executeTool`);
  if (/\b(phoneCall|voiceTools)\b[^\n;]*\.execute\s*\(/.test(source)) out.push(`${rel}: calls phone_call's execute itself; every call goes through executeTool`);
  return out;
}

// --- 2. MCP returns no audio, recording link or listen access ---

export function mcpViolations(rel: string, source: string): string[] {
  if (!rel.startsWith('mcp/')) return [];
  const out: string[] = [];
  if (/['"`][^'"`\n]*\/calls\/[^'"`\n]*\/(listen|recording|audio)\b/.test(source)) out.push(`${rel}: calls a call's listen, recording or audio route`);
  if (/['"`][^'"`\n]*\/call-recordings\b/.test(source)) out.push(`${rel}: reaches a call recording's playback link`);
  if (/\b(listenLink|ListenAccess|ListenGrant|CallRecordingsService|LiveCalls|recordingLink|recordingUrl|audioUrl)\b/.test(source)) out.push(`${rel}: names a listen access, a live call or a call recording`);
  if (/from\s+['"][^'"]*voice\/(calls\/live-calls|engine\/|calls\/call-recordings)/.test(source)) out.push(`${rel}: imports the live calls, the call engine or the call recordings`);
  return out;
}

// --- 3. the voice package's imports ---

const IMPORT = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;
const specifiers = (source: string) => [...source.matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]!).filter(Boolean);

export function voicePackageImportViolations(rel: string, source: string): string[] {
  return specifiers(source)
    .filter((s) => !(s.startsWith('.') || s === 'zod' || s.startsWith('node:') || /^@marinoscar\/hexactra-agent(\/|$)/.test(s)))
    .map((s) => `${rel}: imports ${s}; the voice package imports only the harness (with zod and node:)`);
}

export function otherPackageImportViolations(rel: string, source: string): string[] {
  if (rel.startsWith('packages/hexactra-voice-agent/')) return [];
  return specifiers(source)
    .filter((s) => /hexactra-voice-agent/.test(s))
    .map((s) => `${rel}: imports ${s}; no other toolset and not the harness imports the voice package`);
}

// --- 4. one writer of run_call_turns ---

const TURN_WRITE = /\b(?:runCallTurn|RunCallTurn)\??\.(create|createMany|createManyAndReturn|update|updateMany|upsert)\s*\(|\b(?:INSERT\s+INTO|UPDATE)\s+"?run_call_turns\b/i;
const CALLS_SERVICE = 'voice/calls/calls.service.ts';

/** The name of the class member each line of a source belongs to (two-space indented members of one class). */
function memberAt(source: string, index: number): string | null {
  const before = source.slice(0, index);
  const members = [...before.matchAll(/^ {2}(?:public |private |protected )?(?:static )?(?:async )?(?:get |set )?([A-Za-z_$][\w$]*)\s*[(<]/gm)];
  return members.length ? members[members.length - 1]![1]! : null;
}

export function turnWriteViolations(rel: string, source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(new RegExp(TURN_WRITE.source, 'gi'))) {
    const member = rel === CALLS_SERVICE ? memberAt(source, m.index!) : null;
    if (member !== 'appendTurn') out.push(`${rel}${member ? ` (${member})` : ''}: writes run_call_turns; only CallsService.appendTurn does, after masking`);
  }
  return out;
}

// --- 5. benchmarkIsolated covers voice ---

export function isolationViolations(files: { availability: string; snapshot: string }): string[] {
  const out: string[] = [];
  const runVoiceBody = /export async function runVoice\([^]*?\n\}/.exec(files.availability)?.[0] ?? '';
  const iso = runVoiceBody.indexOf('if (benchmarkIsolated(run)) return null;');
  const read = runVoiceBody.indexOf('phoneOnFor(');
  if (iso < 0 || read < 0 || iso > read) out.push('voice-availability.ts: runVoice must return null for a benchmark trial before it reads any voice setting');
  if (!/return\s+i\.deploymentOn\s*&&[^;]*!i\.isolated/.test(files.availability)) out.push('voice-availability.ts: the availability table must be off for an isolated run');
  if (!/const voice = isolated \? null : await runVoice\(/.test(files.snapshot)) out.push('policy-snapshot.ts: an isolated run must not ask runVoice');
  return out;
}

// --- 6. the worker dials only for a brief from the console ---

// `/check` (#1591) is a read: it asks LiveKit to list rooms with the Voice page's project and never dials (checked below).
const WORKER_ROUTES = ["method === 'GET' && path === '/health'", "method === 'GET' && path === '/status'", "method === 'POST' && path === '/calls'", "method === 'POST' && path === '/check'"];

export function workerDialViolations(files: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [rel, s] of Object.entries(files)) {
    if (rel.startsWith('testing/')) continue;
    if (/\.dial\s*\(/.test(s) && rel !== 'call.ts') out.push(`worker ${rel}: dials; only CallSession.start does, for a POST /calls`);
    if (/\bnew\s+CallSession\s*\(/.test(s) && rel !== 'server.ts') out.push(`worker ${rel}: starts a call; only the POST /calls route does`);
    if (/\bcreateSipParticipant\s*\(/.test(s) && rel !== 'livekit/livekit-media.ts') out.push(`worker ${rel}: places a SIP call outside the LiveKit adapter's dial`);
  }
  const server = files['server.ts'] ?? '';
  const sig = server.indexOf('if (!key || !verifySignature(key,');
  const route = server.indexOf("method === 'POST' && path === '/calls'");
  const parse = server.indexOf('startCallSchema.safeParse(json)');
  const start = server.indexOf('new CallSession(');
  if (!(sig >= 0 && route > sig && parse > route && start > parse)) out.push('worker server.ts: a call starts only after the signature check, on POST /calls, from a parsed brief');
  const routes = [...server.matchAll(/method === '(?:GET|POST)' && path === '[^']+'/g)].map((m) => m[0]);
  if (JSON.stringify(routes) !== JSON.stringify(WORKER_ROUTES)) out.push(`worker server.ts: the routes changed (${routes.join(', ')}); a new entry that could dial is a decision, not a change`);
  const checkAt = server.indexOf("method === 'POST' && path === '/check'");
  const checkEnd = checkAt >= 0 ? server.indexOf('const m = /^', checkAt) : -1;
  const check = checkAt >= 0 && checkEnd > checkAt ? server.slice(checkAt, checkEnd) : '';
  if (checkAt >= 0 && (!check || /CallSession|\.dial\s*\(/.test(check) || !/media\.check\(/.test(check))) out.push('worker server.ts: /check only asks the adapter to check LiveKit; it never starts or dials a call');
  if (!/\/\^\\\/calls\\\/\(\[\^\/\]\+\)\\\/\(hangup\|join\|listen\|secret\)\$\//.test(server)) out.push('worker server.ts: the per-call routes changed (hangup, join, listen, secret only)');
  const sip = files['livekit/livekit-media.ts'] ?? '';
  const calls = [...sip.matchAll(/\bdialOne\(([^,)]+),/g)].map((m) => m[1]!.trim());
  if (JSON.stringify(calls) !== JSON.stringify(['req.to', 'number'])) out.push(`worker livekit-media.ts: it rings only the brief's number and, on a Join, the number the core passes (${calls.join(', ')})`);
  if (!/number !== this\.req\.brief\.transferNumber/.test(files['call.ts'] ?? '')) out.push("worker call.ts: Join rings only the brief's transfer number");
  return out;
}

const workerFiles = (): Record<string, string> => Object.fromEntries(walk(WORKER_SRC).map((p) => [posix(relative(WORKER_SRC, p)), readFileSync(p, 'utf8')]));

describe('phone calls: the epic rules (E64.23)', () => {
  const api = apiSources();
  const pkgs = packageSources();

  it('reads the sources', () => {
    expect(api.length).toBeGreaterThan(300);
    expect(pkgs.filter(([rel]) => rel.startsWith('packages/hexactra-voice-agent/')).length).toBeGreaterThan(5);
  });

  describe('1. phone_call is registered once and runs only through executeTool', () => {
    it('holds in every file of the API and the packages', () => {
      expect(api.flatMap(([rel, s]) => apiRegistrationViolations(rel, s))).toEqual([]);
      expect(pkgs.flatMap(([rel, s]) => packageRegistrationViolations(rel, s))).toEqual([]);
    });
    it('the port is called only from the tool, and the tool only through executeTool', () => {
      const call = read('packages/hexactra-voice-agent/src/call.ts');
      expect(call).toMatch(/port\.placeCall\(/);
      // The package never calls a tool or the loop itself.
      for (const [rel, s] of pkgs.filter(([r]) => r.startsWith('packages/hexactra-voice-agent/src/'))) expect([rel, /\b(executeTool|runLoop)\s*\(/.test(s)]).toEqual([rel, false]);
    });
    it('fires', () => {
      expect(apiRegistrationViolations('chat/chat-phone.ts', "import { voiceTools } from '@marinoscar/hexactra-voice-agent';")).toHaveLength(1);
      expect(apiRegistrationViolations('runner/host/x.ts', 'const r = await phoneCall.execute(ctx, args);')).toHaveLength(1);
      expect(apiRegistrationViolations(WIRING, "import { voiceTools } from '@marinoscar/hexactra-voice-agent';\nconst r = registerRunTools({ phone: voiceTools });")).toHaveLength(1);
      expect(apiRegistrationViolations('mcp/mcp.tools.ts', 'const h = await engine.placeCall(brief, deps);')).toHaveLength(1);
      expect(apiRegistrationViolations('voice/voice.controller.ts', 'const port = voicePort(v, c);')).toHaveLength(1);
      expect(apiRegistrationViolations('chat/chat-turn.service.ts', 'await ctx.ext.voice.port.placeCall(brief, signal);')).toHaveLength(2);
      expect(packageRegistrationViolations('packages/hexactra-web-agent/src/tools/x.ts', 'await port.placeCall(b, s);')).toHaveLength(1);
      expect(apiRegistrationViolations(WIRING, 'registerRunTools({ voice: voice ? { tools: voiceTools as never, family: phoneFamily as never } : null })')).toEqual([]);
      expect(apiRegistrationViolations(PORT_HOME, 'handle = await engine.placeCall(engineBrief, deps);\nport: voicePort(v, c)')).toEqual([]);
      expect(packageRegistrationViolations('packages/hexactra-voice-agent/src/call.ts', 'await port.placeCall(b, s);')).toEqual([]);
    });
  });

  describe("2. Hexactra's MCP server returns no call audio, recording link or listen access", () => {
    it('holds in every file of src/mcp/', () => {
      const mcp = api.filter(([rel]) => rel.startsWith('mcp/'));
      expect(mcp.length).toBeGreaterThan(5);
      expect(mcp.flatMap(([rel, s]) => mcpViolations(rel, s))).toEqual([]);
    });
    it("a call as MCP reads it has no field that could carry audio, a link or an access", () => {
      const props = Object.keys((z.toJSONSchema(progressCallSchema, { io: 'output' }) as { properties: Record<string, unknown> }).properties);
      expect(props.filter((p) => /listen|record(ing)?$|audio|url|link|token|access/i.test(p))).toEqual([]);
    });
    it('the capability registry offers listen and recording to no MCP tool', () => {
      const caps = (JSON.parse(read('packages/shared/capabilities.json')) as { capabilities: { id: string; mcp: unknown }[] }).capabilities;
      const media = caps.filter((c) => /^runs\.calls\.(listen|recording)/.test(c.id));
      expect(media.map((c) => c.id)).toContain('runs.calls.listen');
      for (const c of media) expect([c.id, Object.keys(c.mcp as object)]).toEqual([c.id, ['none']]);
    });
    it('fires', () => {
      expect(mcpViolations('mcp/mcp.tools.ts', "await ctx.api('POST', `/runs/${id}/calls/${callId}/listen`);")).toHaveLength(1);
      expect(mcpViolations('mcp/run-calls.ts', "const link = await ctx.api('GET', `/runs/${id}/calls/${c}/recording`);")).toHaveLength(1);
      expect(mcpViolations('mcp/run-calls.ts', 'return { playback: `/api/call-recordings/${token}` };')).toHaveLength(1);
      expect(mcpViolations('mcp/run-calls.ts', "import { LiveCalls } from '../voice/calls/live-calls';\nconst a = await live.listenLink();")).toHaveLength(2);
      expect(mcpViolations('mcp/run-calls.ts', "await ctx.api('GET', `/runs/${id}/calls`);\nawait ctx.api('GET', `/runs/${id}/calls/${c}/turns`);")).toEqual([]);
      expect(mcpViolations('runs/x.ts', 'const a = await live.listenLink();')).toEqual([]);
    });
  });

  describe('3. the voice package imports only the harness; no other toolset imports it', () => {
    it('holds', () => {
      const voice = pkgs.filter(([rel]) => rel.startsWith('packages/hexactra-voice-agent/src/'));
      expect(voice.flatMap(([rel, s]) => voicePackageImportViolations(rel, s))).toEqual([]);
      const others = pkgs.filter(([rel]) => /^packages\/hexactra-(agent|browser-agent|web-agent|files-agent|kgraph)\/src\//.test(rel));
      expect(new Set(others.map(([rel]) => rel.split('/')[1])).size).toBe(5);
      expect(others.flatMap(([rel, s]) => otherPackageImportViolations(rel, s))).toEqual([]);
    });
    it('fires', () => {
      const f = 'packages/hexactra-voice-agent/src/tools/phone-call.ts';
      expect(voicePackageImportViolations(f, "import { PrismaClient } from '@prisma/client';")).toHaveLength(1);
      expect(voicePackageImportViolations(f, "import { webTools } from '@marinoscar/hexactra-web-agent';")).toHaveLength(1);
      expect(voicePackageImportViolations(f, "import { x } from '@marinoscar/platform-api/ai';")).toHaveLength(1);
      expect(voicePackageImportViolations(f, "const o = require('openai');")).toHaveLength(1);
      expect(voicePackageImportViolations(f, "import { z } from 'zod';\nimport { createHash } from 'node:crypto';\nimport { defineRunnerTool } from '@marinoscar/hexactra-agent';\nimport { x } from '@marinoscar/hexactra-agent/testing';\nimport { b } from '../brief';")).toEqual([]);
      expect(otherPackageImportViolations('packages/hexactra-web-agent/src/tools/web-search.ts', "import { maskNumber } from '@marinoscar/hexactra-voice-agent';")).toHaveLength(1);
      expect(otherPackageImportViolations('packages/hexactra-agent/src/loop.ts', "import type { VoiceExt } from '@marinoscar/hexactra-voice-agent/ports';")).toHaveLength(1);
    });
  });

  describe('4. only CallsService.appendTurn writes run_call_turns', () => {
    it('holds in every file of the API and the packages', () => {
      expect([...api, ...pkgs].flatMap(([rel, s]) => turnWriteViolations(rel, s))).toEqual([]);
      // And appendTurn is where the writes are, masking first.
      const service = api.find(([rel]) => rel === CALLS_SERVICE)![1];
      const writes = [...service.matchAll(new RegExp(TURN_WRITE.source, 'gi'))].map((m) => memberAt(service, m.index!));
      expect(writes.length).toBeGreaterThan(0);
      expect(new Set(writes)).toEqual(new Set(['appendTurn']));
    });
    it('fires', () => {
      expect(turnWriteViolations('voice/calls/calls.controller.ts', 'await this.prisma.runCallTurn.create({ data });')).toHaveLength(1);
      expect(turnWriteViolations('runner/host/voice-port.ts', 'await tx.runCallTurn.updateMany({ where, data: { text } });')).toHaveLength(1);
      expect(turnWriteViolations('voice/x.ts', 'await this.prisma.$executeRaw`INSERT INTO run_call_turns (text) VALUES (${t})`;')).toHaveLength(1);
      expect(turnWriteViolations(CALLS_SERVICE, 'export class CallsService {\n  async end(id: string) {\n    await this.prisma.runCallTurn.upsert({});\n  }\n}')).toEqual(['voice/calls/calls.service.ts (end): writes run_call_turns; only CallsService.appendTurn does, after masking']);
      expect(turnWriteViolations(CALLS_SERVICE, 'export class CallsService {\n  async appendTurn(id: string) {\n    const text = mask(t);\n    await this.prisma.runCallTurn.create({});\n  }\n}')).toEqual([]);
      expect(turnWriteViolations('voice/calls/calls.service.ts', 'await this.prisma.runCallTurn.findMany({});')).toEqual([]);
    });
  });

  describe('5. a benchmark trial is never offered a call (benchmarkIsolated covers voice)', () => {
    const files = () => ({ availability: read('apps/api/src/runner/host/voice-availability.ts'), snapshot: read('apps/api/src/runner/host/policy-snapshot.ts') });
    it('holds in the sources', () => {
      expect(isolationViolations(files())).toEqual([]);
    });
    it('holds when it runs: everything on, a benchmark trial gets no phone and reads no voice setting', async () => {
      const read = jest.fn(async () => ({ enabled: true }));
      const d = { voice: { settings: { system: read, combinationValid: () => true, userSettings: read, forUser: read } }, log: { warn: () => undefined } } as never;
      expect(await runVoice(d, { userId: 'u', trigger: 'benchmark', context: { benchmark: {} } }, null)).toBeNull();
      expect(read).not.toHaveBeenCalled();
      expect(await runVoice(d, { userId: 'u', trigger: 'manual', context: null }, null)).toEqual({ on: true });
      expect(voiceAvailability({ deploymentOn: true, providersConfigured: true, userOn: true, isolated: true, appAllows: null })).toBe(false);
    });
    it('fires', () => {
      const f = files();
      expect(isolationViolations({ ...f, availability: f.availability.replace('if (benchmarkIsolated(run)) return null;', '') })).toHaveLength(1);
      expect(isolationViolations({ ...f, availability: f.availability.replace('&& !i.isolated', '') })).toHaveLength(1);
      expect(isolationViolations({ ...f, snapshot: f.snapshot.replace('const voice = isolated ? null : await runVoice(', 'const voice = await runVoice(') })).toHaveLength(1);
    });
  });

  describe('6. the worker dials only for a brief from the console', () => {
    it('holds in the worker', () => {
      const files = workerFiles();
      expect(Object.keys(files)).toEqual(expect.arrayContaining(['server.ts', 'call.ts', 'livekit/livekit-media.ts', 'main.ts']));
      expect(workerDialViolations(files)).toEqual([]);
    });
    it('fires', () => {
      const f = workerFiles();
      const server = f['server.ts']!;
      expect(workerDialViolations({ ...f, 'main.ts': f['main.ts'] + '\nvoid media.dial(req, events);' })).toHaveLength(1);
      expect(workerDialViolations({ ...f, 'server.ts': server.replace("if (method === 'GET' && path === '/health')", "if (method === 'POST' && path === '/dial') return void new CallSession(json as never, opts.media, transport, logger, timings).start();\n    if (method === 'GET' && path === '/health')") })).toHaveLength(2);
      expect(workerDialViolations({ ...f, 'server.ts': server.replace('(hangup|join|listen|secret)', '(hangup|join|listen|secret|redial)') })).toHaveLength(1);
      expect(workerDialViolations({ ...f, 'livekit/livekit-media.ts': f['livekit/livekit-media.ts']!.replace('await dialOne(number, OWNER', 'await dialOne(req.to, OWNER') })).toHaveLength(1);
      expect(workerDialViolations({ ...f, 'call.ts': f['call.ts']!.replace('number !== this.req.brief.transferNumber', 'false') })).toHaveLength(1);
      expect(workerDialViolations({ ...f, 'server.ts': server.replace('result = await opts.media.check(parsed.data.livekit);', 'result = await opts.media.check(parsed.data.livekit);\n        void new CallSession(json as never, opts.media, transport, logger, timings).start();') }).length).toBeGreaterThan(0);
      expect(workerDialViolations({ ...f, 'console-link.ts': f['console-link.ts'] + '\nawait sip.createSipParticipant("", n, room, {});' })).toHaveLength(1);
    });
  });
});
