/**
 * Settings → Get the Android app, "Text-message codes" (#1458): the phones that may
 * answer a sign-in code from a text message (E59.4, docs/phone-codes.md).
 *
 * Turning it on happens on the phone (the app's Text-message codes screen,
 * then approving the phone here); this section shows that it worked: each
 * paired phone, when it was paired and last used, and Remove. Removing a phone
 * stops it answering and revokes its token, as the phone's own Turn off does.
 * With no phone it says how to turn it on.
 *
 * `GET /api/phone-codes/devices` needs `runs:read` and `DELETE` needs
 * `runs:write`: without `runs:read` the section is not shown.
 */
import { useCallback, useEffect, useState } from 'react';
import { Alert, Box, Button, Card, CardContent, Stack, Typography } from '@mui/material';
import { usePlatformHost } from '@marinoscar/platform-web/core';

import { ErrorBanner, RelativeTime, useConfirm } from '../ui';

/** One paired phone, as `GET /api/phone-codes/devices` returns it (never a token). */
export interface PhoneDevice {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export const PHONE_CODES_TITLE = 'Text-message codes';
export const NO_PHONE_MESSAGE = 'No phone reads sign-in codes from your text messages.';

/** How to turn it on, on the phone. */
export const TURN_ON_STEPS: readonly string[] = [
  'On your phone, long-press the app icon and choose Text-message codes.',
  'Tap Let the app read sign-in codes from text messages, and allow it when Android asks.',
  'Approve the phone on the page that opens. The app comes back saying On, and the phone is listed here.',
];

function errorText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

export function PhoneCodesSection() {
  const { api, viewer } = usePlatformHost();
  const confirm = useConfirm();
  const canRead = viewer.hasPermission('runs:read');
  const canRemove = viewer.hasPermission('runs:write');
  const [phones, setPhones] = useState<PhoneDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setPhones(await api.get<PhoneDevice[]>('/phone-codes/devices'));
      setError(null);
    } catch (e) {
      setError(errorText(e, 'Could not load your phones'));
    }
  }, [api]);

  useEffect(() => {
    if (canRead) void load();
  }, [canRead, load]);

  if (!canRead) return null;

  const remove = async (phone: PhoneDevice) => {
    const ok = await confirm({
      title: `Remove ${phone.label}?`,
      body: 'It stops reading sign-in codes from your text messages, and its access to your account is revoked. Turn it on again on the phone to add it back.',
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!ok) return;
    setRemoving(phone.id);
    try {
      await api.delete(`/phone-codes/devices/${encodeURIComponent(phone.id)}`);
      await load();
    } catch (e) {
      setError(errorText(e, 'Could not remove the phone'));
    } finally {
      setRemoving(null);
    }
  };

  return (
    <Card variant="outlined" component="section" aria-labelledby="phone-codes-title" sx={{ mt: 2 }}>
      <CardContent>
        <Typography variant="h6" component="h2" id="phone-codes-title">
          {PHONE_CODES_TITLE}
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          A paired phone types the code a site texts you while a run signs in. Only the code leaves the phone, never the message.
        </Typography>
        <ErrorBanner error={error} onRetry={() => void load()} />
        {phones === null && !error && (
          <Typography variant="body2" color="text.secondary">
            Loading…
          </Typography>
        )}
        {phones !== null && phones.length === 0 && (
          <Stack spacing={1} data-testid="no-phone">
            <Alert severity="info">{NO_PHONE_MESSAGE}</Alert>
            <Box component="ol" sx={{ m: 0, pl: 3 }} aria-label="Turn on steps">
              {TURN_ON_STEPS.map((step) => (
                <Typography component="li" variant="body2" key={step} sx={{ mb: 0.5 }}>
                  {step}
                </Typography>
              ))}
            </Box>
          </Stack>
        )}
        {phones !== null && phones.length > 0 && (
          <Stack spacing={1.5} component="ul" sx={{ m: 0, p: 0, listStyle: 'none' }} aria-label="Paired phones">
            {phones.map((phone) => (
              <Box
                component="li"
                key={phone.id}
                data-testid="paired-phone"
                sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, justifyContent: 'space-between' }}
              >
                <Box sx={{ minWidth: 0 }}>
                  <Typography variant="body1" sx={{ overflowWrap: 'anywhere' }}>
                    {phone.label}
                  </Typography>
                  <Typography variant="body2" color="text.secondary">
                    <RelativeTime iso={phone.createdAt} prefix="Paired " />
                    {' · '}
                    {phone.lastUsedAt ? <RelativeTime iso={phone.lastUsedAt} prefix="last used " /> : 'not used yet'}
                  </Typography>
                </Box>
                {canRemove && (
                  <Button color="error" variant="outlined" size="small" disabled={removing === phone.id} onClick={() => void remove(phone)} sx={{ minHeight: 44 }}>
                    Remove
                  </Button>
                )}
              </Box>
            ))}
          </Stack>
        )}
      </CardContent>
    </Card>
  );
}
