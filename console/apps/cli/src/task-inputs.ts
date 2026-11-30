// `hexactra tasks run --input` (E36.6, #552): the values of a task's
// `{{parameters}}`, from flags and, at a terminal, a prompt per missing value.
// A sensitive parameter is never read here: it is asked for in the signed-in
// console when the run starts.
import { isFileValue, matchInputKey } from '@app/shared/task-params';

/** A task parameter as `GET /tasks` returns it (the fields the CLI reads). */
export interface CliTaskParameter {
  key: string;
  label: string;
  type: string;
  required: boolean;
  options?: string[];
  help?: string;
  default?: unknown;
  sensitive?: boolean;
}

/** commander's collector for a repeatable `--input name=value`. */
export function collectInput(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/** `["amount=25", "Phone Number=555"]` as `{ amount: "25", "Phone Number": "555" }`; a flag without `=` is an error. */
export function parseInputFlags(flags: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of flags ?? []) {
    const i = f.indexOf('=');
    if (i <= 0) throw new Error(`--input takes name=value, not "${f}"`);
    out[f.slice(0, i).trim()] = f.slice(i + 1);
  }
  return out;
}

/** The required parameters with no value given, no default and not sensitive: what a terminal can ask for. */
export function missingParameters(params: readonly CliTaskParameter[], given: Record<string, string>): CliTaskParameter[] {
  const keys = new Set(Object.keys(given).map((name) => matchInputKey(params, name) ?? name));
  return params.filter((p) => p.required && !p.sensitive && !p.default && !keys.has(p.key));
}

/** The prompt line for one parameter: its label, type, options and help. */
export function promptFor(p: CliTaskParameter): string {
  const kind = p.type === 'choice' && p.options?.length ? `one of ${p.options.join(', ')}` : p.type === 'money' ? 'amount' : p.type === 'file' ? 'file: a path to upload, or a handle from `hexactra files ls`' : p.type;
  return `${p.label} (${kind})${p.help ? ` – ${p.help}` : ''}: `;
}

/** Ask for each missing value at a terminal (stderr, so stdout stays clean for --json). Empty answers are left out. */
export async function promptMissing(missing: readonly CliTaskParameter[], ask?: (q: string) => Promise<string>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!missing.length) return out;
  let close: (() => void) | null = null;
  let question = ask;
  if (!question) {
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    close = () => rl.close();
    question = (q) => rl.question(q);
  }
  try {
    for (const p of missing) {
      const v = (await question(promptFor(p))).trim();
      // A file typed at the prompt is a path unless it is a handle or an id: it is uploaded like `name=@path`.
      if (v) out[p.key] = p.type === 'file' && !v.startsWith('@') && !isFileValue(v) ? `@${v}` : v;
    }
  } finally {
    close?.();
  }
  return out;
}

/**
 * The values of the task's `file` parameters, ready to send (E57.6, #1140): `name=@path` uploads the file at `path` to agent storage
 * first (`upload`, which answers the stored file) and sends its id; a handle (`file_` and ten characters) or an id is sent as it is.
 * Anything else is an error here, before any run starts. A value of another parameter is never touched: `@name` stays text.
 */
export async function resolveFileInputs(
  params: readonly CliTaskParameter[],
  inputs: Record<string, string>,
  upload: (path: string) => Promise<{ id: string; handle: string; name: string }>,
  note: (line: string) => void = () => undefined,
): Promise<Record<string, string>> {
  const out = { ...inputs };
  for (const [name, value] of Object.entries(inputs)) {
    const key = matchInputKey(params, name);
    const p = key ? params.find((x) => x.key === key) : undefined;
    if (p?.type !== 'file') continue;
    const v = value.trim();
    if (v.startsWith('@')) {
      const path = v.slice(1);
      if (!path) throw new Error(`${p.label}: give a path after @, as in ${name}=@./invoice.pdf`);
      const file = await upload(path);
      note(`uploaded ${file.name} as ${file.handle}`);
      out[name] = file.id;
    } else if (!isFileValue(v)) {
      throw new Error(`${p.label} is a file: pass ${name}=@<path> to upload one, or a handle from \`hexactra files ls\``);
    }
  }
  return out;
}

/** `--file <path|handle>` (repeatable): each path is uploaded first; each handle or id is sent as it is. The `fileIds` of a run start. */
export async function resolveFileFlags(flags: readonly string[] | undefined, upload: (path: string) => Promise<{ id: string; handle: string; name: string }>, note: (line: string) => void = () => undefined): Promise<string[]> {
  const out: string[] = [];
  for (const raw of flags ?? []) {
    const v = raw.trim();
    if (!v) continue;
    if (isFileValue(v)) out.push(v);
    else {
      const file = await upload(v.startsWith('@') ? v.slice(1) : v);
      note(`uploaded ${file.name} as ${file.handle}`);
      out.push(file.id);
    }
  }
  return out;
}
