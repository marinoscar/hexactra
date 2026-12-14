// The browser toolset's tools and gates, each alone, against a fake context and a fake browser (E38.5, #586): no database, no fabric, no loop.
import { GatePipeline } from '@marinoscar/hexactra-agent';
import { executeTool } from '@marinoscar/hexactra-agent/engine';
import { fakeBrowserRun } from '../src/testing';
import { browserTools } from '../src/tools';
import { finish } from '../src/tools/finish';
import { navigate, newTab } from '../src/tools/navigate';
import { click } from '../src/tools/click';
import { look } from '../src/tools/look';
import { saveScreenshot } from '../src/tools/save-screenshot';
import { requestHuman } from '../src/tools/request-human';
import { answerLine } from '../src/request-human-spec';
import { typeHandoffSecret } from '../src/tools/type-secret';
import { observeElements } from '../src/tools/observe';
import { pressKey, typeText } from '../src/tools/type';
import { digestScript } from '../src/page';
import { goalAsksForBrowser } from '../src/account-hosts';
import { inputMethodNote } from '../src/act';

type Run = ReturnType<typeof fakeBrowserRun>;
const call = (run: Run, tool: unknown, args: unknown) => executeTool(run.ctx, tool as never, args, new GatePipeline(run.gates as never) as never);

describe('navigate and new_tab: the site gate', () => {
  it('refuses a URL outside the allowed sites, records the refusal and sends nothing', async () => {
    const run = fakeBrowserRun({ allowedDomains: ['shop.example.test'] });
    expect(await call(run, navigate, { url: 'https://elsewhere.example.test/', reason: 'detour' })).toBe('Refused: that site is not allowed for this task (shop.example.test).');
    expect(await call(run, navigate, { url: 'javascript:alert(1)', reason: 'script' })).toBe('Refused: use run_javascript instead of a javascript: URL.');
    expect(await call(run, newTab, { url: 'https://elsewhere.example.test/' })).toBe('Refused: that site is not allowed for this task (shop.example.test).');
    expect(run.browser.actions).toEqual([]);
    expect(run.store.rows().map((r) => `${r.action}:${r.ok}:${r.summary}`)).toEqual(['navigate:false:refused by policy: site not allowed', 'navigate:false:refused by policy: site not allowed', 'new_tab:false:refused by policy: site not allowed']);
  });

  it('opens an allowed URL, tells the model the real address and stores it without its query', async () => {
    const run = fakeBrowserRun({ allowedDomains: ['shop.example.test'] });
    run.browser.results.set('navigate', { url: 'https://shop.example.test/item?ref=abc', title: 'Item' });
    expect(await call(run, navigate, { url: 'https://shop.example.test/item?ref=abc', reason: 'open it' })).toBe('at https://shop.example.test/item?ref=abc — Item');
    expect(run.browser.actions).toEqual([{ type: 'navigate', url: 'https://shop.example.test/item?ref=abc' }]);
    expect(run.store.rows()).toMatchObject([{ action: 'navigate', ok: true, summary: 'at https://shop.example.test/item (query removed) — Item', args: { url: 'https://shop.example.test/item (query removed)' } }]);
    // A new tab with no URL is not gated.
    expect(await call(run, newTab, { url: null })).toBe('opened tab ?');
  });
});

