import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useEffect, useState, type ReactNode } from 'react';

import { formatBytes, formatDateTime, useBreakpoint } from '../ui';
import { getFile, type AgentFile } from './api';
import { FileMismatchNote, FileOriginLink, FileSourceChip } from './FileList';
import { isGone, timeLeft, typeLabel } from './model';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <Typography component="dt" variant="body2" color="text.secondary">
        {label}
      </Typography>
      <Box component="dd" sx={{ m: 0, mb: 1.5, minWidth: 0, overflowWrap: 'anywhere', typography: 'body2' }}>
        {children}
      </Box>
    </>
  );
}

export interface FileDetailsDialogProps {
  /** The file to show; null closes the dialog. */
  file: AgentFile | null;
  now: number;
  onClose: () => void;
  /** The file is gone on the server (deleted or expired while the page was open). */
  onGone?: (file: AgentFile) => void;
  canDownload?: boolean;
  canDelete?: boolean;
  onDownload?: (file: AgentFile) => void;
  onDelete?: (file: AgentFile) => void;
}

/**
 * One file's details (`GET /api/files/{id}`): its handle (how you name it to the agent), type, size, where it came from, when it was
 * stored and when it is deleted, and its SHA-256. Read again from the server when it opens. Every value is text.
 */
export function FileDetailsDialog({ file, now, onClose, onGone, canDownload, canDelete, onDownload, onDelete }: FileDetailsDialogProps) {
  const { api } = usePlatformHost();
  const { isPhone } = useBreakpoint();
  const [fresh, setFresh] = useState<AgentFile | null>(null);
  const id = file?.id ?? null;

  useEffect(() => {
    setFresh(null);
    if (!id || !file) return;
    let alive = true;
    getFile(api, id)
      .then((got) => {
        if (alive) setFresh(got);
      })
      .catch((e: unknown) => {
        if (alive && isGone(e)) onGone?.(file);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, id]);

  const shown = fresh ?? file;
  return (
    <Dialog open={file !== null} onClose={onClose} fullWidth maxWidth="sm" fullScreen={isPhone} aria-labelledby="file-details-title">
      <DialogTitle id="file-details-title" sx={{ overflowWrap: 'anywhere' }}>
        {shown?.name}
      </DialogTitle>
      {shown && (
        <DialogContent>
          <Box component="dl" sx={{ m: 0 }}>
            <Row label="Handle">
              <Box component="code" sx={{ fontFamily: 'monospace' }}>
                {shown.handle}
              </Box>
              <Typography variant="caption" color="text.secondary" component="p">
                How you name this file to the agent.
              </Typography>
            </Row>
            <Row label="Type">
              {typeLabel(shown.contentType)}
              {typeLabel(shown.contentType) !== shown.contentType && <> ({shown.contentType})</>}
              <FileMismatchNote file={shown} />
            </Row>
            <Row label="Size">{formatBytes(shown.size)}</Row>
            <Row label="Source">
              <FileSourceChip source={shown.source} />
              {shown.originDomain && <> {shown.originDomain}</>}
            </Row>
            {(shown.runId || shown.chatId) && (
              <Row label="From">
                <FileOriginLink file={shown} />
              </Row>
            )}
            <Row label="Stored">{formatDateTime(shown.createdAt)}</Row>
            <Row label="Deleted">
              {formatDateTime(shown.expiresAt)} ({timeLeft(shown.expiresAt, now)})
            </Row>
            {shown.sha256 && (
              <Row label="SHA-256">
                <Box component="code" sx={{ fontFamily: 'monospace', fontSize: '0.8125rem' }}>
                  {shown.sha256}
                </Box>
              </Row>
            )}
          </Box>
        </DialogContent>
      )}
      <DialogActions sx={{ flexWrap: 'wrap', rowGap: 1 }}>
        {shown && canDelete && onDelete && (
          <Button color="error" onClick={() => onDelete(shown)}>
            Delete
          </Button>
        )}
        {shown && canDownload && onDownload && <Button onClick={() => onDownload(shown)}>Download</Button>}
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
}
