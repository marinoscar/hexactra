// Evaluates a page script in jsdom (E60.8 tests): jsdom is ES modules only, which this package's CommonJS Jest cannot load, so the spec runs
// this file in a child Node process. Input on stdin: { html, script, clickLog }; output on stdout: { value, clicked }.
import { JSDOM } from 'jsdom';

const BLOCK = /^(P|DIV|SECTION|MAIN|LI|UL|H[1-6]|ARTICLE|HEADER|BUTTON|FORM)$/;
const input = JSON.parse(await new Promise((resolve) => {
  let s = '';
  process.stdin.on('data', (d) => (s += d));
  process.stdin.on('end', () => resolve(s));
}));
const dom = new JSDOM(`<!doctype html><title>Profile</title><body>${input.html}</body>`, { url: 'https://site.example.test/in/someone/', runScripts: 'outside-only' });
const w = dom.window;
// jsdom has no layout: a block element starts a new line, which is what innerText gives for these fixtures.
Object.defineProperty(w.HTMLElement.prototype, 'innerText', {
  get() {
    const walk = (n) => {
      if (n.nodeType === 3) return n.textContent ?? '';
      if (n.nodeType !== 1 || n.hasAttribute('hidden')) return '';
      const inner = [...n.childNodes].map(walk).join('');
      return BLOCK.test(n.tagName) ? `\n${inner}\n` : inner;
    };
    return walk(this).replace(/\n{3,}/g, '\n\n');
  },
});
w.CSS = { escape: (s) => s };
const clicked = [];
for (const el of w.document.querySelectorAll('button, a')) {
  el.addEventListener('click', (e) => {
    clicked.push(el.id);
    e.preventDefault();
    const reveal = el.getAttribute('data-reveals');
    if (reveal) w.document.getElementById(reveal).removeAttribute('hidden');
    // A toggle that keeps its label: a second click hides the text again.
    const toggle = el.getAttribute('data-toggles');
    if (toggle) w.document.getElementById(toggle).toggleAttribute('hidden');
  });
}
// The script uses top-level await, as the extension's REPL-mode evaluate needs: here it is the body of an async function.
const value = await w.eval(`(async () => (${input.script}))()`);
process.stdout.write(JSON.stringify({ value, clicked }));