describe('navigate: the owner\'s own account sites (E58.20, #1254)', () => {
  const SHEET = 'https://docs.google.com/spreadsheets/d/1J6D7/edit?gid=0';

  it('does not open a Google Sheet when a Google account does files: it names the account tools and records a step', async () => {
    const run = fakeBrowserRun();
    run.ctx.ext.hooks.accountFor = (site) => (site.provider === 'google' && site.service === 'files' ? 'Marin' : null);
    const text = await call(run, navigate, { url: SHEET, reason: 'fix the due dates' });
    expect(text).toContain('Not opened: Google Docs is the owner\'s own account, and it is connected as "Marin"');
    expect(text).toContain('sheet_update');
    expect(await call(run, newTab, { url: 'https://drive.google.com/drive/folders/1wuWa' })).toContain('Google Drive');
    expect(run.browser.actions).toEqual([]);
    expect(run.store.rows().map((r) => `${r.action}:${r.ok}`)).toEqual(['navigate:false', 'new_tab:false']);
    expect(run.store.rows()[0]!.summary).toBe('not opened: Google Docs is connected as "Marin"; the account tools do this');
  });

  it('opens it when no connected account covers it, without the hook, or when the goal asks for the browser', async () => {
    const run = fakeBrowserRun();
    run.browser.results.set('navigate', { url: SHEET, title: 'Sheet' });
    // Mail is connected, files are not: a Sheet opens.
    run.ctx.ext.hooks.accountFor = (site) => (site.service === 'mail' ? 'Marin' : null);
    expect(await call(run, navigate, { url: SHEET, reason: 'look' })).toContain('at https://docs.google.com');
    // Not an account site at all.
    run.ctx.ext.hooks.accountFor = () => 'Marin';
    run.browser.results.set('navigate', { url: 'https://www.att.com/', title: 'AT&T' });
    expect(await call(run, navigate, { url: 'https://www.att.com/', reason: 'bills' })).toContain('at https://www.att.com/');
    // The goal says "in the browser".
    (run.ctx.run as { goal: string }).goal = 'Open my ATT-Payments sheet in the browser and check it.';
    run.browser.results.set('navigate', { url: SHEET, title: 'Sheet' });
    expect(await call(run, navigate, { url: SHEET, reason: 'as asked' })).toContain('at https://docs.google.com');
    expect(run.browser.actions).toHaveLength(3);
  });

  it('reads an explicit request for the browser in the goal, and nothing else', () => {
    expect(goalAsksForBrowser('Update the sheet using the web browser', SHEET)).toBe(true);
    expect(goalAsksForBrowser('Open docs.google.com/spreadsheets/d/1 and check row 2', SHEET)).toBe(true);
    expect(goalAsksForBrowser('Log the bills in the ATT-Payments sheet', SHEET)).toBe(false);
  });

  it('a Drive link the goal gives for the account tools is not a request to browse, nor is a sentence that refuses the browser (E58.23)', () => {
    const FOLDER = 'https://drive.google.com/drive/folders/16i2hG6nlLYJqqERZBTy4hRoj0mhCK0lc';
    // The owner's Marriott goal (run 594e8ec7): the folder's link for every Drive tool call, and "Don't open Google Sheets in the browser."
    const goal =
      'File the folios in my Drive folder.\n- Folder link: ' + FOLDER + '\n- Pass this link as folder_id in every Drive tool call.\n' +
      "If a cell needs fixing, use sheet_update. Don't open Google Sheets in the browser.";
    expect(goalAsksForBrowser(goal, FOLDER)).toBe(false);
    expect(goalAsksForBrowser(goal, SHEET)).toBe(false);
    expect(goalAsksForBrowser('Never use the browser for Drive. Folder: ' + FOLDER, FOLDER)).toBe(false);
    // Asked in so many words, it still opens.
    expect(goalAsksForBrowser('Open ' + FOLDER + ' and check the files are there.', FOLDER)).toBe(true);
    expect(goalAsksForBrowser('Check the folder in the browser. Folder: ' + FOLDER, FOLDER)).toBe(true);
  });
});

describe('the input method on a step (E59.13, #1321)', () => {
  it('says the node keyboard and mouse, the browser input, or why the node input was not used', () => {
    expect(inputMethodNote('type', { method: 'os' })).toBe('(input: os)');
    expect(inputMethodNote('click', { method: 'pointer' })).toBe('(input: mouse)');
    expect(inputMethodNote('type', { method: 'keys', os_fallback: 'window_not_focused: the window lost the focus' })).toBe("(input: keys; not the node's keyboard and mouse: window_not_focused)");
    expect(inputMethodNote('type', { method: 'synthetic' })).toBe('(input: synthetic)');
    expect(inputMethodNote('click', { method: 'synthetic' })).toBe('');
    expect(inputMethodNote('navigate', { method: 'os' })).toBe('');
    expect(inputMethodNote('click', {})).toBe('');
    // #1487: a field the node focused by script before typing it with its own keyboard.
    expect(inputMethodNote('type', { method: 'os', focus: 'script' })).toBe('(input: os; focus by script)');
    expect(inputMethodNote('type', { method: 'keys', focus: 'script' })).toBe('(input: keys)');
  });
});

