import CloseIcon from '@mui/icons-material/Close';
import UploadFileOutlinedIcon from '@mui/icons-material/UploadFileOutlined';
import { Box, Button, IconButton, LinearProgress, Paper, Stack, Typography, type ButtonProps } from '@mui/material';
import { useCallback, useId, useRef, useState, type DragEvent, type ReactNode } from 'react';

import { formatBytes } from '../ui';
import type { FileUpload, UploadItem } from './useFileUpload';

/**
 * A hidden file input and the function that opens it: for a button anywhere (a page header's action, a composer's attach button).
 * Render `input` once; call `open()` from the button. The input is not in the tab order: the button is the control.
 * `capture` opens a phone's camera instead of its picker (the composer's Camera row, #1603).
 */
export function useFilePicker(
  onFiles: (files: File[]) => void,
  { multiple = true, accept, capture, testId = 'file-picker-input' }: { multiple?: boolean; accept?: string; capture?: 'environment' | 'user'; testId?: string } = {},
) {
  const ref = useRef<HTMLInputElement | null>(null);
  const open = useCallback(() => ref.current?.click(), []);
  const input = (
    <input
      ref={ref}
      type="file"
      hidden
      multiple={multiple}
      accept={accept}
      capture={capture}
      tabIndex={-1}
      aria-hidden
      data-testid={testId}
      onChange={(e) => {
        const files = Array.from(e.target.files ?? []);
        // The same file can be picked again after a failure.
        e.target.value = '';
        if (files.length > 0) onFiles(files);
      }}
    />
  );
  return { open, input };
}

export interface FilePickerButtonProps extends Omit<ButtonProps, 'onClick'> {
  onFiles: (files: File[]) => void;
  multiple?: boolean;
  accept?: string;
  children?: ReactNode;
}

/** "Add file": a button that opens the browser's file picker. Reachable by keyboard like any button. */
export function FilePickerButton({ onFiles, multiple, accept, children = 'Add file', ...button }: FilePickerButtonProps) {
  const picker = useFilePicker(onFiles, { multiple, accept });
  return (
    <>
      <Button startIcon={<UploadFileOutlinedIcon />} {...button} onClick={picker.open} sx={{ minHeight: { xs: 44, sm: 'auto' }, ...button.sx }}>
        {children}
      </Button>
      {picker.input}
    </>
  );
}

/** For text only a screen reader reads. */
export const visuallyHidden = { border: 0, clip: 'rect(0 0 0 0)', height: '1px', margin: '-1px', overflow: 'hidden', padding: 0, position: 'absolute', whiteSpace: 'nowrap', width: '1px' } as const;

const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

export interface FileDropZoneProps {
  onFiles: (files: File[]) => void;
  /** No drop is taken (files are off, or the viewer may not add one). */
  disabled?: boolean;
  /** What the outline says while a file is held over it. */
  hint?: string;
  children: ReactNode;
}

/**
 * Takes files dropped on its children. Drag and drop is a shortcut for a mouse: the same action is always a button
 * (`FilePickerButton`), so nothing here is the only way to add a file.
 */
export function FileDropZone({ onFiles, disabled = false, hint = 'Drop the file to give it to your agent', children }: FileDropZoneProps) {
  const [over, setOver] = useState(false);
  // dragenter and dragleave fire for every child the pointer crosses: count them.
  const depth = useRef(0);
  if (disabled) return <>{children}</>;
  return (
    <Box
      data-testid="file-drop-zone"
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth.current += 1;
        setOver(true);
      }}
      onDragOver={(e) => {
        if (hasFiles(e)) e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth.current = 0;
        setOver(false);
        const files = Array.from(e.dataTransfer.files ?? []);
        if (files.length > 0) onFiles(files);
      }}
      sx={{ position: 'relative', borderRadius: 1, outline: over ? '2px dashed' : 'none', outlineColor: 'primary.main', outlineOffset: 4 }}
    >
      {children}
      {over && (
        <Box
          aria-hidden
          sx={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', p: 2, textAlign: 'center', bgcolor: 'action.hover', backdropFilter: 'blur(1px)', borderRadius: 1, pointerEvents: 'none', typography: 'h6' }}
        >
          {hint}
        </Box>
      )}
    </Box>
  );
}

const STATUS_TEXT: Record<UploadItem['status'], string> = { waiting: 'Waiting', uploading: 'Uploading', done: 'Added', failed: 'Not added', cancelled: 'Cancelled' };

function UploadLine({ item, onCancel, onDismiss }: { item: UploadItem; onCancel: () => void; onDismiss: () => void }) {
  const id = useId();
  const active = item.status === 'waiting' || item.status === 'uploading';
  const percent = Math.round(item.progress * 100);
  return (
    <Box component="li" sx={{ py: 1, minWidth: 0 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography id={id} variant="body2" sx={{ overflowWrap: 'anywhere', fontWeight: 500 }}>
            {item.name}
          </Typography>
          <Typography variant="caption" color={item.status === 'failed' ? 'error' : 'text.secondary'} component="p" sx={{ overflowWrap: 'anywhere' }}>
            {item.status === 'failed' && item.error ? item.error : `${STATUS_TEXT[item.status]} · ${formatBytes(item.size)}${item.status === 'uploading' ? ` · ${percent}%` : ''}`}
          </Typography>
        </Box>
        {active ? (
          <Button size="small" onClick={onCancel} aria-label={`Cancel the upload of ${item.name}`} sx={{ flexShrink: 0, minHeight: { xs: 44, sm: 'auto' } }}>
            Cancel
          </Button>
        ) : (
          <IconButton onClick={onDismiss} aria-label={`Dismiss ${item.name}`} sx={{ flexShrink: 0, width: 44, height: 44 }}>
            <CloseIcon fontSize="small" />
          </IconButton>
        )}
      </Stack>
      {active && (
        <LinearProgress
          aria-labelledby={id}
          variant={item.status === 'waiting' ? 'indeterminate' : 'determinate'}
          value={item.status === 'waiting' ? undefined : percent}
          sx={{ mt: 0.5, borderRadius: 1 }}
        />
      )}
    </Box>
  );
}

/**
 * The uploads in progress and their outcomes: a progress bar and Cancel per file, the reason in plain words when one fails. Progress is
 * announced through a polite live region (quarters and the outcome), so a screen reader hears it without the bar being read on every byte.
 */
export function UploadList({ upload, title = 'Uploads' }: { upload: FileUpload; title?: string }) {
  return (
    <>
      <Box role="status" aria-live="polite" sx={visuallyHidden} data-testid="upload-announcement">
        {upload.announcement}
      </Box>
      {upload.items.length > 0 && (
        <Paper variant="outlined" sx={{ px: 2, py: 0.5, mb: 2 }}>
          <Box component="ul" aria-label={title} sx={{ listStyle: 'none', p: 0, m: 0, '& > li + li': { borderTop: 1, borderColor: 'divider' } }}>
            {upload.items.map((item) => (
              <UploadLine key={item.key} item={item} onCancel={() => upload.cancel(item.key)} onDismiss={() => upload.dismiss(item.key)} />
            ))}
          </Box>
        </Paper>
      )}
    </>
  );
}
