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

interface FilesSettings {
  enabled: boolean;
  keepHours: number;
  maxFileMb: number;
  ownerQuotaMb: number;
  /** The largest file `web_fetch` may keep from the public web (E57.22). */
  webFetchSaveMb: number;
  /** The largest stored file a tool of an added MCP server is given as an argument (E57.21). */
  mcpFileArgumentMb: number;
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
  webMb: string;
  mcpMb: string;
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const toDraft = (s: FilesSettings): Draft => ({ enabled: s.enabled, hours: String(s.keepHours), fileMb: String(s.maxFileMb), quotaMb: String(s.ownerQuotaMb), webMb: String(s.webFetchSaveMb), mcpMb: String(s.mcpFileArgumentMb) });

/**
 * `/admin/settings/agent-files` (E57.3, #1136): whether the agent may hold files, how many hours a file is kept (24 by default),
 * the largest file and the storage one owner may hold, with what is stored right now. Reads `GET /api/admin/files/settings`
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
  const mcpError = draft ? wholeNumberError(draft.mcpMb, FILES_MAX_MCP_ARGUMENT_MB) : null;
  const next: FilesSettings | null =
    draft && !hoursError && !fileError && !quotaError && !webError && !mcpError
      ? { enabled: draft.enabled, keepHours: Number(draft.hours), maxFileMb: Number(draft.fileMb), ownerQuotaMb: Number(draft.quotaMb), webFetchSaveMb: Number(draft.webMb), mcpFileArgumentMb: Number(draft.mcpMb) }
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
