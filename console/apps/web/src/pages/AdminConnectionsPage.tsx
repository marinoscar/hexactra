import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import FactCheckOutlinedIcon from '@mui/icons-material/FactCheckOutlined';
import { Alert, Box, Button, FormControl, FormControlLabel, FormHelperText, FormLabel, IconButton, InputAdornment, Paper, Radio, RadioGroup, Stack, Switch, TextField, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';

import { activateAppCertificate, generateAppCertificate, getAdminApps, getAdminMcp, removeAdminApp, saveAdminApp, saveAdminMcp, type AdminProvider, type DriveScope, type McpAdmin } from '../connections/api';
import { AppCertificateSection, OrganizationApproval, WhoMayConnect, startingTenant } from '../connections/MicrosoftOrganization';
import { outcomeBanner } from '../connections/words';
import { DiagnosticsPanel } from '../diagnostics/DiagnosticsPanel';
import type { DiagnosticTarget } from '../diagnostics/api';
import { CardSkeleton, ErrorBanner, PageContainer, PageHeader, toast, useApiAction, useConfirm } from '../ui';
// From its own file, not '../ui': a module added to the shared ui chunk changes a chunk the Knowledge Graph Map loads (bundle:compare).
import { useOnNewValue } from '../ui/useOnNewValue';

const TOUCH = { minHeight: { xs: 44, sm: 'auto' } } as const;

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

/** One provider's app: the switch, the client id, the write-only secret, who may connect, the certificate and the approval (Microsoft), the redirect URI to copy and the setup checklist. */
function ProviderCard({ provider, canWrite, onChange }: { provider: AdminProvider; canWrite: boolean; onChange: (all: AdminProvider[]) => void }) {
  const { api } = usePlatformHost();
  const confirm = useConfirm();
  const action = useApiAction(`Could not save ${provider.displayName}`);
  const id = useId();
  const [enabled, setEnabled] = useState(provider.enabled);
  const [clientId, setClientId] = useState(provider.clientId ?? '');
  const [clientSecret, setClientSecret] = useState('');
  const [tenant, setTenant] = useState(startingTenant(provider));
  const [driveScope, setDriveScope] = useState<DriveScope>(provider.driveScope ?? 'full');
  const [testing, setTesting] = useState<DiagnosticTarget | null>(null);
  // Re-sync after a save or a reload, never on mount: a mount-time copy could undo a click made right after the card appeared (#1044).
  useOnNewValue(provider, (p) => {
    setEnabled(p.enabled);
    setClientId(p.clientId ?? '');
    setClientSecret('');
    setTenant(startingTenant(p));
    setDriveScope(p.driveScope ?? 'full');
  });

  const isMicrosoft = provider.provider === 'microsoft';
  const complete = clientId.trim().length > 0 && (provider.hasClientSecret || Boolean(provider.certificate?.active) || clientSecret.length > 0);
  const named = !isMicrosoft || tenant.trim().length > 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const all = await action.run('save', () =>
      saveAdminApp(api, provider.provider, { enabled: enabled && complete, clientId: clientId.trim() || null, ...(clientSecret ? { clientSecret } : {}), ...(isMicrosoft ? { tenant: tenant.trim() } : {}), ...(provider.provider === 'google' && provider.driveScope !== undefined ? { driveScope } : {}) }),
    );
    if (all) {
      onChange(all);
      toast(`${provider.displayName} saved`);
    }
  };

  const certificate = async (key: 'generate' | 'activate') => {
    const all = await action.run(key, () => (key === 'generate' ? generateAppCertificate(api) : activateAppCertificate(api)));
    if (all) {
      onChange(all);
      toast(key === 'generate' ? 'Certificate generated: download it and upload it in Entra' : 'The app now signs in with the certificate');
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: `Remove the ${provider.displayName} app?`,
      body: 'This removes the client id, the secret and any certificate, and switches the provider off. Connected accounts stay, but cannot refresh their sign-in until an app is set again.',
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!ok) return;
    const all = await action.run('remove', () => removeAdminApp(api, provider.provider));
    if (all) {
      onChange(all);
      toast(`${provider.displayName} app removed`);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(provider.redirectUri);
      toast('Redirect address copied');
    } catch {
      toast('Select the address and copy it', 'info');
    }
  };

  return (
    <Paper variant="outlined" component="section" aria-labelledby={`${id}-title`} sx={{ p: { xs: 2, sm: 3 } }}>
      <Typography id={`${id}-title`} variant="h6" component="h2">
        {provider.displayName}
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
        Your own app at {provider.displayName}: users connect their accounts through it. Their accounts and tokens are never visible here.
      </Typography>
      {!provider.installed && (
        <Alert severity="info" sx={{ mt: 1.5 }}>
          The code for {provider.displayName} is not installed on this deployment yet, so users cannot connect it even when it is switched on.
        </Alert>
      )}
      <ErrorBanner error={action.error} onClose={action.clearError} />

      <Typography variant="subtitle2" component="h3" sx={{ mt: 2 }}>
        Setup checklist
      </Typography>
      <Box component="ol" sx={{ m: 0, mt: 0.5, pl: 2.5 }}>
        {provider.setupSteps.map((s, i) => (
          <li key={i}>
            <Typography variant="body2">{s}</Typography>
          </li>
        ))}
      </Box>

      <TextField
        label="Redirect address"
        value={provider.redirectUri}
        margin="normal"
        fullWidth
        slotProps={{
          input: {
            readOnly: true,
            endAdornment: (
              <InputAdornment position="end">
                <IconButton aria-label={`Copy the ${provider.displayName} redirect address`} onClick={() => void copy()} edge="end" sx={{ minWidth: 44, minHeight: 44 }}>
                  <ContentCopyIcon />
                </IconButton>
              </InputAdornment>
            ),
          },
        }}
        helperText="Register exactly this address at the provider."
      />

      <Box component="form" onSubmit={(e: FormEvent) => void submit(e)} sx={{ mt: 1 }}>
        <Stack spacing={2}>
          <TextField label="Client ID" value={clientId} onChange={(e) => setClientId(e.target.value)} disabled={!canWrite} fullWidth autoComplete="off" />
          <TextField
            label="Client secret"
            type="password"
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
            disabled={!canWrite}
            fullWidth
            autoComplete="new-password"
            placeholder={provider.hasClientSecret ? '•••••••• (stored)' : ''}
            helperText={provider.certificate?.active ? 'Not used: the app signs in with a certificate. Saving a secret here replaces it.' : provider.hasClientSecret ? 'A secret is stored. Leave this blank to keep it.' : 'Write-only: it is never shown again.'}
          />
          {isMicrosoft && <WhoMayConnect value={tenant} onChange={setTenant} disabled={!canWrite} />}
          {provider.provider === 'google' && provider.driveScope !== undefined && (
            <FormControl disabled={!canWrite}>
              <FormLabel id={`${id}-drive`}>Drive permission</FormLabel>
              <RadioGroup aria-labelledby={`${id}-drive`} value={driveScope} onChange={(e) => setDriveScope(e.target.value as DriveScope)}>
                <FormControlLabel value="full" control={<Radio />} label="The whole Drive (recommended)" />
                <FormControlLabel value="narrow" control={<Radio />} label="Only files Hexactra created or the owner picked" />
              </RadioGroup>
              <FormHelperText component="div">
                With the whole Drive, the agent finds any folder, file or sheet a goal names, with no picking. Google calls this a restricted
                permission: add the Drive scope (…/auth/drive) on your consent screen&apos;s Data access page and put the app In production
                (an unverified app works for its own users after Google&apos;s &quot;unverified app&quot; warning; in Testing, sign-ins expire every 7 days;
                publishing to everyone needs Google&apos;s review). A prompt-injected agent could read and change the whole Drive (Stop and the activity log
                still apply). Accounts connected with the other permission keep working and are asked to reconnect.
              </FormHelperText>
            </FormControl>
          )}
          <div>
            <FormControlLabel control={<Switch checked={enabled} onChange={(e) => setEnabled(e.target.checked)} disabled={!canWrite || !complete} />} label={`Let users connect ${provider.displayName}`} />
            {!complete && <FormHelperText>{isMicrosoft ? 'Set the client id and a secret or a certificate first.' : 'Set the client id and secret first.'}</FormHelperText>}
          </div>
          {canWrite && (
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
              <Button type="submit" variant="contained" disabled={action.busy !== null || !named} sx={TOUCH}>
                Save
              </Button>
              <Button variant="outlined" startIcon={<FactCheckOutlinedIcon />} onClick={() => setTesting({ kind: 'provider_app', provider: provider.provider, name: `the ${provider.displayName} app`, host: hostOf(provider.redirectUri) })} disabled={action.busy !== null} sx={TOUCH}>
                Test app setup
              </Button>
              <Button color="error" onClick={() => void remove()} disabled={action.busy !== null || (!provider.clientId && !provider.hasClientSecret && !provider.certificate?.active && !provider.certificate?.next)} sx={TOUCH}>
                Remove the app
              </Button>
            </Stack>
          )}
        </Stack>
      </Box>
      {isMicrosoft && <AppCertificateSection provider={provider} canWrite={canWrite} busy={action.busy !== null} onGenerate={() => void certificate('generate')} onActivate={() => void certificate('activate')} />}
      {isMicrosoft && canWrite && <OrganizationApproval provider={provider} />}
      <DiagnosticsPanel target={testing} onClose={() => setTesting(null)} note="Checks the app's settings, the redirect address and that the provider accepts the client id and secret. No user's account is used." actions={{ provider: provider.provider, canAdmin: true }} />
    </Paper>
  );
}

