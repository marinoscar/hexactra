import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import DownloadOutlinedIcon from '@mui/icons-material/DownloadOutlined';
import FolderZipOutlinedIcon from '@mui/icons-material/FolderZipOutlined';
import ImageOutlinedIcon from '@mui/icons-material/ImageOutlined';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import PictureAsPdfOutlinedIcon from '@mui/icons-material/PictureAsPdfOutlined';
import ScheduleIcon from '@mui/icons-material/Schedule';
import TableChartOutlinedIcon from '@mui/icons-material/TableChartOutlined';
import type { SvgIconComponent } from '@mui/icons-material';
import { Box, IconButton, Tooltip, Typography } from '@mui/material';

import { formatBytes } from '../ui';
import type { AgentFile } from './api';
import { FileMismatchNote } from './FileList';
import { msLeft, sourceLabel, timeLeft, typeLabel } from './model';

/** Below this, "deleted in …" is shown in the warning colour. */
export const FILE_SOON_MS = 60 * 60_000;
/** The block's width from which the actions sit at the end of the row instead of under its facts. */
export const FILE_ROW_WIDE_PX = 440;

/** An icon for a file's type: the picture a person recognises before reading the name. */
export function fileTypeIcon(contentType: string): SvgIconComponent {
  const t = contentType.toLowerCase().split(';')[0]!.trim();
  if (t === 'application/pdf') return PictureAsPdfOutlinedIcon;
  if (t.startsWith('image/')) return ImageOutlinedIcon;
  if (t === 'text/csv' || t.includes('spreadsheet') || t === 'application/vnd.ms-excel') return TableChartOutlinedIcon;
  if (t === 'application/zip' || t.includes('compressed')) return FolderZipOutlinedIcon;
  if (t.startsWith('text/') || t.includes('word') || t === 'application/json') return DescriptionOutlinedIcon;
  return InsertDriveFileOutlinedIcon;
}

export interface FileRowsProps {
  files: readonly AgentFile[];
  /** The current moment (epoch milliseconds): "deleted in …" is counted from it. */
  now: number;
  /** `files:download`. */
  canDownload?: boolean;
  /** `files:delete`. */
  canDelete?: boolean;
  onDownload: (file: AgentFile) => void;
  onDelete: (file: AgentFile) => void;
  onDetails?: (file: AgentFile) => void;
  /** The id of the file an action is running on: its buttons are disabled. */
  busyId?: string | null;
  'aria-label'?: string;
}

/**
 * A short list of files as rows that fit the box they are in (#1232): a type icon, the name, one line of facts (type, size, where it came
 * from), the time left, and Details, Download and Delete. The layout follows the list's OWN width (a container query), not the window's,
 * so it reads the same in the run page's side pane on a desktop as on a phone: in a narrow box the actions sit under the facts, from
 * {@link FILE_ROW_WIDE_PX} at the end of the row. Never a table and never a sideways scroll. A name is text and is never cut; each action
 * names the file it acts on.
 */
export function FileRows({ files, now, canDownload = false, canDelete = false, onDownload, onDelete, onDetails, busyId = null, ...rest }: FileRowsProps) {
  const wide = `@container (min-width: ${FILE_ROW_WIDE_PX}px)`;
  const target = { width: { xs: 44, md: 40 }, height: { xs: 44, md: 40 } };
  return (
    <Box
      component="ul"
      aria-label={rest['aria-label'] ?? 'Files'}
      sx={{ listStyle: 'none', m: 0, p: 0, minWidth: 0, containerType: 'inline-size', border: 1, borderColor: 'divider', borderRadius: 2, bgcolor: 'background.paper', overflow: 'hidden' }}
    >
      {files.map((file) => {
        const Icon = fileTypeIcon(file.contentType);
        const busy = busyId === file.id;
        const soon = msLeft(file.expiresAt, now) < FILE_SOON_MS;
        const facts = [typeLabel(file.contentType), formatBytes(file.size), sourceLabel(file.source), file.originDomain].filter(Boolean).join(' · ');
        return (
          <Box
            component="li"
            key={file.id}
            data-testid="file-row"
            sx={{
              display: 'grid',
              gridTemplateColumns: '40px minmax(0, 1fr)',
              gridTemplateAreas: '"icon main" ". actions"',
              columnGap: 1.5,
              rowGap: 0.5,
              alignItems: 'start',
              px: 1.5,
              py: 1.25,
              '& + &': { borderTop: 1, borderColor: 'divider' },
              [wide]: { gridTemplateColumns: '40px minmax(0, 1fr) auto', gridTemplateAreas: '"icon main actions"', alignItems: 'center' },
            }}
          >
            <Box aria-hidden sx={{ gridArea: 'icon', width: 40, height: 40, borderRadius: 1.5, display: 'grid', placeItems: 'center', bgcolor: 'action.hover', color: 'primary.main' }}>
              <Icon fontSize="small" />
            </Box>
            <Box sx={{ gridArea: 'main', minWidth: 0 }}>
              {/* Breaks only where it must: a long name wraps, it is never cut into fragments or hidden. */}
              <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: 'anywhere', lineHeight: 1.4 }} data-testid="file-name">
                {file.name}
              </Typography>
              <Typography variant="caption" color="text.secondary" component="p" sx={{ overflowWrap: 'anywhere', mt: 0.25 }} data-testid="file-facts">
                {facts}
              </Typography>
              <Typography
                variant="caption"
                component="p"
                color={soon ? 'warning.main' : 'text.secondary'}
                sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.25, fontWeight: soon ? 600 : undefined }}
                data-testid="file-time-left"
              >
                <ScheduleIcon aria-hidden sx={{ fontSize: 14 }} />
                {timeLeft(file.expiresAt, now)}
              </Typography>
              <FileMismatchNote file={file} />
            </Box>
            <Box sx={{ gridArea: 'actions', display: 'flex', justifyContent: 'flex-end', gap: 0.5, ml: -1, [wide]: { ml: 0 } }}>
              {onDetails && (
                <Tooltip title="Details">
                  <IconButton aria-label={`Details of ${file.name}`} onClick={() => onDetails(file)} sx={target}>
                    <InfoOutlinedIcon />
                  </IconButton>
                </Tooltip>
              )}
              {canDownload && (
                <Tooltip title="Download">
                  <span>
                    <IconButton aria-label={`Download ${file.name}`} disabled={busy} onClick={() => onDownload(file)} sx={target}>
                      <DownloadOutlinedIcon />
                    </IconButton>
                  </span>
                </Tooltip>
              )}
              {canDelete && (
                <Tooltip title="Delete">
                  <span>
                    <IconButton aria-label={`Delete ${file.name}`} color="error" disabled={busy} onClick={() => onDelete(file)} sx={target}>
                      <DeleteOutlineIcon />
                    </IconButton>
                  </span>
                </Tooltip>
              )}
            </Box>
          </Box>
        );
      })}
    </Box>
  );
}
