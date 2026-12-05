import type { TuiScreenRegistration } from '@marinoscar/platform-cli/tui';

/** "Android: install dependencies", next to the platform's Android screen (order 65), loaded only when opened. */
export const androidSetupScreen: TuiScreenRegistration = {
  route: 'android-setup',
  label: 'Android: install dependencies',
  order: 66,
  load: async () => (await import('./android-setup.screen.js')).AndroidSetupScreen,
};
