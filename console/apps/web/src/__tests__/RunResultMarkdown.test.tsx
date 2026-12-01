// A run's result is Markdown the agent wrote (#1267): the run page's outcome and the chat's result card draw it formatted.
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { PlatformHostProvider } from '@marinoscar/platform-web/core';
import { createTestPlatformHost } from '@marinoscar/platform-web/testing';

import { ResultCard } from '../components/ChatBrowser';
import { RunResultText, RunStopReason } from '../components/RunBudgetMeter';
import type { ChatMessage } from '../types/chat';

const TABLE = [
  'Collected the five most recent stays.',
  '',
  '| Hotel | Dates | Total | Status |',
  '|---|---|---:|---|',
  '| Residence Inn Pigeon Forge | 2026-11-22 to 2026-11-27 | 948.53 USD | added |',
  '| JW Marriott San Francisco | 2026-06-01 to 2026-06-04 | — | no bill available |',
].join('\n');

describe('a run result in Markdown (#1267)', () => {
  it('draws a table on the run page, under the agent summary label', () => {
    render(<RunStopReason run={{ status: 'succeeded', stopReason: 'finished', result: TABLE, error: null }} />);
    const alert = screen.getByTestId('stop-reason');
    expect(alert).toHaveTextContent("Finished: the agent completed the goal.");
    expect(alert).toHaveTextContent("The agent's summary: Collected the five most recent stays.");
    const table = within(alert).getByRole('table');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Hotel', 'Dates', 'Total', 'Status']);
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(alert.textContent).not.toContain('|---');
  });

  it('keeps a plain result\'s line breaks', () => {
    render(<RunResultText result={'Paid the bill.\nConfirmation 12345.'} label={false} />);
    const p = screen.getByTestId('run-result').querySelector('p') as HTMLElement;
    expect(p.textContent).toBe('Paid the bill.\nConfirmation 12345.');
    expect(getComputedStyle(p).whiteSpace).toBe('pre-line');
  });

  it('never renders HTML or a script link', () => {
    render(<RunResultText result={'<b>bold</b> and [a link](javascript:alert(1)) and [ok](https://example.com)'} />);
    const box = screen.getByTestId('run-result');
    expect(box.querySelector('b')).toBeNull();
    expect(box).toHaveTextContent('<b>bold</b>');
    const links = within(box).getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', 'https://example.com');
    expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('draws the table in the chat result card', () => {
    const message = { id: 'm1', seq: 1, role: 'assistant', kind: 'result', text: TABLE, runId: null, meta: { status: 'succeeded' }, createdAt: '2026-12-01T00:00:00Z' } as ChatMessage;
    render(
      <PlatformHostProvider host={createTestPlatformHost({ permissions: ['chat:read'] })}>
        <MemoryRouter>
          <ResultCard message={message} />
        </MemoryRouter>
      </PlatformHostProvider>,
    );
    const card = screen.getByRole('article', { name: 'Result' });
    expect(within(card).getByRole('table')).toBeInTheDocument();
    expect(within(card).getByText('Collected the five most recent stays.')).toBeInTheDocument();
  });
});
