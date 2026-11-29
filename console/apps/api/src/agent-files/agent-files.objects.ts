// Where the bytes of agent files are kept (E57.2, #1135): a three-method port over the platform's `StorageProvider`, the same
// slice run screenshots use. Streams only. `RunArtifactStore` (src/tasks/tasks.module.ts) is NOT used: it buffers whole objects
// and guesses a picture type from the key.
import type { Readable } from 'node:stream';

import { Logger, type Provider } from '@nestjs/common';

export interface AgentFileObjects {
  /** Stores `body` under `key` as it arrives, never holding the whole of it. Rejects when the stream errors, and then keeps nothing of it. */
  put(key: string, body: Readable, contentType: string): Promise<void>;
  /** The object's bytes as a stream. Rejects when there is no such object. */
  get(key: string): Promise<Readable>;
  /** Deletes the object; an object that is already gone is deleted. */
  delete(key: string): Promise<void>;
  /**
   * Deletes many objects in as few calls as the storage allows, and returns the keys that could NOT be deleted. Never throws.
   * Absent on a port that only deletes one at a time (the retention job then calls `delete` per key).
   */
  deleteMany?(keys: readonly string[]): Promise<string[]>;
  /**
   * Every object key under `prefix` (E57.3, #1136: the orphan sweep and a removed user's files). Absent, or rejecting, when the
   * storage in force cannot list: the caller then skips its sweep.
   */
  list?(prefix: string): AsyncIterable<string>;
}

/** The port's token. Not provided when the storage slice is off: the store then answers `STORAGE_UNAVAILABLE`. */
export const AGENT_FILE_OBJECTS = Symbol.for('hexactra.agent-files.objects');

/**
 * The port over a platform storage provider. `upload` streams: the S3 driver sends the body as a multipart upload in parts
 * of the configured part size, so memory stays bounded for a file of any length, and aborts the upload when the stream errors.
 */
export function storageProviderObjects(
  provider: import('@marinoscar/platform-api/storage').StorageProvider,
  config?: import('@marinoscar/platform-api/storage').StorageConfigService,
): AgentFileObjects {
  const storage = require('@marinoscar/platform-api/storage') as typeof import('@marinoscar/platform-api/storage');
  return {
    put: async (key, body, contentType) => {
      await provider.upload(key, body, { mimeType: contentType });
    },
    get: (key) => provider.download(key),
    delete: (key) => provider.delete(key),
    deleteMany: async (keys) => {
      try {
        return (await storage.deleteStorageKeys(provider, keys)).failed.map((f) => f.key);
      } catch {
        // The request itself failed: nothing is known to be gone.
        return [...new Set(keys)];
      }
    },
    ...(config
      ? {
          // The active driver's own listing, as `npm run storage:purge` uses it. The configuration is read per call, so a change
          // of storage takes effect without a restart; its secrets stay in this closure for the length of one listing.
          list: async function* (prefix: string): AsyncGenerator<string> {
            const active = await config.resolveActiveConfig();
            if (!active) throw new Error('storage is not configured');
            const driver = storage.getStorageDriver(active.provider);
            if (!driver?.listKeys) throw new Error('the storage driver cannot list keys');
            const ctx = { settings: active.settings, secret: async (name: string) => active.secrets[name] ?? null, logger: new Logger('AgentFileObjects'), partSize: storage.DEFAULT_STORAGE_PART_SIZE_BYTES };
            yield* driver.listKeys(ctx as never, prefix);
          },
        }
      : {}),
  };
}

/** The provider and imports for a module, or nothing while the storage slice is off. */
export function agentFileObjectsProvider(storageOn: boolean): { imports: unknown[]; providers: Provider[] } {
  if (!storageOn) return { imports: [], providers: [] };
  const storage = require('@marinoscar/platform-api/storage') as typeof import('@marinoscar/platform-api/storage');
  return {
    imports: [storage.StorageProvidersModule],
    providers: [{ provide: AGENT_FILE_OBJECTS, useFactory: storageProviderObjects, inject: [storage.STORAGE_PROVIDER, { token: storage.StorageConfigService, optional: true }] }],
  };
}
