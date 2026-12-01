// The extension is current before a run's first action (E58.21, #1255).
//
// Google Chrome installs this extension by policy and fetches its updates on its own schedule (minutes after the browser starts). An
// update that arrives while the extension is busy (the native messaging port is always open) waits until the browser starts again, so
// a node kept running an old extension for a whole run after `hexactra agent update`.
//
// Right after the host agent starts a browser, before any request, it sends `{ "type": "check_update" }` when the extension is older
// than the released one. The extension asks Chrome to check now and answers `{ "type": "update_check", "result": { "status" },
// "version"? }`. An update that is (or becomes) available before the first request reloads the extension into it: nothing runs yet, so
// nothing is cut short. Once a request arrives, an update waits for the next browser start, as before.

/** How long after `check_update` an update may still reload the extension (the agent waits up to 60 s). */
export const UPDATE_RELOAD_WINDOW_MS = 90_000;

export interface UpdateRuntime {
  requestUpdateCheck(): Promise<{ status: string; version?: string } | undefined>;
  reload(): void;
  onUpdateAvailable: { addListener(cb: (details: { version?: string }) => void): void };
}

export interface UpdateCheckMessage {
  type: 'update_check';
  result: { status: string };
  version?: string;
}

let armedUntil = 0;
let pending: string | null = null;
let runtime: UpdateRuntime | null = null;

function rt(): UpdateRuntime {
  return runtime ?? (chrome.runtime as unknown as UpdateRuntime);
}

/** Register the update listener (once per service worker, at start). `r` is for tests. */
export function startUpdateWatch(r?: UpdateRuntime, now: () => number = Date.now): void {
  runtime = r ?? null;
  armedUntil = 0;
  pending = null;
  try {
    rt().onUpdateAvailable.addListener((details) => {
      pending = details?.version ?? 'unknown';
      if (now() < armedUntil) rt().reload();
    });
  } catch (e) {
    console.warn('Hexactra: cannot watch extension updates', e);
  }
}

/** A request arrived: from now on an update waits for the next browser start. */
export function disarmUpdate(): void {
  armedUntil = 0;
}

/** `check_update`: ask Chrome for an update now, and reload into one that is available before the first request. */
export async function checkUpdate(post: (m: UpdateCheckMessage) => void, now: () => number = Date.now): Promise<void> {
  armedUntil = now() + UPDATE_RELOAD_WINDOW_MS;
  if (pending) {
    post({ type: 'update_check', result: { status: 'update_available' }, version: pending });
    rt().reload();
    return;
  }
  let status = 'error';
  let version: string | undefined;
  try {
    const r = await rt().requestUpdateCheck();
    status = typeof r?.status === 'string' ? r.status : 'unknown';
    version = typeof r?.version === 'string' ? r.version : undefined;
  } catch {
    status = 'error';
  }
  post({ type: 'update_check', result: { status }, ...(version ? { version } : {}) });
}
