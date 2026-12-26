// What a company needs on the Microsoft card of the administrator page (E39.14, #1638): who may connect (one organization, or any
// account), the certificate the app signs in with instead of a client secret, and the Entra administrator's approval.
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DownloadIcon from '@mui/icons-material/Download';
import { Alert, Button, FormControl, FormControlLabel, FormLabel, Radio, RadioGroup, Stack, TextField, Typography } from '@mui/material';
import { useId } from 'react';

import { saveDownload } from '../api';
import { formatDateTime, toast, useProfileTimeZone } from '../ui';
import type { AdminProvider, AppCertificate } from './api';

const TOUCH = { minHeight: { xs: 44, sm: 'auto' } } as const;

/** The tenant settings that name a kind of account; anything else is one organization. */
const KINDS = [
  ['organizations', 'Any work or school account'],
  ['common', 'Any Microsoft account: work, school and personal'],
  ['consumers', 'Personal accounts only'],
] as const;
export const isKind = (tenant: string): boolean => KINDS.some(([k]) => k === tenant);

/** The form's starting value: what is saved, or one organization still to be named when the app was never set up. '' is that. */
export const startingTenant = (p: Pick<AdminProvider, 'tenant' | 'clientId'>): string => (!p.clientId && (p.tenant ?? 'common') === 'common' ? '' : (p.tenant ?? 'common'));

/** Who may connect. `value` is the tenant setting; '' while the organization is not named yet. */
export function WhoMayConnect({ value, onChange, disabled }: { value: string; onChange: (tenant: string) => void; disabled: boolean }) {
  const id = useId();
  const one = !isKind(value);
  return (
    <Stack spacing={1}>
      <FormControl disabled={disabled}>
        <FormLabel id={`${id}-who`}>Who may connect</FormLabel>
        <RadioGroup aria-labelledby={`${id}-who`} value={one ? 'one' : value} onChange={(e) => onChange(e.target.value === 'one' ? '' : e.target.value)}>
          <FormControlLabel value="one" control={<Radio />} label="One organization (Microsoft Entra ID, formerly Azure AD)" />
          {KINDS.map(([k, label]) => (
            <FormControlLabel key={k} value={k} control={<Radio />} label={label} />
          ))}
        </RadioGroup>
      </FormControl>
      {one && (
        <TextField
          label="Company domain or tenant ID"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          required
          fullWidth
          autoComplete="off"
          placeholder="example.com"
          helperText="A domain is saved as its tenant ID. Accounts of any other organization are refused, and those already connected are no longer used."
        />
      )}
    </Stack>
  );
}

function CertificateLine({ certificate, words }: { certificate: AppCertificate; words: string }) {
  const zone = useProfileTimeZone();
  return (
    <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
      {words} Expires {formatDateTime(certificate.expiresAt, { timeZone: zone })}. Thumbprint {certificate.thumbprint}.
    </Typography>
  );
}

/** The certificate: generate, download the public part, then start using it (the server first asks Microsoft). Works on what is saved. */
export function AppCertificateSection({ provider, canWrite, busy, onGenerate, onActivate }: { provider: AdminProvider; canWrite: boolean; busy: boolean; onGenerate: () => void; onActivate: () => void }) {
  const id = useId();
  if (!provider.certificate) return null; // an older console
  const { active, next } = provider.certificate;
  const saved = Boolean(provider.clientId) && Boolean(provider.tenant) && !isKind(provider.tenant!);
  return (
    <Stack component="section" spacing={1} aria-labelledby={`${id}-title`} sx={{ mt: 3 }}>
      <Typography id={`${id}-title`} variant="subtitle2" component="h3">
        Certificate
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Replaces the client secret, which many companies do not allow. The private key never leaves this server.
      </Typography>
      {active && <CertificateLine certificate={active} words="The app signs in with a certificate." />}
      {next && (
        <Alert severity="info">
          <CertificateLine certificate={next} words="A new certificate is waiting." />
          <Typography variant="body2">Download it, upload it in Entra under App registrations, your app, Certificates &amp; secrets, Certificates, then press Start using it.</Typography>
        </Alert>
      )}
      {canWrite && (
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
          {next && (
            <>
              <Button variant="outlined" startIcon={<DownloadIcon />} onClick={() => saveDownload({ blob: new Blob([next.pem], { type: 'application/x-x509-ca-cert' }), filename: 'hexactra-entra.cer' })} sx={TOUCH}>
                Download certificate
              </Button>
              <Button variant="contained" onClick={onActivate} disabled={busy || !saved} sx={TOUCH}>
                Start using it
              </Button>
            </>
          )}
          <Button variant={next ? 'text' : 'outlined'} onClick={onGenerate} disabled={busy} sx={TOUCH}>
            {next ? 'Generate another' : active ? 'Replace the certificate' : 'Generate a certificate'}
          </Button>
        </Stack>
      )}
      {next && !saved && (
        <Typography variant="body2" color="text.secondary">
          Save the client ID and your organization first.
        </Typography>
      )}
    </Stack>
  );
}

/** The approval link, to send to whoever administers Entra. */
export function CopyApprovalLink({ url }: { url: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast('Approval link copied');
    } catch {
      toast('The link could not be copied', 'info');
    }
  };
  return (
    <Button variant="outlined" startIcon={<ContentCopyIcon />} onClick={() => void copy()} sx={TOUCH}>
      Copy the approval link
    </Button>
  );
}

/** The Entra administrator's approval for everyone in the organization. */
export function OrganizationApproval({ provider }: { provider: AdminProvider }) {
  const id = useId();
  if (!provider.adminConsentUrl) return null;
  return (
    <Stack component="section" spacing={1} aria-labelledby={`${id}-title`} sx={{ mt: 3 }}>
      <Typography id={`${id}-title`} variant="subtitle2" component="h3">
        Approval for the organization
      </Typography>
      <Typography variant="body2" color="text.secondary">
        An Entra administrator approves the app once, and people are no longer stopped by &quot;Need admin approval&quot;. If that is somebody else, send them the link; they need no account here.
      </Typography>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
        <Button variant="outlined" onClick={() => window.location.assign(provider.adminConsentUrl!)} sx={TOUCH}>
          Approve for the organization
        </Button>
        {provider.orgApprovalUrl && <CopyApprovalLink url={provider.orgApprovalUrl} />}
      </Stack>
    </Stack>
  );
}
