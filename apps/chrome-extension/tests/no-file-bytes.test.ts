// Architecture rules of agent files in the extension (E57.24, #1158; epic E57 #1133, design rules "A file is never executed or opened" and
// "Bytes travel by handle, never through the extension"):
//   - the extension never opens, shows or accepts a dangerous download on Chrome's behalf (`chrome.downloads.open`, `.show`,
//     `.acceptDanger`): a file is never run or opened on the node, and a file Chrome flags stays blocked (`blocked_dangerous`);
//   - the download and upload code never reads a file's content (no `FileReader`, no `file:` fetch, no reading a blob): the host agent moves
//     bytes; the extension only controls Chrome and hands it a path the agent built.
// The rule is a function over (file, source), so this file also proves that it FIRES.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve(__dirname, '../src');
/** The files that touch downloads and uploads: the content rule applies to these. */
const FILE_CODE = /^(downloads|upload|print-pdf|session-tabs|file-name)\.ts$/;

export function violations(file: string, source: string): string[] {
  const out: string[] = [];
  const fail = (why: string) => out.push(`${file}: ${why}`);
  if (/\b(?:chrome\.downloads|downloads\(\)|api\(\)\??)\.(open|show|showDefaultFolder|acceptDanger)\s*\(/.test(source)) fail('the extension never opens, shows or accepts a downloaded file');
  if (FILE_CODE.test(file)) {
    if (/\bnew\s+FileReader\b|\breadAs(ArrayBuffer|Text|DataURL|BinaryString)\s*\(/.test(source)) fail('the file code never reads a file');
    if (/\bfetch\s*\(\s*[`'"]file:/.test(source)) fail('the file code never fetches a file: address');
    if (/\.(arrayBuffer|text|bytes)\s*\(\s*\)/.test(source) && /\b(Blob|File|Response)\b/.test(source)) fail('the file code never reads a blob or a response body');
  }
  return out;
}

describe('agent files in the extension', () => {
  it('holds in every source file', () => {
    const files = readdirSync(SRC).filter((f) => f.endsWith('.ts'));
    expect(files).toEqual(expect.arrayContaining(['downloads.ts', 'upload.ts']));
    expect(files.flatMap((f) => violations(f, readFileSync(join(SRC, f), 'utf8')))).toEqual([]);
  });

  it('fails when a download is opened or accepted, or the file code reads a file', () => {
    expect(violations('downloads.ts', 'await chrome.downloads.open(id);')).toHaveLength(1);
    expect(violations('remote.ts', 'await api()?.acceptDanger(id);')).toHaveLength(1);
    expect(violations('downloads.ts', 'chrome.downloads.show(7)')).toHaveLength(1);
    expect(violations('upload.ts', 'const r = new FileReader(); r.readAsArrayBuffer(f);')).toHaveLength(1);
    expect(violations('upload.ts', "const res = await fetch('file:///tmp/x');")).toHaveLength(1);
    expect(violations('downloads.ts', 'const b = new Blob([x]); await b.arrayBuffer();')).toHaveLength(1);
    expect(violations('downloads.ts', 'await api()?.removeFile(id); await api()?.erase({ id });')).toEqual([]);
    // The content rule is for the file code only: the side panel may read what a person attaches to their own chat.
    expect(violations('sidepanel.ts', 'const r = new FileReader();')).toEqual([]);
  });
});
