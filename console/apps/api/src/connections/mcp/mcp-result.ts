// What a tool's result becomes before a model reads it (E39.9, #606): text and structured content only, size-capped and marked truncated.
// Images, audio and binary resources are dropped with a note, unless the run keeps files (E57.21, `keepFiles`): then up to ten are handed
// to the host, which stores them in agent storage and gives the model a handle. Resource links are NOT followed (a link is a request to
// fetch something the owner did not ask for): with `keepFiles` each is listed as a line of text. Console tokens and the owner's other connections' tokens are redacted on the way in as they are on the way out.
import type { McpCallResult } from './mcp-client';
import { redactSecrets } from './mcp-redact';
import { sanitizeServerMessage } from './mcp-text';

/** A file a tool returned (E57.21): an image, an audio clip or an embedded resource's blob, base64 as the server sent it. */
export interface McpResultFile {
  kind: 'image' | 'audio' | 'resource';
  /** The type the server declared (the store looks at the bytes again). */
  mimeType: string;
  /** A name for it: the last part of a resource's address, or `image-1.png`. Text the server controls: the store sanitises it. */
  name: string;
  /** The content, base64. Never read by a model: the host stores it and the model reads a handle. */
  data: string;
}

export interface NormalizedResult {
  /** The text the model reads (without the untrusted-content wrapper): text blocks, or the structured content as JSON. */
  text: string;
  isError: boolean;
  /** The result was cut at the cap. */
  truncated: boolean;
  /** What was dropped: `3 images, 1 resource link`. Empty when nothing was. */
  dropped: string;
  /** With `keepFiles`: the files to store, at most that many (the rest are counted in `dropped`). Otherwise empty. */
  files: McpResultFile[];
  /** With `keepFiles`: each resource link as a line of text (`Resource link (not fetched): ...`): listed, never followed. Otherwise empty. */
  links: string[];
}

/** The most files kept from one result (E57.21). */
export const MCP_RESULT_MAX_FILES = 10;

const BASE64 = /^[A-Za-z0-9+/_-]*={0,2}$/;
const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'application/pdf': 'pdf',
  'application/json': 'json',
  'text/csv': 'csv',
  'text/plain': 'txt',
};

/** The last part of a resource's address, decoded, as a file name; null when there is none. Nothing is fetched. */
function nameFromUri(uri: unknown): string | null {
  if (typeof uri !== 'string') return null;
  const last = uri.split(/[?#]/)[0]!.split('/').filter(Boolean).at(-1) ?? '';
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    // An address that is not valid percent-encoding keeps its text.
  }
  return name && !/^[a-z][a-z0-9+.-]*:$/i.test(name) ? name.slice(0, 200) : null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * `maxChars` bounds the text. A result with text blocks keeps those (a server SHOULD also serialise structured content into one); one
 * with only structured content keeps that as JSON. `secrets` are exact values that must never come back to a model.
 */
export function normalizeResult(r: McpCallResult, maxChars: number, secrets: readonly string[] = [], opts: { keepFiles?: number } = {}): NormalizedResult {
  const texts: string[] = [];
  const counts = { image: 0, audio: 0, link: 0, blob: 0, other: 0 };
  const files: McpResultFile[] = [];
  const links: string[] = [];
  const keep = opts.keepFiles ?? 0;
  // A binary block is kept as a file (E57.21) while there is room; otherwise it is counted as dropped, as before.
  const take = (kind: McpResultFile['kind'], data: unknown, mimeType: unknown, name: string | null): boolean => {
    if (files.length >= keep || typeof data !== 'string' || data.length === 0 || !BASE64.test(data)) return false;
    const type = typeof mimeType === 'string' && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(mimeType) ? mimeType.toLowerCase() : 'application/octet-stream';
    files.push({ kind, mimeType: type, name: name ?? `${kind}-${files.length + 1}.${EXTENSIONS[type] ?? 'bin'}`, data });
    return true;
  };
  for (const block of r.content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    else if (block.type === 'image') counts.image += take('image', block.data, block.mimeType, null) ? 0 : 1;
    else if (block.type === 'audio') counts.audio += take('audio', block.data, block.mimeType, null) ? 0 : 1;
    else if (block.type === 'resource_link') {
      counts.link += 1;
      // Listed as text, never fetched: an MCP server never makes this console request an address.
      if (keep > 0 && typeof block.uri === 'string') links.push(`Resource link (not fetched): ${typeof block.name === 'string' && block.name ? `"${block.name.slice(0, 120).replace(/"/g, "'")}" ` : ''}${block.uri.slice(0, 500)}`);
    } else if (block.type === 'resource' && isRecord(block.resource)) {
      if (typeof block.resource.text === 'string') texts.push(block.resource.text);
      else counts.blob += take('resource', block.resource.blob, block.resource.mimeType, nameFromUri(block.resource.uri)) ? 0 : 1;
    } else counts.other += 1;
  }
  let text = texts.join('\n');
  if (!text && r.structuredContent !== undefined) {
    try {
      text = JSON.stringify(r.structuredContent);
    } catch {
      text = '';
    }
  }
  text = redactSecrets(text, secrets);
  const truncated = text.length > maxChars;
  if (truncated) text = text.slice(0, maxChars);
  const parts = [
    counts.image ? `${counts.image} image${counts.image === 1 ? '' : 's'}` : '',
    counts.audio ? `${counts.audio} audio clip${counts.audio === 1 ? '' : 's'}` : '',
    counts.link ? `${counts.link} resource link${counts.link === 1 ? '' : 's'} (not followed)` : '',
    counts.blob ? `${counts.blob} binary resource${counts.blob === 1 ? '' : 's'}` : '',
    counts.other ? `${counts.other} other item${counts.other === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return { text, isError: r.isError, truncated, dropped: parts.join(', '), files, links: links.map((l) => redactSecrets(sanitizeServerMessage(l), secrets)) };
}

/** An error the server reported, as the short plain sentence the model reads. */
export const serverErrorText = (message: string | undefined): string => (message ? sanitizeServerMessage(message) : '');
