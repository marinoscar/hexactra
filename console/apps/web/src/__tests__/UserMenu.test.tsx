// The user menu (E63.3, #1496): only what is not reachable another way. The bottom bar's four tabs are not repeated, and Memories,
// Saved logins, Accounts and tools, Getting started and the Android app are Settings cards, not rows.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';


import { PHONE_BAR_KEYS, USER_MENU_NAVIGATION } from '../config/navigation';
import { USER_SETTINGS_SECTIONS } from '../config/userSettingsSections';
import { androidAppWebSlice } from '../slices/android-app';
import { onboardingWebSlice } from '../slices/onboarding';

describe('the user menu (E63.3)', () => {
  it('never repeats a bottom-bar tab, and keeps every other destination', () => {
    const keys = USER_MENU_NAVIGATION.destinations.map((d) => d.key);
    for (const key of PHONE_BAR_KEYS) expect(keys).not.toContain(key);
    // On a phone: Files, Fleet, the Knowledge Graph while it is on, Settings and Administration, then sign-out (`npm run ui:screens -- --only user-menu`).
    expect(keys).toEqual(['files', 'kgraph', 'fleet', 'settings', 'console']);
  });

  it('adds no row of its own: the slices contribute none, and the app passes only theirs', () => {
    expect(androidAppWebSlice.userMenuItems ?? []).toEqual([]);
    expect(onboardingWebSlice.userMenuItems ?? []).toEqual([]);
    const app = readFileSync(join(__dirname, '..', 'App.tsx'), 'utf8');
    expect(app).toMatch(/<ShellUserMenu\s+navigation=\{USER_MENU_NAVIGATION\}/);
    expect(app).not.toMatch(/MemoriesMenuItem|SecretsMenuItem|ConnectionsMenuItem/);
  });

  it('keeps each removed row one tap from Settings, as a card', () => {
    const paths = USER_SETTINGS_SECTIONS.flatMap((s) => s.cards).map((c) => c.path);
    for (const path of ['/settings/memories', '/settings/secrets', '/settings/connections', '/settings/getting-started', '/settings/android-app']) expect(paths).toContain(path);
  });
});
