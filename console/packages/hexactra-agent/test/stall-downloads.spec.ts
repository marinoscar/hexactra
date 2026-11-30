// A download that makes progress is progress (E57.12, #1146): `wait_for_download` is a read whose result (a digest of the downloads' state)
// enters its fingerprint, so waiting on a file that is arriving never looks like going round in circles, and waiting on one that does not
// move still stalls.
import { newStallState, observeAction, observePage, OBSERVATION_TYPES, type StallThresholds } from '../src/stall';

const TH: StallThresholds = { maxConsecutiveFailures: 5, maxRepeatedAction: 3, noProgressActions: 4 };
const wait = (contentHash: string) => ({ type: 'wait_for_download', args: { timeout_seconds: null }, ok: true, contentHash });

describe('stall detection and downloads', () => {
  it('the file reads are observations', () => {
    for (const t of ['wait_for_download', 'files_list', 'file_info', 'file_read', 'file_view']) expect(OBSERVATION_TYPES.has(t)).toBe(true);
    for (const t of ['download_url', 'file_delete', 'click']) expect(OBSERVATION_TYPES.has(t)).toBe(false);
  });

  it('waits that each see more bytes never signal, however many there are', () => {
    const state = newStallState();
    for (let i = 0; i < 20; i++) {
      const v = observeAction(state, TH, wait(`bytes-${i}`));
      expect(v.signal).toBeNull();
      expect(v.progressing).toBe(true);
      expect(state.sinceProgress).toBe(0);
    }
    expect(state.counts).toEqual([]);
  });

  it('with the page measured, a round in which a download moved resets the no-progress count', () => {
    const state = newStallState();
    const page = { url: 'https://a.example.test/', title: 'A', view: 'v1', stable: 's1' };
    observePage(state, TH, page);
    for (let i = 0; i < 3; i++) observeAction(state, TH, { type: 'click', args: { selector: `#b${i}` }, ok: true });
    expect(state.sinceProgress).toBe(3);
    observeAction(state, TH, wait('bytes-1'));
    expect(state.sinceProgress).toBe(0);
    expect(observePage(state, TH, page)).toBeNull();
  });

  it('waits on a download that does not move repeat, and signal', () => {
    const state = newStallState();
    expect(observeAction(state, TH, wait('same')).signal).toBeNull();
    expect(observeAction(state, TH, wait('same')).signal).toBeNull();
    expect(observeAction(state, TH, wait('same')).signal).toEqual({ kind: 'repeat', reason: 'repeated wait_for_download 3 times' });
  });
});
