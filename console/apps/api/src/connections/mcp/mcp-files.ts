// Which arguments of an added tool take a file's content (E57.21, #1155), read from the tool's own stored JSON schema and nothing else.
//
// A field takes a file when its schema says the string IS bytes: `contentEncoding: "base64"` (JSON Schema 2019-09 and later) or
// `format: "byte"` (OpenAPI's spelling). A field is never taken for a file because of its name or its description: a field called
// `file` that is an ordinary string gets the handle as plain text. Fields are looked for in the top-level object and in nested objects
// (an embedded resource's `blob`), at most four levels deep; not in arrays.
//
// Only a `write` tool (the OWNER marked it) is ever given a file: sending the owner's file to a third party asks, as any write does.
const MAX_DEPTH = 4;

type Schema = Record<string, unknown>;
const isRecord = (v: unknown): v is Schema => v !== null && typeof v === 'object' && !Array.isArray(v);

const isBytes = (s: Schema): boolean => {
  const type = s.type;
  const stringy = type === undefined || type === 'string' || (Array.isArray(type) && type.includes('string'));
  return stringy && ((typeof s.contentEncoding === 'string' && s.contentEncoding.toLowerCase() === 'base64') || s.format === 'byte');
};

/** The paths (`['attachment']`, `['resource', 'blob']`) of the fields of `schema` that take a file's content, in schema order. */
export function fileFields(schema: Record<string, unknown>): string[][] {
  const out: string[][] = [];
  const walk = (s: unknown, path: string[]): void => {
    if (!isRecord(s) || path.length > MAX_DEPTH) return;
    if (path.length > 0 && isBytes(s)) {
      out.push(path);
      return;
    }
    if (!isRecord(s.properties)) return;
    for (const [key, sub] of Object.entries(s.properties).slice(0, 200)) walk(sub, [...path, key]);
  };
  walk(schema, []);
  return out.slice(0, 20);
}

/** The value at `path` of `args`, or undefined. */
export function valueAt(args: Record<string, unknown>, path: readonly string[]): unknown {
  let v: unknown = args;
  for (const key of path) {
    if (!isRecord(v) || !Object.prototype.hasOwnProperty.call(v, key)) return undefined;
    v = v[key];
  }
  return v;
}

/** A copy of `args` with `value` at `path` (the path exists: it was read with `valueAt`). */
export function withValueAt(args: Record<string, unknown>, path: readonly string[], value: unknown): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) return args;
  const current = args[head];
  return { ...args, [head]: rest.length === 0 ? value : withValueAt(isRecord(current) ? current : {}, rest, value) };
}

/** A field's path as the owner and the model read it: `resource.blob`. */
export const fieldName = (path: readonly string[]): string => path.join('.');
