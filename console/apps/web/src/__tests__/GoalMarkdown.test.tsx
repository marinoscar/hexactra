// Task goals in Markdown (#1256): the renderer (safe, placeholders as chips), the Text view's formatter, and the formatted editor's
// round trip, which must never change a `{{Name}}` placeholder.
import { Editor } from '@tiptap/core';
import { Markdown } from '@tiptap/markdown';
import StarterKit from '@tiptap/starter-kit';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { GoalMarkdown } from '../markdown/GoalMarkdown';
import { GoalParamHighlight } from '../markdown/goalParamHighlight';
import { formatText } from '../markdown/textFormat';
import { tidyMarkdown } from '../markdown/tidyMarkdown';

function roundTrip(markdown: string): string {
  const editor = new Editor({ extensions: [StarterKit.configure({ underline: false }), Markdown, GoalParamHighlight], content: markdown, contentType: 'markdown' });
  const out = tidyMarkdown(editor.getMarkdown());
  editor.destroy();
  return out;
}

describe('the formatted editor round trip', () => {
  it('keeps every placeholder exactly, also with underscores, spaces and marks around it', () => {
    for (const goal of [
      'Send {{Amount}} to {{Recipient}}.',
      'Text {{Phone_Number}} and {{ first name }} today',
      '**Pay {{Amount}}** on _the_ site',
      '- Open {{Site_URL}}\n- Log in as {{User Name}}',
      'Pay **{{Amount}}** now, *{{_odd*name}}* too',
    ]) {
      const out = roundTrip(goal);
      for (const p of goal.match(/\{\{[^{}]+\}\}/g) ?? []) expect(out).toContain(p);
    }
    // The formatting around a placeholder is kept too.
    expect(roundTrip('Pay **{{Amount}}** now')).toBe('Pay **{{Amount}}** now');
  });

  it('reads headings, lists, bold, links and code', () => {
    const out = roundTrip('## Steps\n\n1. Open the **bank** site\n2. Check [the bill](https://example.test/bill)\n\nUse `ACC-1`.');
    expect(out).toContain('## Steps');
    expect(out).toMatch(/1\. Open the \*\*bank\*\* site/);
    expect(out).toContain('[the bill](https://example.test/bill)');
    expect(out).toContain('`ACC-1`');
  });

  it('keeps plain text with characters Markdown uses, without needless escapes', () => {
    for (const goal of ['Download file_name_2026.pdf', 'Pay $42.50 (not #3) at 50% off', 'Q & A: check a < b and 3 > 2', 'Use 5 * 6 and 7 _ 8']) {
      expect(roundTrip(goal)).toBe(goal);
    }
    // Text Markdown reads as emphasis comes back as it was written.
    expect(roundTrip('the 3*4 and 5*6 sheets')).toBe('the 3*4 and 5*6 sheets');
  });

  it('tidyMarkdown leaves code and real entities alone, and keeps a quote a quote', () => {
    expect(tidyMarkdown('`a\\_b &amp; c`')).toBe('`a\\_b &amp; c`');
    // A literal "&copy;" typed as text stays encoded, so it still reads as those characters.
    expect(tidyMarkdown('&amp;copy; and &amp; more')).toBe('&amp;copy; and & more');
    expect(tidyMarkdown('&gt; quoted\nsay a &gt; b')).toBe('&gt; quoted\nsay a > b');
    expect(tidyMarkdown('a &lt;b&gt; tag')).toBe('a &lt;b> tag');
  });
});

