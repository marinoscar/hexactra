import { Alert, Box, Button, FormControlLabel, Paper, Stack, Switch, TextField, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useState } from 'react';

import { CardSkeleton, ErrorBanner, PageContainer, PageHeader, formatBytes, useApiAction } from '../ui';
import { wholeNumberError } from './RequestHistorySettingsPage';

/** The limits of the `files` system settings (apps/api/src/agent-files/agent-files.settings.ts). */
export const FILES_MAX_KEEP_HOURS = 720;
export const FILES_MAX_FILE_MB = 500;
/** The largest file an added tool may be given, in MB (E57.21; the API's `FILES_MAX_MCP_ARGUMENT_MB`). */
export const FILES_MAX_MCP_ARGUMENT_MB = 25;
export const FILES_MAX_OWNER_QUOTA_MB = 1_048_576;
/** One run may keep this many times the web limit in total (`WEB_FETCH_SAVE_RUN_FACTOR` of the API). */
export const WEB_FETCH_SAVE_RUN_FACTOR = 5;
/** Reading (E57.18, #1152): the least and the most characters a run and a call may read from files. */
export const FILES_MIN_READ_CHARS = 1_000;
export const FILES_MAX_READ_CHARS = 5_000_000;
export const FILES_MAX_READ_CALL_CHARS = 500_000;
/** Viewing (E58.18, #1247): the most file pages one run may see (the API's `FILES_MAX_VIEW_PAGES_PER_RUN`). */
export const FILES_MAX_VIEW_PAGES_PER_RUN = 500;

interface FilesSettings {
  enabled: boolean;
  keepHours: number;
  maxFileMb: number;
  ownerQuotaMb: number;
  /** The largest file `web_fetch` may keep from the public web (E57.22). */
  webFetchSaveMb: number;
  fileReadChars: number;
  fileReadCallChars: number;
  fileReadMaxMb: number;
  /** The largest stored file a tool of an added MCP server is given as an argument (E57.21). */
  mcpFileArgumentMb: number;
  /** The most PDF and image pages one run may see with file_view (E58.18). */
  viewPagesPerRun: number;
}
/** `GET /api/admin/files/settings`: the settings and what is stored right now, over every owner. */
interface FilesAdminSettings extends FilesSettings {
  usage: { files: number; bytes: number; owners: number };
}
interface Draft {
  enabled: boolean;
  hours: string;
  fileMb: string;
  quotaMb: string;
  readChars: string;
  readCallChars: string;
  readMb: string;
  webMb: string;
  mcpMb: string;
  viewPages: string;
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const toDraft = (s: FilesSettings): Draft => ({
  enabled: s.enabled,
  hours: String(s.keepHours),
  fileMb: String(s.maxFileMb),
  quotaMb: String(s.ownerQuotaMb),
  webMb: String(s.webFetchSaveMb),
  readChars: String(s.fileReadChars),
  readCallChars: String(s.fileReadCallChars),
  readMb: String(s.fileReadMaxMb),
  mcpMb: String(s.mcpFileArgumentMb),
  viewPages: String(s.viewPagesPerRun),
});

/** A whole number of characters between the least a read may be and `max`. */
function charsError(text: string, max: number): string | null {
  const n = Number(text);
  if (!text.trim() || !Number.isInteger(n)) return 'A whole number';
  if (n < FILES_MIN_READ_CHARS || n > max) return `From ${FILES_MIN_READ_CHARS.toLocaleString('en-US')} to ${max.toLocaleString('en-US')}`;
  return null;
}

/**
 * `/admin/settings/agent-files` (E57.3, #1136): whether the agent may hold files, how many hours a file is kept (24 by default),
 * the largest file and the storage one owner may hold, how much text a job may read from files (E57.18), with what is stored right now. Reads `GET /api/admin/files/settings`
 * (`system_settings:read`); writes `PUT` on the same path (`system_settings:write`). The hourly job `agent.files.retention`
 * enforces the hours.
 */
export function AgentFilesSettingsPage() {
  const { api, viewer } = usePlatformHost();
  const canWrite = viewer.hasPermission('system_settings:write');
  const action = useApiAction();
  const [stored, setStored] = useState<FilesAdminSettings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saved, setSaved] = useState(false);
  const { setError } = action;

  const load = useCallback(async () => {
    try {
      const s = await api.get<FilesAdminSettings>('/admin/files/settings');
      setStored(s);
      setDraft(toDraft(s));
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Could not load the settings');
    }
  }, [api, setError]);
  useEffect(() => {
    void load();
  }, [load]);

