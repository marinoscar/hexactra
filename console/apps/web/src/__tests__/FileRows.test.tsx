// The run page's file rows (#1232): one row per file that fits the block it is in, never a table, with the facts on one line, the time
// left (in the warning colour under an hour), and the actions naming their file.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { AgentFile } from '../files/api';
import { FILE_SOON_MS, FileRows, fileTypeIcon } from '../files/FileRows';

const NOW = Date.parse('2026-11-30T12:00:00Z');
let n = 0;
function file(over: Partial<AgentFile> = {}): AgentFile {
  n += 1;
  return {
    id: `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`,
    handle: `file_${String(n).padStart(10, '0')}`,
    name: 'ATT_Bill_8452_Nov2026.pdf',
    contentType: 'application/pdf',
    mismatch: false,
    size: 666 * 1024,
    sha256: 'ab'.repeat(32),
    source: 'download',
    runId: null,
    chatId: null,
    originDomain: 'att.com',
    state: 'ready',
    failureCode: null,
    createdAt: new Date(NOW - 60_000).toISOString(),
    expiresAt: new Date(NOW + 24 * 3_600_000 - 60_000).toISOString(),
    ...over,
  } as AgentFile;
}

function rows(files: AgentFile[], handlers: Partial<Record<'onDownload' | 'onDelete' | 'onDetails', (f: AgentFile) => void>> = {}) {
  const onDownload = handlers.onDownload ?? vi.fn();
  const onDelete = handlers.onDelete ?? vi.fn();
  const onDetails = handlers.onDetails ?? vi.fn();
  render(<FileRows files={files} now={NOW} canDownload canDelete onDownload={onDownload} onDelete={onDelete} onDetails={onDetails} aria-label="Files of this run" />);
  return { onDownload, onDelete, onDetails };
}

describe('FileRows', () => {
  it('is a list, not a table: the whole name, one line of facts and the time left in each row', () => {
    rows([file()]);
    expect(screen.queryByRole('table')).toBeNull();
    const list = screen.getByRole('list', { name: 'Files of this run' });
    const row = within(list).getByTestId('file-row');
    expect(within(row).getByTestId('file-name')).toHaveTextContent('ATT_Bill_8452_Nov2026.pdf');
    expect(within(row).getByTestId('file-facts')).toHaveTextContent('PDF · 666 KB · Downloaded · att.com');
    expect(within(row).getByTestId('file-time-left')).toHaveTextContent('deleted in 23 h 59 min');
  });

  it('each action names its file and acts on it', () => {
    const f = file();
    const h = rows([f]);
    fireEvent.click(screen.getByRole('button', { name: `Details of ${f.name}` }));
    fireEvent.click(screen.getByRole('button', { name: `Download ${f.name}` }));
    fireEvent.click(screen.getByRole('button', { name: `Delete ${f.name}` }));
    expect(h.onDetails).toHaveBeenCalledWith(f);
    expect(h.onDownload).toHaveBeenCalledWith(f);
    expect(h.onDelete).toHaveBeenCalledWith(f);
  });

  it('says a file is about to go in the warning colour, under an hour', () => {
    rows([file({ name: 'soon.pdf', expiresAt: new Date(NOW + FILE_SOON_MS - 60_000).toISOString() }), file({ name: 'later.pdf' })]);
    const [soon, later] = screen.getAllByTestId('file-time-left');
    expect(soon).toHaveTextContent('deleted in 59 min');
    expect(getComputedStyle(soon!).fontWeight).toBe('600');
    expect(getComputedStyle(later!).fontWeight).not.toBe('600');
  });

  it('a file with no site leaves it out of the facts; a content that does not match the name says so', () => {
    rows([file({ name: 'notes.txt', contentType: 'text/plain', size: 812, source: 'owner', originDomain: null }), file({ name: 'invoice.pdf', contentType: 'application/zip', mismatch: true })]);
    const [first, second] = screen.getAllByTestId('file-row');
    expect(within(first!).getByTestId('file-facts')).toHaveTextContent(/^Text · 812 B · Added by you$/);
    expect(within(second!).getByTestId('file-mismatch')).toBeInTheDocument();
  });

  it('without the permissions there is no Download or Delete; disabled while busy', () => {
    const f = file();
    const { rerender } = render(<FileRows files={[f]} now={NOW} onDownload={vi.fn()} onDelete={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Delete/ })).toBeNull();
    rerender(<FileRows files={[f]} now={NOW} canDownload canDelete busyId={f.id} onDownload={vi.fn()} onDelete={vi.fn()} />);
    expect(screen.getByRole('button', { name: `Download ${f.name}` })).toBeDisabled();
    expect(screen.getByRole('button', { name: `Delete ${f.name}` })).toBeDisabled();
  });

  it('picks an icon a person recognises by type', () => {
    expect(fileTypeIcon('application/pdf')).not.toBe(fileTypeIcon('image/png'));
    expect(fileTypeIcon('text/csv')).toBe(fileTypeIcon('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'));
    expect(fileTypeIcon('application/octet-stream')).toBe(fileTypeIcon('application/x-unknown'));
  });
});
