// Fleet shows each node's agent against what the console needs, and its automatic updates (E59.5, #1296).
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { NodeVersionChip, nodeVersionView } from '../components/fleet/NodeVersionChip';
import type { FleetNodeVersion } from '../types/fleet';

const v = (o: Partial<FleetNodeVersion> = {}): FleetNodeVersion => ({
  level: 1,
  build: 'abc1234def',
  requiredLevel: 1,
  latestLevel: 1,
  autoUpdate: 'on',
  lastResult: 'current',
  lastAt: null,
  updating: false,
  status: 'current',
  ...o,
});

describe('NodeVersionChip', () => {
  it('says current, updating, outdated, failed or pending, with how it updates', () => {
    expect(nodeVersionView(v())).toMatchObject({ label: 'Agent current', color: 'success' });
    expect(nodeVersionView(v()).hint).toMatch(/Updates itself between runs, never during one\..*Build abc1234\./);
    expect(nodeVersionView(v({ updating: true }))).toMatchObject({ label: 'Updating…', color: 'info' });
    const old = nodeVersionView(v({ level: null, status: 'outdated', autoUpdate: 'unavailable' }));
    expect(old).toMatchObject({ label: 'Agent outdated', color: 'warning' });
    expect(old.hint).toMatch(/run `hexactra agent update` on the node once/);
    expect(nodeVersionView(v({ lastResult: 'failed' })).label).toBe('Update failed');
    expect(nodeVersionView(v({ status: 'update_available', autoUpdate: 'paused' })).hint).toMatch(/paused/);
  });

  it('shows nothing for an older server or the bundled container', () => {
    const { container } = render(<NodeVersionChip host={{ node: null, mode: 'unattended' }} />);
    expect(container).toBeEmptyDOMElement();
    const c = render(<NodeVersionChip host={{ node: v(), mode: 'container' }} />);
    expect(c.container).toBeEmptyDOMElement();
    render(<NodeVersionChip host={{ node: v({ status: 'outdated', level: null }), mode: 'unattended' }} />);
    expect(screen.getByText('Agent outdated')).toBeInTheDocument();
  });
});
