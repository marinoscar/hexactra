import { describe, expect, it, vi } from 'vitest';
import { UPDATE_RELOAD_WINDOW_MS, checkUpdate, disarmUpdate, startUpdateWatch, type UpdateRuntime } from '../src/update-check';

function fakeRuntime(answer: { status: string; version?: string } | Error) {
  let listener: ((d: { version?: string }) => void) | null = null;
  const r = {
    requestUpdateCheck: vi.fn(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    }),
    reload: vi.fn(),
    onUpdateAvailable: { addListener: (cb: (d: { version?: string }) => void) => (listener = cb) },
  };
  return { r: r as UpdateRuntime & typeof r, fire: (version: string) => listener?.({ version }) };
}

describe('extension update at a browser start (#1255)', () => {
  it('asks Chrome now and reloads into an update that arrives before the first request', async () => {
    const { r, fire } = fakeRuntime({ status: 'update_available', version: '0.2.0.210' });
    let t = 1_000;
    startUpdateWatch(r, () => t);
    const post = vi.fn();
    await checkUpdate(post, () => t);
    expect(post).toHaveBeenCalledWith({ type: 'update_check', result: { status: 'update_available' }, version: '0.2.0.210' });
    expect(r.reload).not.toHaveBeenCalled();
    t += 5_000;
    fire('0.2.0.210');
    expect(r.reload).toHaveBeenCalledTimes(1);
  });

  it('an update after the first request, or after the window, waits for the next start', async () => {
    const { r, fire } = fakeRuntime({ status: 'update_available', version: '0.2.0.210' });
    let t = 1_000;
    startUpdateWatch(r, () => t);
    await checkUpdate(vi.fn(), () => t);
    disarmUpdate();
    fire('0.2.0.210');
    expect(r.reload).not.toHaveBeenCalled();

    const late = fakeRuntime({ status: 'update_available' });
    startUpdateWatch(late.r, () => t);
    await checkUpdate(vi.fn(), () => t);
    t += UPDATE_RELOAD_WINDOW_MS + 1;
    late.fire('0.2.0.210');
    expect(late.r.reload).not.toHaveBeenCalled();
  });

  it('never reloads on its own: no check_update, no reload', () => {
    const { r, fire } = fakeRuntime({ status: 'no_update' });
    startUpdateWatch(r, () => 1_000);
    fire('0.2.0.210');
    expect(r.reload).not.toHaveBeenCalled();
  });

  it('an update Chrome already holds reloads at once; an error is reported, not thrown', async () => {
    const held = fakeRuntime({ status: 'no_update' });
    startUpdateWatch(held.r, () => 1_000);
    held.fire('0.2.0.210');
    const post = vi.fn();
    await checkUpdate(post, () => 2_000);
    expect(held.r.reload).toHaveBeenCalledTimes(1);
    expect(held.r.requestUpdateCheck).not.toHaveBeenCalled();
    expect(post.mock.calls[0]![0]).toMatchObject({ result: { status: 'update_available' }, version: '0.2.0.210' });

    const broken = fakeRuntime(new Error('throttled'));
    startUpdateWatch(broken.r, () => 1_000);
    const p2 = vi.fn();
    await checkUpdate(p2, () => 1_000);
    expect(p2).toHaveBeenCalledWith({ type: 'update_check', result: { status: 'error' } });
    expect(broken.r.reload).not.toHaveBeenCalled();
  });
});
