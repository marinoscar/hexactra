// Where a run's time went (E58.27, #1278), on the run page: the parts as totals and one bar, and the slowest model.
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { RunTimeBreakdown, slowestText } from '../components/RunTimeBreakdown';
import type { RunTiming } from '../types/runs';

const timing: RunTiming = {
  totalMs: 2_313_000,
  parts: { modelMs: 1_780_000, toolsMs: 44_000, siteMs: 221_000, ownerMs: 268_000, otherMs: 0 },
  models: [{ model: 'local:qwen', tiers: ['standard', 'frontier'], calls: 105, avgMs: 16_948 }],
  slowest: { model: 'local:qwen', tiers: ['standard', 'frontier'], calls: 105, avgMs: 16_948, slow: true },
};

describe('RunTimeBreakdown', () => {
  it('shows the total, each part with its share, and a bar segment per part that took time', () => {
    render(<RunTimeBreakdown timing={timing} live={false} />);
    expect(screen.getByRole('heading', { name: 'Where the time went: 38 min 33 s' })).toBeInTheDocument();
    expect(screen.getByTestId('time-model')).toHaveTextContent('Model thinking: 29 min 40 s (77 %)');
    expect(screen.getByTestId('time-tools')).toHaveTextContent('Browser and tools: 44 s (2 %)');
    expect(screen.getByTestId('time-site')).toHaveTextContent('Waiting for the site: 3 min 41 s (10 %)');
    expect(screen.getByTestId('time-owner')).toHaveTextContent('Waiting for you: 4 min 28 s (12 %)');
    expect(screen.getByTestId('time-bar-model')).toBeInTheDocument();
    expect(screen.queryByTestId('time-bar-other')).not.toBeInTheDocument();
  });

  it('names the slowest model, its tier and seconds per call, and says when it is slow', () => {
    render(<RunTimeBreakdown timing={timing} live />);
    expect(screen.getByRole('heading', { name: /Where the time went so far/ })).toBeInTheDocument();
    expect(screen.getByTestId('time-slowest')).toHaveTextContent('Slowest model: Standard and Frontier tier (local:qwen), 16.9 s per call over 105 calls. Runs on this model feel slow');
    expect(slowestText({ ...timing, slowest: { model: 'openai:luna', tiers: [], calls: 1, avgMs: 2_150, slow: false } })).toBe('Slowest model: openai:luna, 2.1 s per call over 1 call.');
  });

  it('shows nothing before the run started, and says when the model time was not measured', () => {
    const { container } = render(<RunTimeBreakdown timing={{ ...timing, totalMs: 0 }} live={false} />);
    expect(container).toBeEmptyDOMElement();
    render(<RunTimeBreakdown timing={{ ...timing, parts: { ...timing.parts, modelMs: null } }} live={false} />);
    expect(screen.getByTestId('time-model')).toHaveTextContent('Model thinking: not measured');
  });

  it('live (#1355): "Measuring…" before the first measure, then "so far" with a Live mark and a total that ticks between refreshes', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(<RunTimeBreakdown timing={null} live />);
      expect(screen.getByTestId('time-measuring')).toHaveTextContent('Where the time is going: measuring…');
      expect(screen.getByRole('progressbar', { name: 'Measuring where the time is going' })).toBeInTheDocument();
      expect(screen.getByTestId('live-mark')).toHaveTextContent('Live');
      rerender(<RunTimeBreakdown timing={{ ...timing, totalMs: 60_000 }} live />);
      expect(screen.getByTestId('time-total')).toHaveTextContent('Where the time went so far: 1 min');
      expect(screen.getByTestId('live-mark')).toHaveTextContent('Live · updates every 10 s');
      act(() => void vi.advanceTimersByTime(5_000));
      expect(screen.getByTestId('time-total')).toHaveTextContent('Where the time went so far: 1 min 5 s');
      // A fresh measure resets the tick.
      rerender(<RunTimeBreakdown timing={{ ...timing, totalMs: 70_000 }} live />);
      expect(screen.getByTestId('time-total')).toHaveTextContent('so far: 1 min 10 s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('once the run ended: no Live mark, and no "Measuring…" card without timing', () => {
    const { container } = render(<RunTimeBreakdown timing={null} live={false} />);
    expect(container).toBeEmptyDOMElement();
    render(<RunTimeBreakdown timing={timing} live={false} />);
    expect(screen.queryByTestId('live-mark')).not.toBeInTheDocument();
  });
});