const toLines = (v: string): string[] => [...new Set(v.split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];

/** MCP servers (E39.9): the deployment switch (off by default) and the allow-list and block-list of hosts. */
function McpCard({ settings, canWrite, onChange }: { settings: McpAdmin; canWrite: boolean; onChange: (s: McpAdmin) => void }) {
  const { api } = usePlatformHost();
  const action = useApiAction('Could not save the MCP settings');
  const id = useId();
  const [enabled, setEnabled] = useState(settings.enabled);
  const [allowed, setAllowed] = useState(settings.allowedHosts.join('\n'));
  const [blocked, setBlocked] = useState(settings.blockedHosts.join('\n'));
  // Re-sync after a save or a reload, never on mount (#1044).
  useOnNewValue(settings, (s) => {
    setEnabled(s.enabled);
    setAllowed(s.allowedHosts.join('\n'));
    setBlocked(s.blockedHosts.join('\n'));
  });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const saved = await action.run('save', () => saveAdminMcp(api, { enabled, allowedHosts: toLines(allowed), blockedHosts: toLines(blocked) }));
    if (saved) {
      onChange(saved);
      toast('MCP settings saved');
    }
  };

  return (
    <Paper variant="outlined" component="section" aria-labelledby={`${id}-title`} sx={{ p: { xs: 2, sm: 3 } }}>
      <Typography id={`${id}-title`} variant="h6" component="h2">
        MCP servers
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
        Lets users add an MCP server (Streamable HTTP only) as a connection, so the agent can use its tools. Every tool starts off, a tool that changes something asks the user first, and nothing runs on this server or a node: Hexactra only makes https requests. Their servers, tools and sign-ins are never visible here.
      </Typography>
      <ErrorBanner error={action.error} onClose={action.clearError} />
      <Box component="form" onSubmit={(e: FormEvent) => void submit(e)} sx={{ mt: 2 }}>
        <Stack spacing={2}>
          <FormControlLabel control={<Switch checked={enabled} onChange={(e) => setEnabled(e.target.checked)} disabled={!canWrite} />} label="Let users add and use MCP servers" />
          <TextField
            label="Allowed hosts"
            value={allowed}
            onChange={(e) => setAllowed(e.target.value)}
            disabled={!canWrite}
            multiline
            minRows={2}
            fullWidth
            placeholder={'mcp.example.test\n*.example.test'}
            helperText="One per line: a host name or *.domain. Empty: any public host. Private and internal addresses are never allowed."
          />
          <TextField label="Blocked hosts" value={blocked} onChange={(e) => setBlocked(e.target.value)} disabled={!canWrite} multiline minRows={2} fullWidth helperText="One per line. A blocked host is refused even when the allowed list names it." />
          {canWrite && (
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
              <Button type="submit" variant="contained" disabled={action.busy !== null} sx={TOUCH}>
                Save
              </Button>
            </Stack>
          )}
        </Stack>
      </Box>
    </Paper>
  );
}

