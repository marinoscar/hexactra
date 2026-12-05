import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { consoleApi } from './console-api.js';

// =============================================================================
// Keep apps/android/version.properties ahead of the server before a release
// =============================================================================
//
// `android release` bumps the local file, builds for minutes, and only then
// uploads: a server that already holds a higher versionCode (a release made from
// another checkout or machine, or never committed) answers 409 after all of that,
// and the next try bumps by one again and may hit the same wall. Before the
// platform's bump runs, raise the local file to the server's newest release, so
// the bump lands above everything published.
// =============================================================================

export interface PublishedRelease {
  versionName: string;
  versionCode: number;
}

const VERSION_FILE = join('apps', 'android', 'version.properties');

function semverParts(name: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(name);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** Whether `a` is a higher x.y.z than `b` (false when either is not x.y.z). */
export function semverGreater(a: string, b: string): boolean {
  const left = semverParts(a);
  const right = semverParts(b);
  if (!left || !right) return false;
  for (let i = 0; i < 3; i += 1) if (left[i]! !== right[i]!) return left[i]! > right[i]!;
  return false;
}

async function listPublished(): Promise<PublishedRelease[]> {
  const result = await consoleApi().get<unknown>('/admin/android-app/releases');
  const list = Array.isArray(result) ? result : (result as { data?: unknown } | null)?.data;
  return (Array.isArray(list) ? list : []).filter(
    (item): item is PublishedRelease => typeof (item as PublishedRelease)?.versionCode === 'number' && typeof (item as PublishedRelease)?.versionName === 'string',
  );
}

/**
 * Raise version.properties to the newest published release when it is behind.
 * Returns the line to show, or `undefined` when nothing changed or the server
 * could not be asked (the upload will say so itself, as it always did).
 */
export async function syncVersionWithServer(
  root: string,
  deps: { list?: (() => Promise<PublishedRelease[]>) | undefined } = {},
): Promise<string | undefined> {
  const file = join(root, VERSION_FILE);
  let text: string;
  let published: PublishedRelease[];
  try {
    text = readFileSync(file, 'utf8');
    published = await (deps.list ?? listPublished)();
  } catch {
    return undefined;
  }
  const localName = /^versionName\s*=\s*(.+?)\s*$/m.exec(text)?.[1];
  const localCode = Number(/^versionCode\s*=\s*(\d+)\s*$/m.exec(text)?.[1]);
  if (localName === undefined || !Number.isInteger(localCode) || published.length === 0) return undefined;

  const newest = published.reduce((best, release) => (release.versionCode > best.versionCode ? release : best));
  if (newest.versionCode <= localCode) return undefined;

  const name = semverGreater(newest.versionName, localName) ? newest.versionName : localName;
  const next = text
    .replace(/^versionName\s*=.*$/m, `versionName=${name}`)
    .replace(/^versionCode\s*=.*$/m, `versionCode=${newest.versionCode}`);
  writeFileSync(file, next);
  return `The server already has ${newest.versionName} (${newest.versionCode}), ahead of this checkout's ${localName} (${localCode}): continuing from ${name} (${newest.versionCode}).`;
}
