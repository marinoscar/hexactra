// The owner's instructions for the phone agent are treated like a skill's text (E64.15, #1518; epic E64 #1503): they never enter a
// step, the trace, a span, a log or an export. `src/voice/voice-settings.spec.ts` proves the settings routes write them to no audit row,
// log line or diagnostic report; this spec pins WHO may read them: only the files listed below import the voice settings (where the
// text lives). A new reader (E64.10 builds the call brief from `VoiceSettingsService.forUser`) is added here deliberately, with a test
// that its steps, spans, logs and exports do not carry the text.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const API = join(__dirname, '../..');
const SRC = join(API, 'src');

/** The files allowed to import the voice settings (`voice.settings.ts`, `voice-settings.service.ts`). */
const READERS = new Set([
  'src/platform/platform.ts', // registers the namespaces
  'src/voice/voice.module.ts',
  'src/voice/voice.schemas.ts',
  'src/voice/voice.controller.ts',
  'src/voice/voice-admin.controller.ts',
  'src/voice/voice-settings.service.ts',
  'src/voice/voice-diagnostics.service.ts',
  // E64.10 (#1513): the runner builds the call brief from `VoiceSettingsService.forUser`; `test/runner-voice.db.spec.ts` proves the
  // instructions reach no step, run row or trace export of the run.
  'src/runner/goal-runner.service.ts',
  'src/runner/host/deps.ts',
  // #1599: reads only the owner's Record call audio default, a boolean; chats and the run start use it, never the settings.
  'src/voice/record-calls-default.ts',
]);

const IMPORTS_SETTINGS = /from\s+['"][^'"]*\/voice(\/voice)?(\.settings|-settings\.service)['"]|from\s+['"]\.\/(voice\.settings|voice-settings\.service)['"]/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return p.endsWith('.ts') && !p.endsWith('.spec.ts') ? [p] : [];
  });
}

describe('the phone instructions stay in the voice settings', () => {
  it('only the listed files import the voice settings', () => {
    const readers = walk(SRC)
      .filter((f) => IMPORTS_SETTINGS.test(readFileSync(f, 'utf8')))
      .map((f) => relative(API, f).split(sep).join('/'));
    expect(readers.filter((f) => !READERS.has(f))).toEqual([]);
  });

  it('the rule fires on a new reader', () => {
    expect(IMPORTS_SETTINGS.test("import { VoiceSettingsService } from '../voice/voice-settings.service';")).toBe(true);
    expect(IMPORTS_SETTINGS.test("import { voiceUserOf } from '../../voice/voice.settings';")).toBe(true);
    expect(IMPORTS_SETTINGS.test("import { VoiceSettingsService } from './voice-settings.service';")).toBe(true);
  });

  it('no voice route, log line or audit row names the instructions\' value', () => {
    for (const f of ['src/voice/voice-settings.service.ts', 'src/voice/voice.controller.ts']) {
      const src = readFileSync(join(API, f), 'utf8');
      // A log or audit line built from the instructions would interpolate them.
      expect(src).not.toMatch(/log\.(log|warn|error|debug|verbose)\([^)]*instructions/);
      expect(src).not.toMatch(/meta:\s*\{[^}]*instructions/);
    }
  });
});
