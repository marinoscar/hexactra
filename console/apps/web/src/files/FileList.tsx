import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import DownloadOutlinedIcon from '@mui/icons-material/DownloadOutlined';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import WarningAmberOutlinedIcon from '@mui/icons-material/WarningAmberOutlined';
import { Box, Chip, IconButton, Link, Paper, Stack, Tooltip, Typography } from '@mui/material';
import type { ReactNode } from 'react';
import { Link as RouterLink } from 'react-router-dom';

import { ResponsiveList, formatBytes, type Column } from '../ui';
import type { AgentFile } from './api';
import { visuallyHidden } from './FileUploads';
import { sourceLabel, timeLeft, typeLabel } from './model';

/** Where a file came from, as a chip: "Downloaded", "Added by you", "From an account", "From mail", "From a tool", "From the web". */
export function FileSourceChip({ source }: { source: string }) {
  return <Chip size="small" variant="outlined" label={sourceLabel(source)} />;
}

/** The run or chat a file came from, as a link built from the server's id (never from the file's name); nothing for the owner's own file. */
export function FileOriginLink({ file }: { file: Pick<AgentFile, 'runId' | 'chatId'> }) {
  if (file.runId) {
    return (
      <Link component={RouterLink} to={`/runs/${encodeURIComponent(file.runId)}`} underline="hover">
        Run {file.runId.slice(0, 8)}
      </Link>
    );
  }
  if (file.chatId) {
    return (
      <Link component={RouterLink} to={`/chat/${encodeURIComponent(file.chatId)}`} underline="hover">
        Chat
      </Link>
    );
  }
  return null;
}

/** "The content is a PDF, which does not match the name": a file whose bytes are not what its extension says. */
export function FileMismatchNote({ file }: { file: Pick<AgentFile, 'mismatch' | 'contentType'> }) {
  if (!file.mismatch) return null;
  return (
    <Typography variant="caption" color="warning.main" component="p" sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.5, mt: 0.25, overflowWrap: 'anywhere' }} data-testid="file-mismatch">
      <WarningAmberOutlinedIcon aria-hidden sx={{ fontSize: 16, mt: '1px', flexShrink: 0 }} />
      <span>The content is {typeLabel(file.contentType)}, which does not match the name. Open it with care.</span>
    </Typography>
  );
}

export interface FileListProps {
  files: readonly AgentFile[];
  /** The current moment (epoch milliseconds): "deleted in …" is counted from it, so a ticking `now` updates every row. */
  now: number;
  /** `files:download`. */
  canDownload?: boolean;
  /** `files:delete`. */
  canDelete?: boolean;
  onDownload: (file: AgentFile) => void;
  onDelete: (file: AgentFile) => void;
  /** Opens the file's details. */
  onDetails?: (file: AgentFile) => void;
  /** The id of the file an action is running on: its buttons are disabled. */
  busyId?: string | null;
  /** Leave out the run or chat column (the list is already one run's). */
  hideOrigin?: boolean;
  footer?: ReactNode;
  'aria-label'?: string;
}

/**
 * The stored files: a table at 900 px and up, cards below (`ResponsiveList`). Name, type, size, source, the site, the run or chat it came
 * from and the time left, with Details, Download and Delete on each. A name is rendered as text, and each action names the file it acts on.
 */