/** `/admin/settings/connections` (E39.2, #599): the deployment's apps at Google and Microsoft. It never shows a user's connections. */
export function AdminConnectionsPage() {
  const { api, viewer } = usePlatformHost();
  const action = useApiAction('Could not load the providers');
  const canWrite = viewer.hasPermission('system_settings:write');
  const [providers, setProviders] = useState<AdminProvider[] | null>(null);
  const [mcp, setMcp] = useState<McpAdmin | null>(null);
  const { setError } = action;
  // An Entra administrator who approved the app comes back with `?connect=admin_approved` (E39.14): say it once, then leave the address clean.
  const [params, setParams] = useSearchParams();
  const [approval, setApproval] = useState<string | null>(null);
  useEffect(() => {
    const outcome = params.get('connect');
    if (!outcome) return;
    setApproval(outcome);
    const next = new URLSearchParams(params);
    next.delete('connect');
    setParams(next, { replace: true });
  }, [params, setParams]);
  const banner = approval ? outcomeBanner(approval, null, []) : null;

  const load = useCallback(async () => {
    try {
      const [apps, mcpSettings] = await Promise.all([getAdminApps(api), getAdminMcp(api).catch(() => null)]);
      setProviders(apps);
      setMcp(mcpSettings);
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Could not load the providers');
      setProviders([]);
    }
  }, [api, setError]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <PageContainer width="narrow">
      <PageHeader title="Google and Microsoft apps" subtitle="The apps your users connect their Google and Microsoft accounts through (create each at the provider, then set it here), and whether they may add MCP servers." back={{ to: '/admin/settings', label: 'Administration' }} />
      <ErrorBanner error={action.error} onClose={action.clearError} onRetry={() => void load()} />
      {banner && (
        <Alert severity={banner.severity} onClose={() => setApproval(null)} sx={{ mb: 2 }} role="status">
          {banner.text}
        </Alert>
      )}
      {providers === null && <CardSkeleton />}
      <Stack spacing={3}>
        {providers?.map((p) => (
          <ProviderCard key={p.provider} provider={p} canWrite={canWrite} onChange={setProviders} />
        ))}
        {mcp && <McpCard settings={mcp} canWrite={canWrite} onChange={setMcp} />}
      </Stack>
    </PageContainer>
  );
}
