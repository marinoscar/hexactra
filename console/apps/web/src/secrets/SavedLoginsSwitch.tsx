import { FormControlLabel, FormHelperText, Link, Switch } from '@mui/material';
import { useId } from 'react';
import { Link as RouterLink } from 'react-router-dom';

import { useSavedLoginsAvailability, type SavedLoginsAvailability } from './useSavedLoginsAvailability';

// E58.10 (#1227): saved logins and saved identity details have no switch: with a provider ready, every run and chat uses them.
// Saved cards stay a per-task (and per-chat) opt-in, because they spend money.
export const SAVED_CARDS_HELP = 'The agent can pay with a card you saved, at a shop and an amount you approve. You are asked the first time at each shop, and it never sees the card number, the expiry or the code. A card with a spending limit from your bank is the safest.';

/** The cards switch with its own availability check: for a dialog that mounts only while open (the chat settings). */
export function SavedCardsToggle(props: { checked: boolean; onChange: (on: boolean) => void; disabled?: boolean; label?: string }) {
  const availability = useSavedLoginsAvailability();
  return <SavedCardsSwitch {...props} availability={availability} />;
}

/** Where a blocked cards switch is fixed: the saved-logins reason's place, or the Saved logins page for a provider or permission reason. */
const fixToOf = (a: SavedLoginsAvailability): string | null => (a.available ? '/settings/secrets' : a.fixTo);

/**
 * "Also pay with my saved cards" (E37.7, #596): a per-task opt-in, off by default. Disabled, with the reason as its description,
 * while saved logins cannot work for this viewer (no provider ready, the administrator's switch off) or the provider's card
 * permissions were not granted.
 */
export function SavedCardsSwitch({ checked, onChange, disabled, availability, label = 'Also pay with my saved cards' }: { checked: boolean; onChange: (on: boolean) => void; disabled?: boolean; availability: SavedLoginsAvailability; label?: string }) {
  const helpId = useId();
  const blockedReason = !availability.loaded ? null : !availability.available ? availability.reason : availability.cardsReason;
  const blocked = blockedReason !== null;
  const fixTo = fixToOf(availability);
  return (
    <div>
      <FormControlLabel
        sx={{ minHeight: { xs: 44, sm: 'auto' } }}
        control={<Switch checked={checked && !blocked} disabled={disabled || blocked} onChange={(e) => onChange(e.target.checked)} slotProps={{ input: { 'aria-describedby': helpId } }} />}
        label={label}
      />
      <FormHelperText id={helpId} sx={{ mt: 0, ml: { xs: 0, sm: 6 } }} data-testid="saved-cards-help">
        {blocked ? (
          <>
            {blockedReason}
            {fixTo && (
              <>
                {' '}
                <Link component={RouterLink} to={fixTo}>
                  Open Secrets
                </Link>
              </>
            )}
          </>
        ) : (
          SAVED_CARDS_HELP
        )}
      </FormHelperText>
    </div>
  );
}
