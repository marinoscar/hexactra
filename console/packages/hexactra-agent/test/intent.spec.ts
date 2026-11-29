// Which fabric actions change the page or the machine (intent.ts): after an approved confirmation each of them is intent-recorded.
import { mutatingAction } from '../src/intent';

describe('mutating fabric actions', () => {
  it('an upload changes the page: many sites send the file the moment it is chosen (E57.15)', () => {
    expect(mutatingAction('upload_file')).toBe(true);
  });

  it('acting on the page or the desktop mutates; reading does not', () => {
    for (const type of ['click', 'click_at', 'type', 'type_keys', 'key', 'press', 'evaluate', 'drag', 'type_secret', 'desktop_click', 'desktop_type', 'desktop_key', 'desktop_drag']) {
      expect(mutatingAction(type)).toBe(true);
    }
    for (const type of ['screenshot', 'text', 'elements', 'inspect', 'tabs', 'wait_for', 'navigate', 'record_start']) {
      expect(mutatingAction(type)).toBe(false);
    }
  });
});
