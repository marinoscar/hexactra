// Where the bytes of agent files are kept (E57.2, #1135): a three-method port over the platform's `StorageProvider`, the same
// slice run screenshots use. Streams only. `RunArtifactStore` (src/tasks/tasks.module.ts) is NOT used: it buffers whole objects
// and guesses a picture type from the key.
import type { Readable } from 'node:stream';

import type { Provider } from '@nestjs/common';

export interface AgentFileObjects {
  /** Stores `body` under `key` as it arrives, never holding the whole of it. Rejects when the stream errors, and then keeps nothing of it. */
  put(key: string, body: Readable, contentType: string): Promise<void>;
  /** The object's bytes as a stream. Rejects when there is no such object. */
  get(key: string): Promise<Readable>;
  /** Deletes the object; an object that is already gone is deleted. */
  delete(key: string): Promise<void>;
}

/** The port's token. Not provided when the storage slice is off: the store then answers `STORAGE_UNAVAILABLE`. */
export const AGENT_FILE_OBJECTS = Symbol.for('hexactra.agent-files.objects');

/**
 * The port over a platform storage provider. `upload` streams: the S3 driver sends the body as a multipart upload in parts
 * of the configured part size, so memory stays bounded for a file of any length, and aborts the upload when the stream errors.
 */
export function storageProviderObjects(provider: import('@marinoscar/platform-api/storage').StorageProvider): AgentFileObjects {
  return {
    put: async (key, body, contentType) => {
      await provider.upload(key, body, { mimeType: contentType });
    },
    get: (key) => provider.download(key),
    delete: (key) => provider.delete(key),
  };
}

/** The provider and imports for a module, or nothing while the storage slice is off. */
export function agentFileObjectsProvider(storageOn: boolean): { imports: unknown[]; providers: Provider[] } {
  if (!storageOn) return { imports: [], providers: [] };
  const storage = require('@marinoscar/platform-api/storage') as typeof import('@marinoscar/platform-api/storage');
  return {
    imports: [storage.StorageProvidersModule],
    providers: [{ provide: AGENT_FILE_OBJECTS, useFactory: storageProviderObjects, inject: [storage.STORAGE_PROVIDER] }],
  };
}
