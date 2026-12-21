// The composer's attachment tray (#1603): the files being given with one chat message, drawn inside the composer's pill above the
// text. One row that scrolls sideways and never wraps: an image is a small thumbnail, any other file a chip with its name and size.
// Each item can be removed (or its upload cancelled); progress, the reason a file was not added and the notice stay reachable.
//
// The "New run" dialog and a task's file parameter keep the full list (`UploadList`); this is the compact form for the chat only.
// A file's name is shown as text only; an image's thumbnail is drawn from the picked file on this page and is never sent anywhere.
import CloseIcon from '@mui/icons-material/Close';
import ImageOutlinedIcon from '@mui/icons-material/ImageOutlined';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import { Box, CircularProgress, IconButton, LinearProgress, Tooltip, Typography } from '@mui/material';
import { useEffect, useId, useState } from 'react';

import { formatBytes } from '../ui';
import { visuallyHidden } from './FileUploads';
import type { GivenFiles } from './givenFiles';
import type { UploadItem } from './useFileUpload';

const STATUS_TEXT: Record<UploadItem['status'], string> = { waiting: 'Waiting', uploading: 'Uploading', done: 'Added', failed: 'Not added', cancelled: 'Cancelled' };

/** A 44 px tap target around a smaller drawn button: the hit area grows, the drawing does not. */
const hitArea = (px: number) => ({ '&::before': { content: '""', position: 'absolute', inset: -Math.max(0, (44 - px) / 2) } }) as const;

/** An object URL for a picked image, revoked when the item goes. Null where the browser cannot make one (a test's jsdom). */
function useObjectUrl(file: File | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file || typeof URL.createObjectURL !== 'function') return;
    const made = URL.createObjectURL(file);
    setUrl(made);
    return () => {
      URL.revokeObjectURL(made);
      setUrl(null);
    };
  }, [file]);
  return url;
}

const isImage = (item: UploadItem) => item.type.startsWith('image/');