  const hoursError = draft ? wholeNumberError(draft.hours, FILES_MAX_KEEP_HOURS) : null;
  const fileError = draft ? wholeNumberError(draft.fileMb, FILES_MAX_FILE_MB) : null;
  const quotaError = draft ? wholeNumberError(draft.quotaMb, FILES_MAX_OWNER_QUOTA_MB) : null;
  const webError = draft ? wholeNumberError(draft.webMb, FILES_MAX_FILE_MB) : null;
  const readCharsError = draft ? charsError(draft.readChars, FILES_MAX_READ_CHARS) : null;
  const readCallCharsError = draft ? charsError(draft.readCallChars, FILES_MAX_READ_CALL_CHARS) : null;
  const readMbError = draft ? wholeNumberError(draft.readMb, FILES_MAX_FILE_MB) : null;
  const mcpError = draft ? wholeNumberError(draft.mcpMb, FILES_MAX_MCP_ARGUMENT_MB) : null;
  const viewError = draft ? wholeNumberError(draft.viewPages, FILES_MAX_VIEW_PAGES_PER_RUN) : null;
  const next: FilesSettings | null =
    draft && !hoursError && !fileError && !quotaError && !webError && !readCharsError && !readCallCharsError && !readMbError && !mcpError && !viewError
      ? {
          enabled: draft.enabled,
          keepHours: Number(draft.hours),
          maxFileMb: Number(draft.fileMb),
          ownerQuotaMb: Number(draft.quotaMb),
          webFetchSaveMb: Number(draft.webMb),
          fileReadChars: Number(draft.readChars),
          fileReadCallChars: Number(draft.readCallChars),
          fileReadMaxMb: Number(draft.readMb),
          mcpFileArgumentMb: Number(draft.mcpMb),
          viewPagesPerRun: Number(draft.viewPages),
        }
      : null;
  const changed = next && stored ? (Object.keys(next) as (keyof FilesSettings)[]).filter((k) => next[k] !== stored[k]) : [];
  const shorter = Boolean(next && stored && next.keepHours < stored.keepHours);

  const save = async () => {
    if (!next || changed.length === 0) return;
    setSaved(false);
    try {
      // Only what changed: another administrator's change to another field is kept.
      const s = await api.put<FilesAdminSettings>('/admin/files/settings', Object.fromEntries(changed.map((k) => [k, next[k]])));
      setStored(s);
      setDraft(toDraft(s));
      setSaved(true);
      setError(null);
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Could not save the settings');
    }
  };

  const edit = (patch: Partial<Draft>) => {
    setSaved(false);
    setDraft((d) => (d ? { ...d, ...patch } : d));
  };

