// Call audio stays where it belongs (E64.19, #1522; epic E64 #1503, hard rule 7): the audio of a call is NOT masked, so only the files
// that store, play, delete or retain it may name it. No export, delivery, run file, agent file, agent tool, runner, model or MCP code
// reads it, and the MCP manifest offers no tool that returns it or its link. The rule is a function over (file, source) pairs, so this
// spec also proves that it FIRES.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const CONSOLE = join(__dirname, '../../../..');
const ROOTS = ['apps/api/src', 'packages', 'apps/web/src/pages', 'apps/cli/src', 'apps/mcp-widgets/src'].map((r) => join(CONSOLE, r));

/** What names call audio: its table, its service, its keys, its routes. */
const NAMES_AUDIO = /\brunCallRecording\b|\bRunCallRecording\b|\bCallRecordingsService\b|call-recording-keys|call-recordings[./'"]|\/api\/call-recordings|internal\/voice-calls\/v1\/recording|\bcallAudioKey\b|\bcallPartKey\b/;

/** The only files that may (under console/, forward slashes). */
const ALLOWED = new Set([
  'apps/api/src/recordings/call-recording-keys.ts', // keys and format
  'apps/api/src/recordings/call-audio-stream.ts', // the WAV file streamed from the parts, playback by range
  'apps/api/src/recordings/call-recordings.service.ts', // upload, finish
  'apps/api/src/recordings/call-recordings.controller.ts', // upload routes, the owner's playback and delete
  'apps/api/src/recordings/recordings.module.ts',
  'apps/api/src/recordings/recording-retention.jobs.ts', // retention
  'apps/api/src/tasks/run-delete.service.ts', // deleted with its run
  'apps/api/src/voice/engine/providers/livekit.provider.ts', // asks for the upload handle of one call
  'apps/api/src/voice/calls/calls.ownership.ts', // deleted with the user, never exported
  'apps/api/src/platform/storage/storage-prefixes.ts',
  'apps/api/src/platform/user-data/user-data.manifest.ts', // its category for the user's data (export: exclude, in calls.ownership.ts)
  // The SDK's generated contract (from the served OpenAPI document; packages/sdk/openapi.json is JSON, so not walked here) describes
  // the owner's own REST routes: status and playback link, and Delete. It is a description of those routes, not a reader of the audio.
  'packages/sdk/src/schema.d.ts',
]);

export function violations(rel: string, source: string): string[] {
  if (ALLOWED.has(rel) || /\.(spec|test)\.tsx?$/.test(rel) || rel.includes('/testing/') || rel.includes('/generated/')) return [];
  const lines = source.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
  return lines.some((l) => NAMES_AUDIO.test(l)) ? [`${rel}: names call audio; only its store, playback, delete and retention may`] : [];
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

describe('call audio is named only by its store, playback, delete and retention (E64.19)', () => {
  it('holds for every source file of the console', () => {
    const found = ROOTS.flatMap(walk).flatMap((f) => violations(relative(CONSOLE, f).split(sep).join('/'), readFileSync(f, 'utf8')));
    expect(found).toEqual([]);
  });

  it('fires on an export, a delivery, the runner and an MCP tool that read it', () => {
    expect(violations('apps/api/src/tasks/run-trace.service.ts', 'const a = await this.prisma.runCallRecording.findMany({});')).toHaveLength(1);
    expect(violations('apps/api/src/deliveries/senders/folder.sender.ts', "import { callAudioKey } from '../../recordings/call-recording-keys';")).toHaveLength(1);
    expect(violations('apps/api/src/runner/host/tools/call.ts', 'const url = `/api/call-recordings/${t}`;')).toHaveLength(1);
    expect(violations('apps/api/src/mcp/mcp.tools.ts', 'this.recordings = moduleRef.get(CallRecordingsService);')).toHaveLength(1);
    expect(violations('apps/api/src/mcp/mcp.tools.ts', '// call audio is never returned (call-recordings/ prefix)')).toEqual([]);
    expect(violations('apps/api/src/recordings/call-recordings.service.ts', 'this.prisma.runCallRecording.findMany({})')).toEqual([]);
    // Only the generated contract of the SDK is allowed: its hand-written code and examples are not.
    expect(violations('packages/sdk/src/schema.d.ts', '"/api/runs/{id}/calls/{callId}/recording": { get: operations["RunCallRecordingController_get"] };')).toEqual([]);
    expect(violations('packages/sdk/src/client.ts', 'const r = await this.get(`/api/call-recordings/${token}`);')).toHaveLength(1);
    expect(violations('packages/sdk/src/examples/run-stats.ts', 'const view: RunCallRecording = await client.recording(id);')).toHaveLength(1);
  });

  it('the MCP manifest offers no tool that returns call audio or its link', () => {
    const manifest = readFileSync(join(CONSOLE, 'docs/mcp.md'), 'utf8');
    expect(manifest).not.toMatch(/call-recordings|call audio link|calls\/[^ ]*\/recording/i);
  });
});
