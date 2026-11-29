// The object key and the handle of an agent file (E57.2, #1135). The key is `agent-files/<userId>/<id>`: ids only, never the
// file's name. Built with `buildObjectKey`, never by hand. The handle is what a model and a person name the file by.
import { buildObjectKey } from '@marinoscar/platform-api/storage';

/** The id of the registered storage prefix (`agent-files/`, src/platform/storage/storage-prefixes.ts). */
export const AGENT_FILES_PREFIX_ID = 'agent-files';

/** `agent-files/<userId>/<id>`. */
export function agentFileKey(userId: string, id: string): string {
  return buildObjectKey(AGENT_FILES_PREFIX_ID, { userId }, id);
}

export const FILE_HANDLE_PREFIX = 'file_';
/** Hex digits of the id a handle carries. */
export const FILE_HANDLE_DIGITS = 10;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDLE = new RegExp(`^${FILE_HANDLE_PREFIX}[0-9a-f]{${FILE_HANDLE_DIGITS}}$`);

/** The handle of the file with this id: `file_` and the id's first ten hex digits. Unique per owner (the table enforces it). */
export function fileHandle(id: string): string {
  return `${FILE_HANDLE_PREFIX}${id.replace(/-/g, '').slice(0, FILE_HANDLE_DIGITS).toLowerCase()}`;
}

/** How a caller named a file: by id, by handle, or by nothing we know (null). Never throws. */
export function parseFileRef(ref: unknown): { id: string } | { handle: string } | null {
  if (typeof ref !== 'string') return null;
  const text = ref.trim();
  if (UUID.test(text)) return { id: text.toLowerCase() };
  const handle = text.toLowerCase();
  return HANDLE.test(handle) ? { handle } : null;
}
