// The run plan on the run page (E60.3, #1335): progress, item marks, the item in progress highlighted while live, a blocked item's reason,
// the steps an item covered, "Not done" once the run ended, the plan history, collapsing; no plan, no panel.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { RunPlanPanel, planProgressText, stepsText } from '../runPlan/RunPlanPanel';
import type { RunPlan } from '../types/runs';

const PLAN: RunPlan = {
  version: 4,
  done: 1,
  total: 4,
  items: [
    { id: 'p1', text: 'Read the profile', status: 'done', note: null, startSeq: 2, endSeq: 5 },
    { id: 'p2', text: 'Read Experience', status: 'doing', note: null, startSeq: 6, endSeq: null },
    { id: 'p3', text: 'Read Volunteering', status: 'blocked', note: 'Section hidden', startSeq: 9, endSeq: 9 },
    { id: 'p4', text: 'Write the document', status: 'pending', note: null, startSeq: null, endSeq: null },
  ],
};
const STEPS = [
  { seq: 1, kind: 'plan', summary: 'Plan set: 4 items (0 of 4 done).' },
  { seq: 2, kind: 'action', summary: 'navigate' },
  { seq: 5, kind: 'plan', summary: 'Plan p1 done: Read the profile (1 of 4 done).' },
];

describe('RunPlanPanel', () => {
  it('renders nothing without a plan', () => {
    const { container } = render(<RunPlanPanel plan={null} live />);
    expect(container).toBeEmptyDOMElement();
    expect(render(<RunPlanPanel plan={{ ...PLAN, items: [] }} live />).container).toBeEmptyDOMElement();
  });

  it('shows the progress, each item with its state, the current item and the steps it covered', () => {
    render(<RunPlanPanel plan={PLAN} live steps={STEPS} />);
    const panel = screen.getByRole('region', { name: 'Plan' });
    expect(within(panel).getByTestId('run-plan-progress')).toHaveTextContent('1 of 4 done · Read Experience');
    expect(within(panel).getByRole('progressbar', { name: '1 of 4 plan items done' })).toHaveAttribute('aria-valuenow', '25');
    expect(screen.getByTestId('plan-item-p2')).toHaveAttribute('aria-current', 'step');
    expect(within(screen.getByTestId('plan-item-p3')).getByText('Section hidden')).toBeInTheDocument();
    expect(within(screen.getByTestId('plan-item-p1')).getByRole('button', { name: 'steps 2–5' })).toBeInTheDocument();
    expect(within(screen.getByTestId('plan-item-p4')).queryByRole('button')).not.toBeInTheDocument();
    // While live nothing is flagged as not done.
    expect(screen.queryByText('Not done')).not.toBeInTheDocument();
  });

  it('flags items left open once the run ended', () => {
    render(<RunPlanPanel plan={PLAN} live={false} />);
    expect(within(screen.getByTestId('plan-item-p2')).getByText('Not done')).toBeInTheDocument();
    expect(within(screen.getByTestId('plan-item-p4')).getByText('Not done')).toBeInTheDocument();
    expect(within(screen.getByTestId('plan-item-p3')).queryByText('Not done')).not.toBeInTheDocument();
    expect(screen.getByTestId('plan-item-p2')).not.toHaveAttribute('aria-current');
  });

  it('folds the plan history and the plan itself', () => {
    render(<RunPlanPanel plan={PLAN} live steps={STEPS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Plan history (2)' }));
    expect(screen.getByText('Step 5: Plan p1 done: Read the profile (1 of 4 done).')).toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Hide the plan' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: 'Show the plan' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('words the progress and the steps', () => {
    expect(planProgressText({ ...PLAN, items: PLAN.items.map((i) => ({ ...i, status: 'done' as const })), done: 4 })).toBe('4 of 4 done');
    expect(stepsText(PLAN.items[1]!)).toBe('from step 6');
    expect(stepsText(PLAN.items[2]!)).toBe('step 9');
    expect(stepsText(PLAN.items[3]!)).toBeNull();
  });

  it('live (#1355): a Live mark, a spinner on the item in progress and a bar with done and in progress; none of it once ended', () => {
    const { rerender } = render(<RunPlanPanel plan={PLAN} live steps={STEPS} />);
    expect(within(screen.getByTestId('run-plan')).getByTestId('live-mark')).toHaveTextContent('Live');
    expect(within(screen.getByTestId('plan-item-p2')).getByTestId('plan-doing-spinner')).toBeInTheDocument();
    const bar = screen.getByTestId('run-plan-bar');
    expect(bar.className).toMatch(/MuiLinearProgress-buffer/);
    rerender(<RunPlanPanel plan={PLAN} live={false} steps={STEPS} />);
    expect(screen.queryByTestId('live-mark')).not.toBeInTheDocument();
    expect(screen.queryByTestId('plan-doing-spinner')).not.toBeInTheDocument();
    expect(screen.getByTestId('run-plan-bar').className).toMatch(/MuiLinearProgress-determinate/);
  });
});