function TrayItem({ item, onCancel, onDismiss }: { item: UploadItem; onCancel: () => void; onDismiss: () => void }) {
  const describedBy = useId();
  const active = item.status === 'waiting' || item.status === 'uploading';
  const failed = item.status === 'failed';
  const percent = Math.round(item.progress * 100);
  const image = isImage(item);
  const url = useObjectUrl(image ? item.source : null);
  const status = failed && item.error ? item.error : `${STATUS_TEXT[item.status]} · ${formatBytes(item.size)}${item.status === 'uploading' ? ` · ${percent}%` : ''}`;
  const removeLabel = active ? `Cancel the upload of ${item.name}` : `Remove ${item.name}`;
  const onRemove = active ? onCancel : onDismiss;
  const tone = failed ? 'error.main' : 'divider';

  const body = image ? (
    <Box
      sx={{ position: 'relative', width: 44, height: 44, borderRadius: '12px', border: 1, borderColor: failed ? 'error.main' : 'transparent', bgcolor: 'action.selected', display: 'flex', alignItems: 'center', justifyContent: 'center', color: failed ? 'error.main' : 'text.secondary' }}
    >
      {url ? (
        <Box component="img" src={url} alt={item.name} sx={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '11px', display: 'block', opacity: active ? 0.55 : 1 }} />
      ) : (
        <ImageOutlinedIcon aria-label={item.name} role="img" />
      )}
      {active && (
        <CircularProgress
          size={24}
          thickness={5}
          variant={item.status === 'waiting' ? 'indeterminate' : 'determinate'}
          value={item.status === 'waiting' ? undefined : percent}
          aria-label={`Uploading ${item.name}`}
          sx={{ position: 'absolute', top: 10, left: 10 }}
        />
      )}
      <IconButton
        aria-label={removeLabel}
        aria-describedby={describedBy}
        onClick={onRemove}
        sx={{ position: 'absolute', top: -6, right: -6, width: 22, height: 22, p: 0, bgcolor: 'background.default', border: 1, borderColor: 'divider', color: 'text.primary', '&:hover': { bgcolor: 'background.default' }, ...hitArea(22) }}
      >
        <CloseIcon sx={{ fontSize: 13 }} />
      </IconButton>
    </Box>
  ) : (
    <Box
      sx={{ position: 'relative', overflow: 'hidden', display: 'flex', alignItems: 'center', gap: 1, height: 44, boxSizing: 'border-box', pl: '10px', pr: '2px', border: 1, borderColor: tone, borderRadius: '12px', bgcolor: 'background.default' }}
    >
      <InsertDriveFileOutlinedIcon sx={{ fontSize: 20, color: failed ? 'error.main' : 'primary.main', flex: 'none' }} aria-hidden />
      <Box sx={{ minWidth: 0, display: 'flex', flexDirection: 'column', lineHeight: 1.25 }}>
        <Typography component="span" sx={{ fontSize: 13, maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', lineHeight: 1.3 }}>
          {item.name}
        </Typography>
        <Typography component="span" aria-hidden sx={{ fontSize: 11.5, color: failed ? 'error.main' : 'text.secondary', whiteSpace: 'nowrap', lineHeight: 1.3 }}>
          {failed ? STATUS_TEXT.failed : item.status === 'uploading' ? `${percent}%` : item.status === 'done' ? formatBytes(item.size) : STATUS_TEXT[item.status]}
        </Typography>
      </Box>
      <IconButton aria-label={removeLabel} aria-describedby={describedBy} onClick={onRemove} sx={{ width: 30, height: 30, flex: 'none', color: 'text.secondary', ...hitArea(30) }}>
        <CloseIcon sx={{ fontSize: 16 }} />
      </IconButton>
      {active && (
        <LinearProgress
          aria-label={`Uploading ${item.name}`}
          variant={item.status === 'waiting' ? 'indeterminate' : 'determinate'}
          value={item.status === 'waiting' ? undefined : percent}
          sx={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 2 }}
        />
      )}
    </Box>
  );

  return (
    <Box component="li" sx={{ flex: 'none', display: 'flex' }} data-status={item.status}>
      <Tooltip title={failed ? status : ''} disableHoverListener={!failed} disableFocusListener={!failed} disableTouchListener={!failed}>
        {body}
      </Tooltip>
      <Box component="span" id={describedBy} sx={visuallyHidden}>
        {status}
      </Box>
    </Box>
  );
}

/**
 * The files attached to a chat message, for the composer's pill: one row, scrolling sideways. Absent (null) while nothing is attached
 * and there is nothing to say. The upload's announcements reach a screen reader through a polite live region, as in `UploadList`.
 */
export function AttachmentTray({ given, title = 'Files attached to your message' }: { given: GivenFiles; title?: string }) {
  const { upload, notice } = given;
  if (upload.items.length === 0 && !notice) return null;
  return (
    <Box data-testid="attachment-tray">
      <Box role="status" aria-live="polite" sx={visuallyHidden} data-testid="upload-announcement">
        {upload.announcement}
      </Box>
      {upload.items.length > 0 && (
        <Box
          component="ul"
          aria-label={title}
          sx={{
            listStyle: 'none',
            m: 0,
            p: '8px 8px 2px 5px',
            display: 'flex',
            gap: 1,
            overflowX: 'auto',
            overflowY: 'hidden',
            scrollbarWidth: 'none',
            '&::-webkit-scrollbar': { display: 'none' },
          }}
        >
          {upload.items.map((item) => (
            <TrayItem key={item.key} item={item} onCancel={() => upload.cancel(item.key)} onDismiss={() => upload.dismiss(item.key)} />
          ))}
        </Box>
      )}
      {notice && (
        <Typography variant="caption" color="text.secondary" role="status" component="p" sx={{ px: 1, pt: 0.5, overflowWrap: 'anywhere' }}>
          {notice}
        </Typography>
      )}
    </Box>
  );
}
