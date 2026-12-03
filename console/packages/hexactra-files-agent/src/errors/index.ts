// The closed list of codes a file tool can end on, and the fixed sentence of each (E57.12, #1146). A port throws `FileToolError` with a code;
// the tool answers the code's sentence, so no page, provider or node text ever reaches the model or a step.
//
// EXTENSION POINT. A new domain (uploads, reading, connections) adds its own table file `errors/<domain>.ts` and ONE line in each of the two
// marked places below. The code type and `FILE_TOOL_ERROR_CODES` grow by themselves, and `test/errors.spec.ts` checks every code has a
// sentence. Two tables must not share a code (the test fails).
import { DOWNLOAD_SENTENCES } from './download';
import { GENERAL_SENTENCES } from './general';
import { STORE_SENTENCES } from './store';
import { UPLOAD_SENTENCES } from './upload';

import { READ_SENTENCES } from './read';

import { CONNECTION_FILE_SENTENCES } from './connection';

import { SAVE_SENTENCES } from './save';

import { VIEW_SENTENCES } from './view';

import { DOCUMENT_SENTENCES } from './document';

/** Every table, by domain. Order: the order a new table was added in; it changes nothing the model reads. */
export const FILE_ERROR_TABLES = {
  store: STORE_SENTENCES,
  download: DOWNLOAD_SENTENCES,
  general: GENERAL_SENTENCES,
  upload: UPLOAD_SENTENCES,

  read: READ_SENTENCES,

  connection: CONNECTION_FILE_SENTENCES,

  save: SAVE_SENTENCES,

  view: VIEW_SENTENCES,

  document: DOCUMENT_SENTENCES,
} as const;

type Tables = typeof FILE_ERROR_TABLES;
type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never;
type Merged = UnionToIntersection<Tables[keyof Tables]>;

export type FileToolErrorCode = keyof Merged;

/** Code to sentence, over every table. */
export const FILE_ERROR_SENTENCES: Readonly<Record<FileToolErrorCode, string>> = Object.freeze(Object.assign({}, ...Object.values(FILE_ERROR_TABLES)) as Record<FileToolErrorCode, string>);

export const FILE_TOOL_ERROR_CODES: readonly FileToolErrorCode[] = Object.freeze(Object.keys(FILE_ERROR_SENTENCES) as FileToolErrorCode[]);

export const isFileToolErrorCode = (code: unknown): code is FileToolErrorCode => typeof code === 'string' && Object.prototype.hasOwnProperty.call(FILE_ERROR_SENTENCES, code);

/** What a port throws. The message is the code itself, on purpose: there is no other text to leak. */
export class FileToolError extends Error {
  readonly code: FileToolErrorCode;
  constructor(code: FileToolErrorCode) {
    super(code);
    this.name = 'FileToolError';
    this.code = code;
  }
}

export function isFileToolError(e: unknown): e is FileToolError {
  return e instanceof FileToolError || (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'FileToolError' && isFileToolErrorCode((e as { code?: unknown }).code));
}

/** The sentence the model reads for a code. An unknown code reads as `UNAVAILABLE`: never the code's own text. */
export function fileErrorText(code: string): string {
  return isFileToolErrorCode(code) ? FILE_ERROR_SENTENCES[code] : FILE_ERROR_SENTENCES.UNAVAILABLE;
}

/** The code of anything a port threw: its own when it is a `FileToolError`, else `UNAVAILABLE`. The error's text is never read. */
export const fileErrorCode = (e: unknown): FileToolErrorCode => (isFileToolError(e) ? e.code : 'UNAVAILABLE');