export function FileList({ files, now, canDownload = false, canDelete = false, onDownload, onDelete, onDetails, busyId = null, hideOrigin = false, footer, ...rest }: FileListProps) {
  const actions = (file: AgentFile) => {
    const busy = busyId === file.id;
    return (
      <Stack direction="row" sx={{ flexShrink: 0, justifyContent: 'flex-end' }}>
        {onDetails && (
          <Tooltip title="Details">
            <IconButton aria-label={`Details of ${file.name}`} onClick={() => onDetails(file)} sx={{ width: { xs: 44, md: 40 }, height: { xs: 44, md: 40 } }}>
              <InfoOutlinedIcon />
            </IconButton>
          </Tooltip>
        )}
        {canDownload && (
          <Tooltip title="Download">
            <span>
              <IconButton aria-label={`Download ${file.name}`} disabled={busy} onClick={() => onDownload(file)} sx={{ width: { xs: 44, md: 40 }, height: { xs: 44, md: 40 } }}>
                <DownloadOutlinedIcon />
              </IconButton>
            </span>
          </Tooltip>
        )}
        {canDelete && (
          <Tooltip title="Delete">
            <span>
              <IconButton aria-label={`Delete ${file.name}`} color="error" disabled={busy} onClick={() => onDelete(file)} sx={{ width: { xs: 44, md: 40 }, height: { xs: 44, md: 40 } }}>
                <DeleteOutlineIcon />
              </IconButton>
            </span>
          </Tooltip>
        )}
      </Stack>
    );
  };

  const name = (file: AgentFile, inTable = false) => (
    <Box sx={{ minWidth: 0 }}>
      <Typography component="span" sx={{ fontWeight: 500, overflowWrap: 'anywhere' }} data-testid="file-name">
        {file.name}
      </Typography>
      {/* Between 900 and 1199 px the table has no room for the Type and From columns: they are a line under the name. */}
      {inTable && (
        <Typography variant="caption" color="text.secondary" component="p" sx={{ display: { xs: 'block', lg: 'none' }, overflowWrap: 'anywhere' }}>
          {typeLabel(file.contentType)}
          {!hideOrigin && (file.runId || file.chatId) && (
            <>
              {' · '}
              <FileOriginLink file={file} />
            </>
          )}
        </Typography>
      )}
      <FileMismatchNote file={file} />
    </Box>
  );

  /** The source chip, with the site the file came from under it. */
  const source = (file: AgentFile) => (
    <Box sx={{ minWidth: 0 }}>
      <FileSourceChip source={file.source} />
      {file.originDomain && (
        <Typography variant="caption" color="text.secondary" component="p" sx={{ mt: 0.25, maxWidth: 220, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
          {file.originDomain}
        </Typography>
      )}
    </Box>
  );

  const columns: Column<AgentFile>[] = [
    { key: 'name', header: 'Name', render: (f) => name(f, true), grow: true },
    { key: 'type', header: 'Type', render: (f) => typeLabel(f.contentType), hideBelow: 'lg' },
    { key: 'size', header: 'Size', render: (f) => formatBytes(f.size), align: 'right' },
    { key: 'source', header: 'Source and site', render: source },
    ...(hideOrigin ? [] : [{ key: 'origin', header: 'From', render: (f: AgentFile) => <FileOriginLink file={f} />, hideBelow: 'lg' } satisfies Column<AgentFile>]),
    { key: 'left', header: 'Time left', render: (f) => timeLeft(f.expiresAt, now) },
    { key: 'actions', header: <Box component="span" sx={visuallyHidden}>Actions</Box>, render: actions, align: 'right' },
  ];

  const card = (file: AgentFile) => (
    <Paper variant="outlined" sx={{ p: 1.5, minWidth: 0 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>{name(file)}</Box>
      </Stack>
      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5, overflowWrap: 'anywhere' }}>
        {typeLabel(file.contentType)} · {formatBytes(file.size)}
        {file.originDomain ? ` · ${file.originDomain}` : ''}
      </Typography>
      <Stack direction="row" spacing={1} useFlexGap sx={{ mt: 0.75, alignItems: 'center', flexWrap: 'wrap' }}>
        <FileSourceChip source={file.source} />
        {!hideOrigin && <FileOriginLink file={file} />}
      </Stack>
      <Stack direction="row" spacing={1} sx={{ mt: 0.5, alignItems: 'center', justifyContent: 'space-between' }}>
        <Typography variant="body2" color="text.secondary">
          {timeLeft(file.expiresAt, now)}
        </Typography>
        {actions(file)}
      </Stack>
    </Paper>
  );

  return <ResponsiveList items={files} columns={columns} renderCard={card} getKey={(f) => f.id} getLabel={(f) => f.name} footer={footer} aria-label={rest['aria-label'] ?? 'Files'} />;
}
