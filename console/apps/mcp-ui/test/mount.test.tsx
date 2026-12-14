// #1543: the entry of every card falls back to ChatGPT's window.openai when
// the MCP Apps handshake stays silent, and only inside ChatGPT.
import { act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HostBridge } from '../src/shared/bridge';
import { OPENAI_FALLBACK_MS, mountWidget } from '../src/shared/mount';
import type { ToolResultLike } from '../src/shared/text';

function Probe({ host, got }: { host: HostBridge<'run_card_poll'>; got: ToolResultLike[] }) {
  host.onToolResult((r) => got.push(r));
  return <p>probe</p>;
}

afterEach(() => {
  vi.useRealTimers();
  delete (window as unknown as { openai?: unknown }).openai;
  document.body.innerHTML = '';
});

describe('mountWidget', () => {
  it("inside ChatGPT, a silent handshake hands the widget window.openai's tool output after OPENAI_FALLBACK_MS", async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="root"></div>';
    const output = { run: { id: 'r1' }, card_key: { created_at: 1, seq: 1 } };
    (window as unknown as { openai?: unknown }).openai = { toolOutput: output, theme: 'dark' };
    const got: ToolResultLike[] = [];
    await act(async () => mountWidget({ name: 'w', version: '1' }, ['run_card_poll'] as const, (host) => <Probe host={host} got={got} />));
    expect(got).toEqual([]);
    await act(async () => {
      vi.advanceTimersByTime(OPENAI_FALLBACK_MS);
    });
    expect(got).toEqual([{ structuredContent: output }]);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('outside ChatGPT, nothing falls back: the widget waits for an MCP Apps host', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="root"></div>';
    const got: ToolResultLike[] = [];
    await act(async () => mountWidget({ name: 'w', version: '1' }, ['run_card_poll'] as const, (host) => <Probe host={host} got={got} />));
    await act(async () => {
      vi.advanceTimersByTime(OPENAI_FALLBACK_MS * 10);
    });
    expect(got).toEqual([]);
  });
});
