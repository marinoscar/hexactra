// The name of a body `web_fetch` keeps as a file (E57.22, #1156): what the server's `Content-Disposition` says, else the last part of the
// path, else `download`. It is third-party text and only a suggestion: the file store sanitises it (`sanitiseFileName`: the last path
// segment, no control or invisible characters, a bounded length) before it is stored or shown, and the type is sniffed from the bytes,
// never taken from the name.

/** The longest raw name passed on. */
export const SAVE_NAME_MAX = 512;
export const SAVE_NAME_DEFAULT = 'download';

const clip = (name: string): string => name.trim().slice(0, SAVE_NAME_MAX);

function percentDecoded(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

/** The file name of a `Content-Disposition` header: `filename*` (RFC 5987, UTF-8 only) before `filename`. Null: none. */
export function dispositionName(header: string | undefined): string | null {
  if (!header || header.length > 4096) return null;
  const extended = /(?:^|;)\s*filename\*\s*=\s*([^;]+)/i.exec(header)?.[1]?.trim();
  if (extended) {
    const m = /^utf-8'[^']*'(.*)$/i.exec(extended.replace(/^"(.*)"$/, '$1'));
    const name = m ? percentDecoded(m[1]!) : null;
    if (name && clip(name)) return clip(name);
  }
  const quoted = /(?:^|;)\s*filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(header)?.[1];
  if (quoted !== undefined && clip(quoted.replace(/\\(.)/g, '$1'))) return clip(quoted.replace(/\\(.)/g, '$1'));
  const token = /(?:^|;)\s*filename\s*=\s*([^;"\s]+)/i.exec(header)?.[1];
  return token && clip(token) ? clip(token) : null;
}

/** The last non-empty part of an address's path, percent-decoded. Null: none (`https://host/`). */
export function pathName(url: string): string | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const last = path.split('/').filter((p) => p !== '').pop();
  if (!last) return null;
  const name = clip(percentDecoded(last) ?? last);
  return name || null;
}

/** The name to suggest for the body of `url`. */
export function saveName(disposition: string | undefined, url: string): string {
  return dispositionName(disposition) ?? pathName(url) ?? SAVE_NAME_DEFAULT;
}

/** The length a `Content-Length` header announces; null when absent or not a whole number. */
export function announcedSize(header: string | undefined): number | null {
  if (!header || !/^\d{1,15}$/.test(header.trim())) return null;
  return Number(header.trim());
}