describe('click: how the extension clicked (E52.1, #1016)', () => {
  it('reads a real mouse click, and a result from an older extension without a method, as before', async () => {
    const run = fakeBrowserRun();
    run.browser.results.set('click', { method: 'pointer', x: 120, y: 40, disabled: false });
    expect(await call(run, click, { selector: '#send', reason: 'send' })).toBe('ok');
    run.browser.results.set('click', {});
    expect(await call(run, click, { selector: '#send', reason: 'send' })).toBe('ok');
    expect(run.store.rows().map((r) => r.summary)).toEqual(['done (input: mouse)', 'done']);
  });

  it('tells the model and the owner when it clicked by script, and when the element is disabled', async () => {
    const run = fakeBrowserRun();
    run.browser.results.set('click', { method: 'synthetic', why: 'covered', disabled: false });
    expect(await call(run, click, { selector: '#send', reason: 'send' })).toBe(
      'ok (clicked by script as the last resort, because the element is covered or off screen; the page may ignore that. If nothing changed, use click_mark or click_at.)',
    );
    run.browser.results.set('click', { method: 'pointer', x: 1, y: 1, disabled: true });
    expect(await call(run, click, { selector: '#send', reason: 'send' })).toBe('ok. The element is disabled.');
    expect(run.store.rows().map((r) => r.summary)).toEqual(['done (clicked by script as the last resort: the element could not be reached with the mouse)', 'done. The element is disabled. (input: mouse)']);
    expect(run.store.rows().every((r) => r.ok)).toBe(true);
  });

  it('says when a banner over the element was closed or scrolled past first (E58.9)', async () => {
    const run = fakeBrowserRun();
    run.browser.results.set('click', { method: 'pointer', x: 1, y: 1, disabled: false, cleared: 'closed' });
    expect(await call(run, click, { selector: '#signin', reason: 'sign in' })).toBe('ok (closed a banner that covered it, then clicked it with the mouse).');
    run.browser.results.set('click', { method: 'synthetic', why: 'covered', disabled: false, cleared: 'scrolled' });
    expect(await call(run, click, { selector: '#signin', reason: 'sign in' })).toMatch(/^ok \(scrolled it clear of a banner, then clicked by script as the last resort/);
    expect(run.store.rows().map((r) => r.summary)).toEqual([
      'done (closed a banner that covered it, then clicked it with the mouse) (input: mouse)',
      'done (scrolled it clear of a banner, then clicked by script as the last resort: the element could not be reached with the mouse)',
    ]);
  });
});

describe('click: a dialog or an invisible layer over the element (E59.12, #1319)', () => {
  it('says when a dialog over it was dismissed, or a layer over it went away, before the real click; and when an invisible layer stayed', async () => {
    const run = fakeBrowserRun();
    run.browser.results.set('click', { method: 'pointer', x: 1, y: 1, disabled: false, cleared: 'dialog' });
    expect(await call(run, click, { selector: '#savedUserUserButton0', reason: 'saved user' })).toBe('ok (dismissed a dialog that covered it, then clicked it with the mouse).');
    run.browser.results.set('click', { method: 'pointer', x: 1, y: 1, disabled: false, cleared: 'waited' });
    expect(await call(run, click, { selector: '#savedUserUserButton0', reason: 'saved user' })).toBe('ok (waited for a layer over it to go, then clicked it with the mouse).');
    run.browser.results.set('click', { method: 'synthetic', why: 'covered', top: 'ngb-modal-window.d-block.fixed', cover: 'invisible', disabled: false });
    await call(run, click, { selector: '#savedUserUserButton0', reason: 'saved user' });
    expect(run.store.rows().map((r) => r.summary)).toEqual([
      'done (dismissed a dialog that covered it, then clicked it with the mouse) (input: mouse)',
      'done (waited for a layer over it to go, then clicked it with the mouse) (input: mouse)',
      'done (clicked by script as the last resort: the element could not be reached with the mouse: ngb-modal-window.d-block.fixed, an invisible layer, is on top of it)',
    ]);
  });
});

describe('click: why the mouse was not used, and which extension ran (E58.14, #1236)', () => {
  it('says what was on top, that the element had no size or was off screen, and how many elements the selector matched', async () => {
    const run = fakeBrowserRun();
    run.browser.results.set('click', { method: 'synthetic', why: 'covered', top: 'div#veil.veil', disabled: false });
    expect(await call(run, click, { selector: '#signin', reason: 'sign in' })).toBe(
      'ok (clicked by script as the last resort, because div#veil.veil is on top of it; the page may ignore that. If nothing changed, use click_mark or click_at.)',
    );
    run.browser.results.set('click', { method: 'synthetic', why: 'offscreen', matches: 143, disabled: false });
    expect(await call(run, click, { selector: 'a', reason: 'open billing' })).toBe(
      'ok (clicked by script as the last resort, because it is off screen; the selector matches 143 elements and the first one was used; the page may ignore that. If nothing changed, use a selector that names only the element you mean, or click_mark or click_at.)',
    );
    run.browser.results.set('click', { method: 'synthetic', why: 'zero_size', disabled: false });
    await call(run, click, { selector: '#x', reason: 'x' });
    run.browser.results.set('click', { method: 'synthetic', why: 'no_debugger', disabled: false });
    await call(run, click, { selector: '#y', reason: 'y' });
    expect(run.store.rows().map((r) => r.summary)).toEqual([
      'done (clicked by script as the last resort: the element could not be reached with the mouse: div#veil.veil is on top of it)',
      'done (clicked by script as the last resort: the element could not be reached with the mouse: it is off screen; the selector matches 143 elements and the first one was used)',
      'done (clicked by script as the last resort: the element could not be reached with the mouse: it has no size on the page)',
      'done (clicked by script as the last resort: the element could not be reached with the mouse: the debugger could not drive this tab)',
    ]);
  });

  it('notes the extension version once per run, again only when it changes, and never a value that is not a version', async () => {
    const run = fakeBrowserRun();
    run.browser.results.set('click', { method: 'pointer', x: 1, y: 1, disabled: false, ext: '0.2.0.812+abc1234' });
    await call(run, click, { selector: '#a', reason: 'a' });
    await call(run, click, { selector: '#a', reason: 'a' });
    run.browser.results.set('click', { method: 'pointer', x: 1, y: 1, disabled: false, ext: '<b>page</b>' });
    await call(run, click, { selector: '#a', reason: 'a' });
    run.browser.results.set('click', { method: 'pointer', x: 1, y: 1, disabled: false, ext: '0.2.0.813' });
    await call(run, click, { selector: '#a', reason: 'a' });
    const notes = run.store.rows().filter((r) => r.action === 'extension');
    expect(notes.map((r) => r.summary)).toEqual(['Browser extension 0.2.0.812+abc1234.', 'Browser extension 0.2.0.813.']);
  });
});

describe('press_key: how the extension pressed (E52.12, #1030)', () => {
  it('reads a real key press and an older result as before, and says when the key was pressed by script', async () => {
    const run = fakeBrowserRun();
    run.browser.results.set('press', { method: 'keys' });
    expect(await call(run, pressKey, { key: 'Enter' })).toBe('ok');
    run.browser.results.set('press', {});
    expect(await call(run, pressKey, { key: 'Enter' })).toBe('ok');
    run.browser.results.set('press', { method: 'synthetic' });
    expect(await call(run, pressKey, { key: 'Enter' })).toBe('ok (pressed by script, because the debugger was not available; the page may ignore it. If nothing changed, click the control instead.)');
    expect(run.store.rows().map((r) => r.summary)).toEqual(['done (input: keys)', 'done', 'done (pressed by script: the page may ignore it)']);
  });

  it('says when type_text submitted by script, and reads a real Enter as before', async () => {
    const run = fakeBrowserRun();
    run.browser.results.set('type', { submitted: 'keys' });
    expect(await call(run, typeText, { selector: '#msg', text: 'See you at 7', submit: true })).toBe('ok');
    run.browser.results.set('type', { submitted: 'synthetic' });
    expect(await call(run, typeText, { selector: '#msg', text: 'See you at 7', submit: true })).toMatch(/^ok, typed; the Enter that submits was sent by script/);
    expect(run.store.rows().map((r) => r.summary)).toEqual(['done', 'typed; submitted by script (the page may ignore it)']);
  });
});

describe('a click or key press that changes nothing says so (E52.3, #1018)', () => {
  const NO_CHANGE = 'ok, but nothing changed on the page after this (it may have been ignored, or the change is inside a frame or a drawing this check cannot see). Do not repeat it blindly: look at the page, then try click_mark or click_at at the element, or the keyboard.';

  it('reports a click after which the page digest never changed, in one step that stays ok', async () => {
    const run = fakeBrowserRun();
    run.browser.digests = ['aaaa0001'];
    expect(await call(run, click, { selector: '#send', reason: 'send' })).toBe(NO_CHANGE);
    expect(run.store.rows()).toMatchObject([{ action: 'click', ok: true, summary: 'done; no change seen on the page' }]);
    // Once before, then the four reads after.
    expect(run.browser.digestReads).toBe(5);
    expect(run.browser.actions.filter((a) => a.type === 'evaluate')).toEqual([]);
  });

  it('stops reading at the first change, and reads as before', async () => {
    const run = fakeBrowserRun();
    run.browser.digests = ['aaaa0001', 'aaaa0001', 'bbbb0002'];
    expect(await call(run, click, { selector: '#send', reason: 'send' })).toBe('ok');
    expect(run.browser.digestReads).toBe(3);
    expect(run.store.rows()).toMatchObject([{ summary: 'done' }]);
  });

  it('does not poll when the page could not be asked before, and a page that cannot be asked after is "changed"', async () => {
    const run = fakeBrowserRun();
    expect(await call(run, click, { selector: '#send', reason: 'send' })).toBe('ok');
    expect(run.browser.digestReads).toBe(1);
    const gone = fakeBrowserRun();
    gone.browser.digests = ['aaaa0001', null];
    expect(await call(gone, click, { selector: '#send', reason: 'send' })).toBe('ok');
    expect(gone.browser.digestReads).toBe(2);
  });

  it('does not read after a failed action', async () => {
    const run = fakeBrowserRun();
    run.browser.digests = ['aaaa0001'];
    run.browser.failNext = { state: 'failed', error: 'no element matches #send' };
    expect(await call(run, click, { selector: '#send', reason: 'send' })).toBe('Failed (failed): no element matches #send');
    expect(run.browser.digestReads).toBe(1);
  });

  it('stops reading at once when the owner presses Stop while it waits, and claims nothing', async () => {
    const run = fakeBrowserRun();
    run.browser.digests = ['aaaa0001'];
    const act = run.browser.act.bind(run.browser);
    run.browser.act = async (a: Record<string, unknown>) => {
      const op = await act(a);
      // Stop lands right after the first read that follows the click.
      if (run.browser.digestReads === 2) run.control.requested = true;
      return op;
    };
    expect(await call(run, click, { selector: '#send', reason: 'send' })).toBe('ok');
    expect(run.browser.digestReads).toBe(2);
  });

  it('covers press_key too', async () => {
    const run = fakeBrowserRun();
    run.browser.digests = ['aaaa0001'];
    expect(await call(run, pressKey, { key: 'Enter' })).toBe(NO_CHANGE);
    expect(run.store.rows()).toMatchObject([{ action: 'press', ok: true, summary: 'done; no change seen on the page' }]);
  });

  it('a commit-class click that changed nothing is recorded once, its intent closed, and is not sent again', async () => {
    const run = fakeBrowserRun({ confirmRisky: true, memory: { confirmedTarget: { category: 'payment', label: 'Pay now', host: 'shop.example.test' } } });
    run.browser.targets.set('#pay', { tag: 'button', label: 'Pay now', role: null });
    run.browser.digests = ['aaaa0001'];
    expect(await call(run, click, { selector: '#pay', reason: 'pay' })).toBe(NO_CHANGE);
    expect(run.browser.actions.filter((a) => a.type === 'click')).toEqual([{ type: 'click', selector: '#pay' }]);
    expect(run.store.rows()).toMatchObject([{ seq: 1, action: 'click', phase: 'done', ok: true, summary: 'done; no change seen on the page' }]);
  });

  it('the digest script returns only a hash: no page text or field value leaves the page', () => {
    const script = digestScript();
    expect(script.startsWith('/* hexactra:page-digest */')).toBe(true);
    expect(script).toMatch(/return \{ h: /);
    expect(script).not.toMatch(/return \{[^}]*text/);
    // Fields are hashed by length only.
    expect(script).toContain('add(String(v == null ? \'\' : v).length)');
  });
});

describe('click: the risk gate and the saved approvals', () => {
  const payRun = (extra: Parameters<typeof fakeBrowserRun>[0] = {}) => {
    const run = fakeBrowserRun({ confirmRisky: true, ...extra });
    run.browser.targets.set('#pay', { tag: 'button', label: 'Pay now', role: null });
    return run;
  };

  it('refuses a commitment, remembers what it stopped for the next confirmation, and sends nothing', async () => {
    const run = payRun();
    expect(await call(run, click, { selector: '#pay', reason: 'pay' })).toMatch(/^Refused: a button labelled 'Pay now' is a payment step\. Call request_human with kind "confirmation"/);
    expect(run.ctx.memory.gatePending).toEqual({ category: 'payment', label: 'Pay now', host: 'shop.example.test' });
    expect(run.browser.actions.filter((a) => a.type === 'click')).toEqual([]);
    expect(run.store.rows()).toMatchObject([{ action: 'click', ok: false, args: { selector: '#pay', category: 'payment', label: 'Pay now' }, summary: "paused by policy: needs a person's confirmation (payment: a button labelled 'Pay now')" }]);
    expect(run.telemetry.calls).toContain('gated:payment');
  });

  it('lets the approved click through once: its intent is written first, and the approval is spent', async () => {
    const run = payRun({ memory: { confirmedTarget: { category: 'payment', label: 'Pay now', host: 'shop.example.test' } } });
    expect(await call(run, click, { selector: '#pay', reason: 'pay' })).toBe('ok');
    expect(run.browser.actions.filter((a) => a.type === 'click')).toEqual([{ type: 'click', selector: '#pay' }]);
    expect(run.store.rows()).toMatchObject([{ seq: 1, kind: 'action', action: 'click', phase: 'done', ok: true }]);
    expect(run.ctx.memory.confirmedTarget).toBeNull();
    // The same click again needs its own confirmation.
    expect(await call(run, click, { selector: '#pay', reason: 'pay again' })).toMatch(/^Refused:/);
  });

  it('lets a click through on the owner\'s saved approval, and records which rule allowed it', async () => {
    const run = payRun();
    run.approvals!.rules.push({ host: 'shop.example.test', category: 'payment', label: 'Pay now', id: 'rule-1', summary: 'Pay now on shop.example.test' });
    expect(await call(run, click, { selector: '#pay', reason: 'pay' })).toBe('ok');
    expect(run.store.rows()[0]).toMatchObject({ ok: true, args: { selector: '#pay', approval: { ruleId: 'rule-1' } }, summary: 'allowed by a saved approval: Pay now on shop.example.test' });
    expect(run.approvals!.uses).toEqual([{ id: 'rule-1', stepSeq: 1 }]);
    expect(run.store.confirmed).toMatchObject([{ seq: 1, prompt: 'by saved approval: Pay now on shop.example.test', action: 'click' }]);
  });

  it('does not gate an ordinary click, and never gates when the task does not ask for confirmation', async () => {
    const run = fakeBrowserRun({ confirmRisky: true });
    run.browser.targets.set('#menu', { tag: 'button', label: 'Menu', role: null });
    expect(await call(run, click, { selector: '#menu', reason: 'open the menu' })).toBe('ok');
    const off = fakeBrowserRun({ confirmRisky: false });
    off.browser.targets.set('#pay', { tag: 'button', label: 'Pay now', role: null });
    expect(await call(off, click, { selector: '#pay', reason: 'pay' })).toBe('ok');
    expect(off.browser.actions).toEqual([{ type: 'click', selector: '#pay' }]);
  });
});

describe('look, request_human, finish, observe_elements and type_handoff_secret', () => {
  it('look takes the screenshot next round: it ends the chunk, or says screenshots are off', async () => {
    const run = fakeBrowserRun();
    expect(await call(run, look, { screen: 'desktop', reason: 'a dialog' })).toBe('Looking; the screenshot comes with the next turn.');
    expect(run.ctx.state.stop).toBe('look');
    expect(run.ctx.memory.look).toBe('desktop');
    const off = fakeBrowserRun({ memory: { visionOff: true } });
    expect(await call(off, look, { screen: 'page', reason: 'x' })).toMatch(/^Screenshots are not available/);
    expect(off.store.rows()).toEqual([]);
  });

  it('request_human gives the model the validation message, attaches the gate the server stopped, and opens the question', async () => {
    const run = fakeBrowserRun({ memory: { gatePending: { category: 'payment', label: 'Pay now', host: 'shop.example.test' } } });
    const args = { kind: 'confirmation', prompt: 'Pay 10 USD at the shop?', input: 'confirm', choices: null, options: null, constraints: null, confirm_label: null, deny_label: null, risk: null, remember_label: null, topic: null };
    expect(await call(run, requestHuman, { ...args, prompt: '' })).toMatch(/^Invalid request_human: prompt: required\. Fix it and call request_human again\.$/);
    expect(await call(run, requestHuman, args)).toBe('Waiting for the person.');
    expect(run.questions.opened).toMatchObject([{ kind: 'confirmation', prompt: 'Pay 10 USD at the shop?', gate: { host: 'shop.example.test', category: 'payment', label: 'Pay now' } }]);
    expect(run.ctx.memory.gatePending).toBeNull();
    expect(run.ctx.memory.askedPrompt).toBe('Pay 10 USD at the shop?');
    expect(run.ctx.state).toMatchObject({ stop: 'pause', handoffId: 'handoff-1' });
    expect(run.store.rows()).toMatchObject([{ kind: 'handoff', ok: true, summary: 'asked a person (confirmation): Pay 10 USD at the shop?' }]);
  });

  // E59.11 (#1317): run 780bf6ed told the owner it "reloaded it and tried again with real typing"; its steps show neither.
  it('request_human refuses a question that claims a step the run did not take, and asks it once the steps show it', async () => {
    const prompt = 'The signin.att.com page is stuck loading. The agent waited 3 minutes, then reloaded it and tried again with real typing and a real click, and it is still loading. Take over the browser to get past it, then press Done.';
    const args = { kind: 'other', prompt, input: 'takeover', choices: null, options: null, constraints: null, confirm_label: null, deny_label: null, risk: null, remember_label: null, topic: null, scan_source: null };
    const run = fakeBrowserRun();
    await call(run, navigate, { url: 'https://signin.att.example/', reason: 'open the sign-in page' });
    await call(run, click, { selector: '#signin', reason: 'submit' });
    const refused = await call(run, requestHuman, args);
    expect(refused).toMatch(/^Not asked: your question says the run reloaded the page and tried again, but the run's steps show no such action\./);
    expect(run.questions.opened).toEqual([]);
    expect(run.ctx.state.stop).toBeNull();
    expect(run.store.rows().filter((r) => r.action === 'ask_refused').map((r) => [r.summary, r.ok])).toEqual([['Not asked: the question said the run reloaded the page, tried again, and no step shows it', false]]);
    // The reload and the second click happened: the same words may be shown now.
    await call(run, navigate, { url: 'https://signin.att.example/', reason: 'reload' });
    await call(run, click, { selector: '#signin', reason: 'submit again' });
    expect(await call(run, requestHuman, args)).toBe('Waiting for the person.');
    expect(run.questions.opened).toHaveLength(1);
  });

  // #924: a code on the screen is scanned from the owner's phone; the source travels, the picture and the address are the server's.
  it('request_human asks for a scan with its source, or refuses a desktop scan the machine cannot serve', async () => {
    const args = { kind: 'passkey', prompt: 'Scan the passkey code with your phone', input: 'scan', choices: null, options: null, constraints: null, confirm_label: null, deny_label: null, risk: null, remember_label: null, topic: null, scan_source: 'desktop' };
    const run = fakeBrowserRun();
    expect(await call(run, requestHuman, args)).toBe('Waiting for the person.');
    expect(run.questions.opened).toMatchObject([{ input: 'scan', kind: 'passkey', scanSource: 'desktop' }]);
    expect(run.questions.scanChecks).toEqual(['desktop']);
    expect(await call(fakeBrowserRun(), requestHuman, { ...args, kind: 'login', scan_source: null })).toBe('Waiting for the person.');

    const noBluetooth = fakeBrowserRun();
    noBluetooth.questions.scanRefusal = 'This computer has no Bluetooth: ask for a takeover (kind passkey) instead.';
    expect(await call(noBluetooth, requestHuman, args)).toBe('This computer has no Bluetooth: ask for a takeover (kind passkey) instead.');
    expect(noBluetooth.questions.opened).toEqual([]);
    expect(noBluetooth.ctx.state.stop).not.toBe('pause');
    expect(answerLine({ input: 'scan', kind: 'passkey', options: null, unit: null })).toMatch(/^The person scanned the code .* pressed Done\. Check the page and continue/);
  });

  it('finish ends the run with its result', async () => {
    const run = fakeBrowserRun();
    expect(await call(run, finish, { success: true, result: 'Booked.' })).toBe('Finished.');
    expect(run.ctx.state).toMatchObject({ stop: 'finish', finished: { success: true, result: 'Booked.' } });
    expect(run.store.rows()).toMatchObject([{ kind: 'finish', ok: true, summary: 'Booked.' }]);
  });

  it('observe_elements lists the elements, remembers their labels for the gate and records what it saw', async () => {
    const run = fakeBrowserRun();
    run.browser.results.set('elements', { elements: [{ selector: '#buy', tag: 'button', text: 'Place order' }] });
    expect(await call(run, observeElements, {})).toBe('[{"selector":"#buy","tag":"button","text":"Place order"}]');
    expect(run.ctx.ext.state.labels.get('#buy')).toMatchObject({ label: 'Place order', tag: 'button' });
    expect(run.store.rows()).toMatchObject([{ action: 'elements', summary: '1 interactive elements' }]);
  });

  it('type_handoff_secret types the answer once, intent-recorded first, and never stores or shows it', async () => {
    const run = fakeBrowserRun();
    expect(await call(run, typeHandoffSecret, { selector: '#otp', submit: true, parameter: null })).toBe('No secret is available: call request_human with input "secret" first.');
    run.ctx.memory.secretHandoffId = 'handoff-9';
    expect(await call(run, typeHandoffSecret, { selector: '#otp', submit: true, parameter: null })).toBe('Typed the secret.');
    expect(run.browser.actions).toEqual([{ type: 'type_secret', handoff_id: 'handoff-9', selector: '#otp' }]);
    expect(run.store.rows()).toMatchObject([{ seq: 1, action: 'type', phase: 'done', ok: true, summary: 'typed the secret', args: { selector: '#otp', submit: true } }]);
    expect(run.ctx.memory.secretHandoffId).toBeNull();
    expect(await call(run, typeHandoffSecret, { selector: '#otp', submit: true, parameter: null })).toMatch(/^No secret is available/);
  });
});

describe('how a handed-off secret reached the page (E61.15, #1444)', () => {
  it('records the input method the fabric reports, as a type step does, and never tells the model', async () => {
    for (const [result, summary] of [
      [{ method: 'os' }, 'typed the secret (input: os)'],
      [{ method: 'keys', os_fallback: 'field_not_focused' }, "typed the secret (input: keys; not the node's keyboard and mouse: field_not_focused)"],
      [{}, 'typed the secret'],
    ] as const) {
      const run = fakeBrowserRun();
      run.ctx.memory.secretHandoffId = 'handoff-9';
      run.browser.secretOp = { state: 'succeeded', result };
      expect(await call(run, typeHandoffSecret, { selector: '#f-pass', submit: false, parameter: null })).toBe('Typed the secret.');
      expect(run.store.rows()).toMatchObject([{ action: 'type', ok: true, summary, args: { selector: '#f-pass', submit: false } }]);
    }
  });
});

describe('a field that is not on the page yet (#1178)', () => {
  it('keeps the secret when the browser typed nothing, and uses it on the right field', async () => {
    const run = fakeBrowserRun();
    run.ctx.memory.secretHandoffId = 'handoff-9';
    run.browser.secretOp = { state: 'failed', error: 'no element matches input[type=password]; nothing was typed' };
    expect(await call(run, typeHandoffSecret, { selector: 'input[type=password]', submit: false, parameter: null })).toBe(
      'Failed: no element matches input[type=password]; nothing was typed. The secret is still available: when the right field is on the page, call type_handoff_secret again with its selector. Do not ask the person again.',
    );
    expect(run.ctx.memory.secretHandoffId).toBe('handoff-9');
    run.browser.secretOp = { state: 'succeeded', result: {} };
    expect(await call(run, typeHandoffSecret, { selector: '#password', submit: false, parameter: null })).toBe('Typed the secret.');
    expect(run.ctx.memory.secretHandoffId).toBeNull();
    expect(run.browser.actions.map((a) => (a as { handoff_id: string }).handoff_id)).toEqual(['handoff-9', 'handoff-9']);
  });

  it('drops it on any other failure, as before', async () => {
    const run = fakeBrowserRun();
    run.ctx.memory.secretHandoffId = 'handoff-9';
    run.browser.secretOp = { state: 'failed', error: 'no element matches #pw' };
    expect(await call(run, typeHandoffSecret, { selector: '#pw', submit: false, parameter: null })).toBe('Failed: no element matches #pw');
    expect(run.ctx.memory.secretHandoffId).toBeNull();
  });
});

describe('a code split into boxes (E49.2, #959)', () => {
  const withSecret = () => {
    const run = fakeBrowserRun();
    run.ctx.memory.secretHandoffId = 'handoff-9';
    return run;
  };

  it('type_handoff_secret says how many boxes the fabric filled, and records it', async () => {
    const run = withSecret();
    run.browser.secretOp = { state: 'succeeded', result: { boxes: 6, filled: 6, method: 'keys' } };
    expect(await call(run, typeHandoffSecret, { selector: '#txtCode1', submit: false, parameter: null })).toBe('Typed the secret into 6 code boxes.');
    expect(run.store.rows()).toMatchObject([{ action: 'type', ok: true, summary: 'typed the secret into 6 code boxes (input: keys)' }]);
  });

  it('type_handoff_secret says when the page moved on after the last character', async () => {
    const run = withSecret();
    run.browser.secretOp = { state: 'succeeded', result: { gone: true } };
    expect(await call(run, typeHandoffSecret, { selector: '#txtCode1', submit: false, parameter: null })).toBe('Typed the secret; the page moved on after the last character.');
  });

  it('a code the boxes refused says to look at the page before asking for a new one', async () => {
    const run = withSecret();
    run.browser.secretOp = { state: 'failed', error: 'the code field has 6 boxes and took 1 of 6 characters' };
    expect(await call(run, typeHandoffSecret, { selector: '#txtCode1', submit: false, parameter: null })).toBe(
      'Failed: the code field has 6 boxes and took 1 of 6 characters. Look at the page: ask the person for a new code only if the page says this one was wrong or has expired.',
    );
    // Any other failure reads as before.
    const other = withSecret();
    other.browser.secretOp = { state: 'failed', error: 'no element matches #x' };
    expect(await call(other, typeHandoffSecret, { selector: '#x', submit: false, parameter: null })).toBe('Failed: no element matches #x');
  });

  it('type_text reports code boxes too, and a plain field still reads "ok"', async () => {
    const run = fakeBrowserRun();
    expect(await call(run, typeText, { selector: '#q', text: 'shoes', submit: false })).toBe('ok');
    run.browser.results.set('type', { boxes: 4, filled: 4, method: 'boxes' });
    expect(await call(run, typeText, { selector: '#c1', text: 'AB12', submit: false })).toBe('typed into 4 code boxes');
    expect(run.store.rows().map((r) => r.summary)).toEqual(['done', 'typed into 4 code boxes']);
  });

  it('the tools and the instructions tell the model to pass the first box and never read a typed field back', () => {
    expect(typeHandoffSecret.description).toMatch(/pass the first box/);
    expect(typeText.description).toMatch(/pass the first box/);
  });
});

describe('the browser toolset as offered to the model', () => {
  it('lists the tools in the order the model has always seen them, ending with finish', () => {
    expect([...browserTools.core.map((t) => t.name), browserTools.typeSecret.name, browserTools.finish.name]).toEqual([
      'observe_elements', 'read_text', 'page_extract', 'navigate', 'click', 'type_text', 'press_key', 'scroll', 'wait_for', 'go_back', 'look', 'save_screenshot', 'click_mark', 'click_at', 'inspect_at', 'hover_at', 'drag', 'scroll_at',
      // E58.27: browser_plan, offered only with the policy's planActions (so a run without it sees the list as before).
      'type_keys', 'key', 'browser_plan', 'run_javascript', 'tabs', 'switch_tab', 'new_tab', 'desktop_click', 'desktop_type', 'desktop_key', 'desktop_scroll', 'desktop_drag', 'request_human', 'type_handoff_secret', 'finish',
    ]);
    expect(browserTools.core.filter((t) => t.group === 'desktop')).toHaveLength(5);
    expect(browserTools.typeSecret.commits).toBe(true);
  });
});

describe('tool families (E41.2)', () => {
  it('every tool of the toolset names its family', () => {
    const all = [...browserTools.core, browserTools.typeSecret, browserTools.finish];
    expect(all.filter((t) => !t.family).map((t) => t.name)).toEqual([]);
    const byFamily = (f: string) => all.filter((t) => t.family === f).map((t) => t.name);
    expect(byFamily('human')).toEqual(['request_human']);
    expect(byFamily('control')).toEqual(['finish']);
    expect(byFamily('desktop')).toEqual(['desktop_click', 'desktop_type', 'desktop_key', 'desktop_scroll', 'desktop_drag']);
  });
});

describe('save_screenshot (E41.4)', () => {
  const withPictures = (run: Run, picture: { shot?: unknown; note?: string }) => {
    const attached: { seq: number; moment: string }[] = [];
    const moments: string[] = [];
    (run.ctx.ports as { pictures?: unknown }).pictures = {
      capture: async (moment: string) => (moments.push(moment), picture),
      attach: async (seq: number, moment: string) => void attached.push({ seq, moment }),
    };
    return { attached, moments };
  };

  it('keeps a masked picture at moment "saved" on its own step and returns the step number', async () => {
    const run = fakeBrowserRun();
    const p = withPictures(run, { shot: { bytes: 'x' } });
    const out = await call(run, saveScreenshot, { reason: 'for the email' });
    const seq = run.store.rows().at(-1)!.seq;
    expect(out).toBe(`Saved as the screenshot of step ${seq}.`);
    expect(p.moments).toEqual(['saved']);
    expect(p.attached).toEqual([{ seq, moment: 'saved' }]);
    expect(run.store.rows().at(-1)).toMatchObject({ kind: 'action', action: 'save_screenshot', ok: true });
  });

  it('says why when there is no store, and takes no picture while a secret waits to be typed', async () => {
    const run = fakeBrowserRun();
    withPictures(run, { note: 'no_storage' });
    expect(await call(run, saveScreenshot, { reason: null })).toBe('Screenshots are not stored on this deployment, so there is nothing to attach.');
    expect(run.store.rows().at(-1)).toMatchObject({ action: 'save_screenshot', ok: false });
    const secret = fakeBrowserRun();
    const p = withPictures(secret, { shot: { bytes: 'x' } });
    secret.ctx.memory.secretHandoffId = 'h-1';
    expect(await call(secret, saveScreenshot, { reason: null })).toMatch(/A secret is being asked for/);
    expect(p.moments).toEqual([]);
  });
});

describe('run_javascript: a huge result is capped before the model reads it (E59.16, #1329)', () => {
  it('cuts the value to observationChars and says so with the full length; the step keeps the length only', async () => {
    const run = fakeBrowserRun();
    run.browser.results.set('evaluate', { type: 'object', value: { text: 'x'.repeat(13_466_700) } });
    const text = await call(run, browserTools.core.find((t) => t.name === 'run_javascript'), { script: '({text: document.body.innerText})', reason: 'read' });
    expect(text.length).toBeLessThan(4_200);
    expect(text.startsWith('object: {"text":"xxx')).toBe(true);
    expect(text).toMatch(/… \[cut: the first 4,000 of 13,466,\d{3} characters\. Return only what you need: pick fields, or slice long text\.\]$/);
    expect(run.store.rows().at(-1)!.summary).toMatch(/^returned object \(\d{8} characters\)$/);
    // A small result reads as before.
    run.browser.results.set('evaluate', { type: 'number', value: 4 });
    expect(await call(run, browserTools.core.find((t) => t.name === 'run_javascript'), { script: '2+2', reason: 'sum' })).toBe('number: 4');
  });
});
