// The key the console signs its requests with (#1593). From HEXACTRA_VOICE_WORKER_KEY when the environment has one; otherwise from the
// file the console API creates in the private volume both share (`voice-worker-key`, mounted read-only here), so nobody edits .env.
// The file may appear after the worker started: it is read again until it is there, then kept. Its value is never logged.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const WORKER_KEY_FILE = 'worker.key';
export const DEFAULT_KEY_DIR = '/var/lib/hexactra-voice';
const MIN = 16;

export type WorkerKeySource = () => Buffer | null;

export function workerKeySource(env: NodeJS.ProcessEnv, read: (path: string) => string = (p) => readFileSync(p, 'utf8')): WorkerKeySource {
  const fromEnv = (env.HEXACTRA_VOICE_WORKER_KEY ?? '').trim();
  if (fromEnv.length >= MIN) {
    const key = Buffer.from(fromEnv, 'utf8');
    return () => key;
  }
  const path = join((env.HEXACTRA_VOICE_KEY_DIR ?? '').trim() || DEFAULT_KEY_DIR, WORKER_KEY_FILE);
  let found: Buffer | null = null;
  return () => {
    if (found) return found;
    try {
      const v = read(path).trim();
      if (v.length >= MIN) found = Buffer.from(v, 'utf8');
    } catch {
      // Not there yet: the console creates it.
    }
    return found;
  };
}