  return (
    <PageContainer width="narrow">
      <PageHeader
        title="Agent files"
        subtitle="Files the agent holds for your users: downloads, files they gave it and files from their connected accounts. They are temporary."
        back={{ to: '/admin/settings', label: 'Settings' }}
      />
      <ErrorBanner error={action.error} />
      {!draft && !action.error && <CardSkeleton />}
      {draft && stored && (
        <Stack spacing={2}>
          <Paper variant="outlined" sx={{ p: { xs: 2, sm: 3 } }} component="section" aria-label="Stored now">
            <Typography variant="subtitle2" component="h2">
              Stored now
            </Typography>
            <Typography variant="body1" sx={{ mt: 0.5, overflowWrap: 'anywhere' }}>
              {stored.usage.files === 0
                ? 'No files.'
                : `${count(stored.usage.files, 'file', 'files')}, ${formatBytes(stored.usage.bytes)}, held for ${count(stored.usage.owners, 'person', 'people')}.`}
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
              Over everyone. A file past its hours is not counted: it can no longer be read, and the hourly cleanup removes it.
            </Typography>
          </Paper>
          <Paper variant="outlined" sx={{ p: { xs: 2, sm: 3 } }}>
            <Stack spacing={2.5}>
              <Box>
                <FormControlLabel
                  sx={{ minHeight: 44, alignItems: 'center' }}
                  control={<Switch checked={draft.enabled} disabled={!canWrite} onChange={(e) => edit({ enabled: e.target.checked })} />}
                  label="The agent may hold files"
                />
                <Typography variant="body2" color="text.secondary">
                  Off: the agent gets no file tools and nothing new is stored. Files already stored still expire and are removed.
                </Typography>
              </Box>
              <TextField
                size="small"
                type="number"
                label="Keep a file for (hours)"
                value={draft.hours}
                disabled={!canWrite}
                error={Boolean(hoursError)}
                helperText={hoursError ?? 'A file is deleted this many hours after it was stored. Nothing extends it. 24 by default, 720 (30 days) at most.'}
                onChange={(e) => edit({ hours: e.target.value })}
                slotProps={{ htmlInput: { min: 1, max: FILES_MAX_KEEP_HOURS, inputMode: 'numeric', 'aria-label': 'Hours a file is kept' } }}
              />
              {shorter && (
                <Alert severity="warning">
                  A shorter time also applies to the files already stored: the next hourly cleanup deletes every file older than {count(Number(draft.hours), 'hour', 'hours')}.
                </Alert>
              )}
              <TextField
                size="small"
                type="number"
                label="Largest file (MB)"
                value={draft.fileMb}
                disabled={!canWrite}
                error={Boolean(fileError)}
                helperText={fileError ?? 'A larger file is refused while it is being stored. 500 at most.'}
                onChange={(e) => edit({ fileMb: e.target.value })}
                slotProps={{ htmlInput: { min: 1, max: FILES_MAX_FILE_MB, inputMode: 'numeric', 'aria-label': 'Largest file in MB' } }}
              />
              <TextField
                size="small"
                type="number"
                label="Storage per owner (MB)"
                value={draft.quotaMb}
                disabled={!canWrite}
                error={Boolean(quotaError)}
                helperText={quotaError ?? `The most one person's files may take together${next ? ` (${formatBytes(next.ownerQuotaMb * 1024 * 1024)})` : ''}. A file that does not fit is refused.`}
                onChange={(e) => edit({ quotaMb: e.target.value })}
                slotProps={{ htmlInput: { min: 1, max: FILES_MAX_OWNER_QUOTA_MB, inputMode: 'numeric', 'aria-label': 'Storage per owner in MB' } }}
              />
              <TextField
                size="small"
                type="number"
                label="Largest file kept from the web (MB)"
                value={draft.webMb}
                disabled={!canWrite}
                error={Boolean(webError)}
                helperText={
                  webError ??
                  `When web search is on, the agent can keep a public file (a PDF, a spreadsheet) it reads without the browser. A larger file is not kept. One run may keep ${WEB_FETCH_SAVE_RUN_FACTOR} times this in total. 100 by default.`
                }
                onChange={(e) => edit({ webMb: e.target.value })}
                slotProps={{ htmlInput: { min: 1, max: FILES_MAX_FILE_MB, inputMode: 'numeric', 'aria-label': 'Largest file kept from the web in MB' } }}
              />
              <Box component="section" aria-label="Reading files">
                <Typography variant="subtitle2" component="h2">
                  Reading files
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                  The agent reads the text of a text, CSV, JSON, HTML, PDF, Word or Excel file. A file is never opened or run: its text is extracted with limits on size, time and memory.
                </Typography>
              </Box>
              <TextField
                size="small"
                type="number"
                label="Text one job may read from files (characters)"
                value={draft.readChars}
                disabled={!canWrite}
                error={Boolean(readCharsError)}
                helperText={readCharsError ?? 'Over all the files a job reads. 200,000 by default. At the limit the agent works with what it has.'}
                onChange={(e) => edit({ readChars: e.target.value })}
                slotProps={{ htmlInput: { min: FILES_MIN_READ_CHARS, max: FILES_MAX_READ_CHARS, inputMode: 'numeric', 'aria-label': 'Characters one job may read from files' } }}
              />
              <TextField
                size="small"
                type="number"
                label="Text one read returns (characters)"
                value={draft.readCallChars}
                disabled={!canWrite}
                error={Boolean(readCallCharsError)}
                helperText={readCallCharsError ?? 'A longer text is read in parts. 50,000 by default.'}
                onChange={(e) => edit({ readCallChars: e.target.value })}
                slotProps={{ htmlInput: { min: FILES_MIN_READ_CHARS, max: FILES_MAX_READ_CALL_CHARS, inputMode: 'numeric', 'aria-label': 'Characters one read returns' } }}
              />
              <TextField
                size="small"
                type="number"
                label="Largest file read (MB)"
                value={draft.readMb}
                disabled={!canWrite}
                error={Boolean(readMbError)}
                helperText={readMbError ?? 'A longer text file is read up to here; a longer PDF, Word or Excel file is not read. 50 by default.'}
                onChange={(e) => edit({ readMb: e.target.value })}
                slotProps={{ htmlInput: { min: 1, max: FILES_MAX_FILE_MB, inputMode: 'numeric', 'aria-label': 'Largest file read in MB' } }}
              />
              <TextField
                size="small"
                type="number"
                label="Largest file given to an added tool (MB)"
                value={draft.mcpMb}
                disabled={!canWrite}
                error={Boolean(mcpError)}
                helperText={mcpError ?? `A tool of an added MCP server that takes a file's content can be given a stored file, after the owner approves the call. A larger file is refused. 1 to ${FILES_MAX_MCP_ARGUMENT_MB}, 5 by default.`}
                onChange={(e) => edit({ mcpMb: e.target.value })}
                slotProps={{ htmlInput: { min: 1, max: FILES_MAX_MCP_ARGUMENT_MB, inputMode: 'numeric', 'aria-label': 'Largest file given to an added tool in MB' } }}
              />
              <TextField
                size="small"
                type="number"
                label="File pages a job may see"
                value={draft.viewPages}
                disabled={!canWrite}
                error={Boolean(viewError)}
                helperText={viewError ?? `The agent sees a PDF's pages or an image as pictures (file_view), at most 10 a call. Each page counts toward the job's token and cost budgets. 1 to ${FILES_MAX_VIEW_PAGES_PER_RUN}, 20 by default.`}
                onChange={(e) => edit({ viewPages: e.target.value })}
                slotProps={{ htmlInput: { min: 1, max: FILES_MAX_VIEW_PAGES_PER_RUN, inputMode: 'numeric', 'aria-label': 'File pages a job may see' } }}
              />
              {saved && <Alert severity="success">Saved. Files stored from now on use the new settings.</Alert>}
              {canWrite && (
                <Box>
                  <Button variant="contained" sx={{ minHeight: 44 }} disabled={changed.length === 0} onClick={() => void save()}>
                    Save
                  </Button>
                </Box>
              )}
            </Stack>
          </Paper>
        </Stack>
      )}
    </PageContainer>
  );
}