describe('GoalMarkdown', () => {
  it('renders Markdown, and a placeholder as a chip when asked', () => {
    render(<GoalMarkdown params>{'## Steps\n\n- Pay **{{Amount}}**\n- Text {{Recipient}}'}</GoalMarkdown>);
    expect(screen.getByRole('heading', { name: 'Steps' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(document.querySelector('strong [data-param="Amount"]')).toHaveTextContent('Amount');
    expect(document.querySelector('[data-param="Recipient"]')).toBeInTheDocument();
  });

  it('shows a placeholder as written without params, and leaves one in code alone', () => {
    render(<GoalMarkdown>{'Pay {{Amount}} with `{{Code}}`'}</GoalMarkdown>);
    expect(document.querySelector('p')!.textContent).toBe('Pay {{Amount}} with {{Code}}');
    expect(document.querySelector('[data-param]')).toBeNull();
    expect(document.querySelector('code')).toHaveTextContent('{{Code}}');
  });

  it('never renders HTML, opens links in a new tab, keeps only safe links, and loads no image', () => {
    render(<GoalMarkdown>{'<b>bold?</b> <img src="https://x.test/a.png"> [ok](https://example.test) [bad](javascript:alert(1)) ![pic](https://x.test/p.png)'}</GoalMarkdown>);
    expect(document.querySelector('b')).toBeNull();
    expect(document.querySelector('img')).toBeNull();
    const ok = screen.getByRole('link', { name: 'ok' });
    expect(ok).toHaveAttribute('target', '_blank');
    expect(ok).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByText('bad').closest('a')?.getAttribute('href') ?? '').not.toMatch(/javascript/i);
    expect(screen.getByRole('link', { name: 'pic' })).toHaveAttribute('href', 'https://x.test/p.png');
  });
});

describe('formatText (the Text view toolbar)', () => {
  it('wraps a selection, and unwraps it again', () => {
    const on = formatText('Pay the bill', 4, 7, 'bold');
    expect(on.text).toBe('Pay **the** bill');
    expect(formatText(on.text, on.start, on.end, 'bold').text).toBe('Pay the bill');
  });

  it('makes lines a list, numbered from 1, and a heading', () => {
    expect(formatText('Open\nPay', 0, 8, 'number').text).toBe('1. Open\n2. Pay');
    expect(formatText('Open\nPay', 0, 8, 'bullet').text).toBe('- Open\n- Pay');
    expect(formatText('- Open\n- Pay', 0, 12, 'bullet').text).toBe('Open\nPay');
    expect(formatText('Steps', 2, 2, 'heading').text).toBe('## Steps');
  });

  it('turns a selection into a link, and inserts a placeholder word without one', () => {
    expect(formatText('see the bill', 4, 12, 'link', 'https://example.test').text).toBe('see [the bill](https://example.test)');
    expect(formatText('Pay ', 4, 4, 'italic').text).toBe('Pay *italic text*');
  });
});

// ---- The goal field's three views, and the pages that show a goal (#1256) ----
import { fireEvent, waitFor, within } from '@testing-library/react';
import { useState } from 'react';

import { RunGoal } from '../components/RunGoal';
import { GoalField } from '../taskParams/GoalField';

function Field({ initial, onValue }: { initial: string; onValue?: (v: string) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <GoalField
      value={value}
      onChange={(v) => {
        setValue(v);
        onValue?.(v);
      }}
      helperText="help"
      maxLength={4000}
    />
  );
}

describe('the goal field views', () => {
  it('starts in Text; Formatted and Preview show the same goal; switching alone never changes it', async () => {
    window.localStorage.removeItem('hexactra.goalView');
    const goal = 'Pay **{{Amount}}** to {{Recipient}}\n\n- one\n- two';
    const changes: string[] = [];
    render(<Field initial={goal} onValue={(v) => changes.push(v)} />);
    const views = screen.getByRole('group', { name: 'Show the goal as' });
    expect(within(views).getByRole('button', { name: 'Text' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('textbox', { name: 'Goal' })).toHaveValue(goal);

    fireEvent.click(within(views).getByRole('button', { name: 'Formatted' }));
    // The editor is loaded lazily and its container re-renders once: look it up afresh.
    const editor = () => screen.getByTestId('goal-formatted');
    await waitFor(() => expect(editor().querySelector('strong')).not.toBeNull());
    expect(editor().querySelector('strong [data-goal-param="{{Amount}}"]')).toHaveTextContent('{{Amount}}');
    expect(editor().querySelectorAll('li')).toHaveLength(2);

    fireEvent.click(within(views).getByRole('button', { name: 'Preview' }));
    const preview = screen.getByRole('region', { name: 'Formatted goal' });
    expect(within(preview).getAllByRole('listitem')).toHaveLength(2);
    expect(preview.querySelector('[data-param="Recipient"]')).toBeInTheDocument();
    expect(within(views).getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(within(views).getByRole('button', { name: 'Text' }));
    expect(screen.getByRole('textbox', { name: 'Goal' })).toHaveValue(goal);
    expect(changes).toEqual([]);
    // The view is remembered in this browser.
    expect(window.localStorage.getItem('hexactra.goalView')).toBe('text');
  });

  it('the Text toolbar writes Markdown around the selection', () => {
    window.localStorage.removeItem('hexactra.goalView');
    render(<Field initial="Pay the bill" />);
    const box = screen.getByRole('textbox', { name: 'Goal' }) as HTMLTextAreaElement;
    box.setSelectionRange(4, 7);
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'Formatting' })).getByRole('button', { name: 'Bold' }));
    expect(box).toHaveValue('Pay **the** bill');
  });
});

describe('a goal on the pages', () => {
  it('the run page renders the goal as Markdown, folded with Show more', () => {
    const goal = `## Steps\n\n1. Open the **bank** site\n2. ${'Read each screen once. '.repeat(30)}`;
    render(<RunGoal goal={goal} />);
    const shown = screen.getByTestId('run-goal');
    expect(within(shown).getByRole('heading', { name: 'Steps' })).toBeInTheDocument();
    expect(shown.querySelector('strong')).toHaveTextContent('bank');
    expect(screen.getByRole('button', { name: 'Show more' })).toHaveAttribute('aria-expanded', 'false');
  });
});
