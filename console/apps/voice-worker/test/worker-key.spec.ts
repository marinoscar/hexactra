// The worker's signing key without .env (#1593): from the environment when set, otherwise from the console's key file, read until it appears.
import { createVoiceWorker, FakeMedia, MemoryLogger } from '../src/testing';
import { workerKeySource } from '../src/worker-key';
import { signature, SIGNATURE_HEADER, TIME_HEADER } from '../src/signing';

function signWorkerRequestForTest(key: string, method: string, path: string, body: string): Record<string, string> {
  const time = String(Date.now());
  return { [TIME_HEADER]: time, [SIGNATURE_HEADER]: signature(Buffer.from(key), time, method, path, body) };
}

describe('the worker signing key', () => {
  it('prefers HEXACTRA_VOICE_WORKER_KEY and never reads the file then', () => {
    const read = jest.fn(() => 'file-key-invented-0123456789');
    const src = workerKeySource({ HEXACTRA_VOICE_WORKER_KEY: 'env-key-invented-0123456789' }, read);
    expect(src()?.toString()).toBe('env-key-invented-0123456789');
    expect(read).not.toHaveBeenCalled();
  });

  it('reads the key file in the shared volume, again until it appears, then keeps it', () => {
    let file: string | null = null;
    const paths: string[] = [];
    const src = workerKeySource({ HEXACTRA_VOICE_KEY_DIR: '/keys' }, (p) => {
      paths.push(p);
      if (file === null) throw new Error('ENOENT');
      return file;
    });
    expect(src()).toBeNull();
    file = 'short';
    expect(src()).toBeNull();
    file = 'file-key-invented-0123456789\n';
    expect(src()?.toString()).toBe('file-key-invented-0123456789');
    file = 'another-key-invented-0123456789';
    expect(src()?.toString()).toBe('file-key-invented-0123456789');
    expect(new Set(paths)).toEqual(new Set(['/keys/worker.key']));
    expect(workerKeySource({}, (p) => (paths.push(p), 'x'.repeat(20)))()).not.toBeNull();
    expect(paths.at(-1)).toBe('/var/lib/hexactra-voice/worker.key');
  });

  it('refuses every signed request until the key exists, then accepts the console\'s', async () => {
    let key: Buffer | null = null;
    const w = createVoiceWorker({ media: new FakeMedia(), key: () => key, logger: new MemoryLogger() });
    await new Promise<void>((r) => w.server.listen(0, '127.0.0.1', () => r()));
    const port = (w.server.address() as { port: number }).port;
    const status = () => fetch(`http://127.0.0.1:${port}/status`, { headers: signWorkerRequestForTest('console-key-invented-0123456789', 'GET', '/status', '') }).then((r) => r.status);
    try {
      expect(await status()).toBe(401);
      key = Buffer.from('console-key-invented-0123456789');
      expect(await status()).toBe(200);
    } finally {
      await w.close();
    }
  });
});
