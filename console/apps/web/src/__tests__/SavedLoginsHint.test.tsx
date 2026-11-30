// The saved-logins hint on a handoff card (E58.9, #1223): a task with "Use my saved logins" off, while the owner keeps saved logins, asked the
// owner to sign in. The card says how the next runs sign in by themselves: one link to the task's setting.
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';

import { QuestionAnswerForm } from '../components/QuestionAnswerForm';
import type { AskedQuestion } from '../components/questions';

const base: AskedQuestion = { kind: 'login', input: 'credentials', options: null, constraints: null, confirmLabel: null, denyLabel: null, risk: null, viewerUrl: null };
const mount = (q: Partial<AskedQuestion>) =>
  render(
    <MemoryRouter>
      <QuestionAnswerForm question={{ ...base, ...q }} onSubmit={vi.fn()} />
    </MemoryRouter>,
  );

describe('the saved-logins hint (E58.9)', () => {
  it('links to the task\'s "Use my saved logins" setting', () => {
    mount({ hint: { kind: 'saved_logins_off', taskId: 'task-1' } });
    const line = screen.getByTestId('question-saved-logins-hint');
    expect(within(line).getByRole('link', { name: 'Turn on Use my saved logins for this task' })).toHaveAttribute('href', '/tasks/task-1/edit');
  });

  it('a takeover card shows it too', () => {
    mount({ input: 'takeover', hint: { kind: 'saved_logins_off', taskId: 'task-2' } });
    expect(screen.getByTestId('question-saved-logins-hint')).toBeInTheDocument();
  });

  it('no hint, no line', () => {
    mount({ hint: null });
    expect(screen.queryByTestId('question-saved-logins-hint')).not.toBeInTheDocument();
  });
});
