// The key the console signs its requests to the voice worker with, with nothing in .env (#1593, epic E64).
//
//   1. HEXACTRA_VOICE_WORKER_KEY, when the deployment has it (an .env value always wins, on both sides).
//   2. Otherwise the key file in the private volume the API and the worker share (`voice-worker-key`, compose
//      `app.voice.compose.yml`): read it; when there is none, create one, once (32 random bytes, hex), with an exclusive create so two
//      API processes never write two keys, mode 0400 and owned by the worker's user (it mounts the volume read-only). An existing file
//      is never replaced.
// The value is never logged, never returned by an API and never stored anywhere else.
import { randomBytes } from 'node:crypto';
import { chownSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const WORKER_KEY_ENV = 'HEXACTRA_VOICE_WORKER_KEY';
export const WORKER_KEY_DIR_ENV = 'HEXACTRA_VOICE_KEY_DIR';
export const DEFAULT_WORKER_KEY_DIR = '/var/lib/hexactra-voice';
export const WORKER_KEY_FILE = 'worker.key';
/** The worker image's user (`node`), who reads the file. */
const WORKER_UID = 1000;
const MIN = 16;

export interface WorkerKeyFs {
  read(path: string): string;
  /** Creates the file only if it does not exist (throws EEXIST otherwise). */
  createExclusive(path: string, value: string): void;
  ensureDir(dir: string): void;
}

const nodeFs: WorkerKeyFs = {
  read: (p) => readFileSync(p, 'utf8'),
  createExclusive: (p, v) => {
    writeFileSync(p, v, { flag: 'wx', mode: 0o400 });
    try {
      chownSync(p, WORKER_UID, WORKER_UID);
    } catch {
      // Not root (a local run): the worker reads it as the same user anyway.
    }
  },
  ensureDir: (d) => mkdirSync(d, { recursive: true }),
};

/** A source of the signing key: the environment's, or the shared file's (created when missing). Null when neither can be had. */
export function workerKeySource(env: NodeJS.ProcessEnv = process.env, fs: WorkerKeyFs = nodeFs): () => string | undefined {
  let cached: string | undefined;
  return () => {
    const fromEnv = (env[WORKER_KEY_ENV] ?? '').trim();
    if (fromEnv.length >= MIN) return fromEnv;
    if (cached) return cached;
    const dir = (env[WORKER_KEY_DIR_ENV] ?? '').trim() || DEFAULT_WORKER_KEY_DIR;
    const path = join(dir, WORKER_KEY_FILE);
    const read = () => {
      try {
        const v = fs.read(path).trim();
        return v.length >= MIN ? v : undefined;
      } catch {
        return undefined;
      }
    };
    cached = read();
    if (cached) return cached;
    try {
      fs.ensureDir(dir);
      fs.createExclusive(path, randomBytes(32).toString('hex'));
    } catch {
      // Another process created it first (EEXIST), or there is no volume here: read what is there, if anything.
    }
    cached = read();
    return cached;
  };
}
