import { DANGER_ZONE_GROUP_LABEL } from '@marinoscar/platform-web/user-data/headless';

import { ADMIN_GROUPS, ADMIN_SECTIONS } from '../config/adminSections';
import { USER_SETTINGS_SECTIONS } from '../config/userSettingsSections';

// Administration grouped by intent (E63.6, #1499): Setup, Limits, Retention,
// Features, Reports, then Access, Operations and Observability, with the Danger
// Zone last. Regrouping moved cards between groups and nothing else.

// Every admin card before the regrouping (E63.4's names, this build's slices), as [path, permission, feature].
type Card = readonly [path: string, permission: string | readonly string[], feature: string | undefined];
const BEFORE: readonly Card[] = [
  ['/admin/settings/fabric', 'fabric_config:read', undefined],
  ['/admin/settings/storage', 'storage_config:read', undefined],
  ['/admin/settings/email', 'system_settings:read', undefined],
  ['/admin/settings/notifications', 'system_settings:read', undefined],
  ['/admin/settings/push', 'push:read', undefined],
  ['/admin/settings/setup', 'system_settings:read', undefined],
  ['/admin/settings/android', 'system_settings:read', undefined],
  ['/admin/settings/users', 'users:read', undefined],
  ['/admin/settings/organization', 'org_members:read', 'orgs'],
  ['/admin/settings/organizations', 'organizations:read', 'orgs'],
  ['/admin/settings/oauth-clients', 'oauth_clients:read', undefined],
  ['/admin/settings/jobs', 'jobs:read', undefined],
  ['/admin/settings/jobs/insights', 'jobs:read', undefined],
  ['/admin/settings/doctor', 'system_settings:read', undefined],
  ['/admin/settings/webhooks', 'system_webhooks:read', undefined],
  ['/admin/settings/alerts', 'alerts:read', undefined],
  ['/admin/settings/about', 'system_settings:read', undefined],
  ['/admin/settings/broadcasts', ['broadcasts:read', 'org_broadcasts:read'], undefined],
  ['/admin/settings/db-backup', 'db_backup:read', undefined],
  ['/admin/settings/software-update', 'software_update:read', undefined],
  ['/admin/settings/agent-model-tiers', 'system_settings:read', 'ai'],
  ['/admin/settings/agent-ceilings', 'system_settings:read', undefined],
  ['/admin/settings/agent-pricing', 'system_settings:read', undefined],
  ['/admin/settings/run-history', 'system_settings:read', undefined],
  ['/admin/settings/ai-app-limits', 'system_settings:read', undefined],
  ['/admin/settings/secrets', 'system_settings:read', undefined],
  ['/admin/settings/connections', 'system_settings:read', undefined],
  ['/admin/settings/request-history', 'system_settings:read', undefined],
  ['/admin/settings/usage', 'ai_config:read', undefined],
  ['/admin/settings/run-recordings', 'system_settings:read', undefined],
  ['/admin/settings/kgraph', 'kgraph:admin', undefined],
  ['/admin/settings/benchmarks', 'benchmarks:read', undefined],
  ['/admin/settings/web-search', 'system_settings:read', undefined],
  ['/admin/settings/skills', 'system_settings:read', undefined],
  ['/admin/runs/analytics', 'run_stats:read_all', undefined],
  ['/admin/settings/agent-files', 'system_settings:read', undefined],
  ['/admin/settings/decision-model', 'system_settings:read', undefined],
  ['/admin/settings/ai', 'ai_config:read', undefined],
  ['/admin/settings/ai/models', 'ai_config:read', 'ai'],
  ['/admin/settings/ai/usage', 'ai_config:read', 'ai'],
  ['/admin/settings/ai/organization-keys', 'org_ai_config:read', 'ai'],
  ['/admin/settings/telemetry', 'telemetry:read', undefined],
  ['/admin/settings/telemetry/explorer', 'telemetry:query', 'telemetry'],
  ['/admin/settings/telemetry/dashboard', 'telemetry:query', 'telemetry'],
  ['/admin/settings/factory-reset', 'system:factory_reset', undefined],
  // Added after the regrouping: Voice (E64.15, #1518), in Features.
  ['/admin/settings/voice', 'system_settings:read', undefined],
];

const key = ([path, permission, feature]: Card) => `${path} ${JSON.stringify(permission)} ${feature ?? '-'}`;
const labels = ADMIN_SECTIONS.map((s) => s.label);
const groupOf = (path: string) => ADMIN_SECTIONS.find((s) => s.cards.some((c) => c.path === path))?.label;

describe('Administration groups (E63.6, #1499)', () => {
  it('keeps every card, with the same path, permission and feature, and adds none', () => {
    const after = ADMIN_SECTIONS.flatMap((s) => s.cards.map((c) => key([c.path!, c.permission as Card[1], c.feature])));
    expect(new Set(after).size).toBe(after.length);
    expect([...after].sort()).toEqual(BEFORE.map(key).sort());
  });

  it('lists the groups by intent, in order, with the Danger Zone last', () => {
    expect(labels).toEqual(ADMIN_GROUPS.filter((g) => labels.includes(g)));
    expect(labels.slice(0, 5)).toEqual(['Setup', 'Limits', 'Retention', 'Features', 'Reports']);
    expect(labels).toEqual(['Setup', 'Limits', 'Retention', 'Features', 'Reports', 'Access', 'Operations', 'Observability', DANGER_ZONE_GROUP_LABEL]);
    expect(labels).not.toContain('Browser agent');
    expect(labels).not.toContain('General');
    expect(labels).not.toContain('AI');
  });

  it('holds at most 11 cards in a group, and more than 5 only in Setup and Operations', () => {
    for (const s of ADMIN_SECTIONS) expect(s.cards.length, s.label).toBeLessThanOrEqual(11);
    // Operations held 9 cards before the regrouping and is kept as it was (plus Android app, so that Setup stays at 11).
    expect(ADMIN_SECTIONS.filter((s) => s.cards.length > 5).map((s) => s.label)).toEqual(['Setup', 'Operations']);
  });

  it.each([
    ['Setup', ['/admin/settings/fabric', '/admin/settings/connections', '/admin/settings/web-search', '/admin/settings/storage', '/admin/settings/email', '/admin/settings/notifications', '/admin/settings/push', '/admin/settings/ai', '/admin/settings/ai/models', '/admin/settings/ai/organization-keys', '/admin/settings/setup']],
    ['Limits', ['/admin/settings/agent-ceilings', '/admin/settings/ai-app-limits', '/admin/settings/agent-pricing', '/admin/settings/agent-model-tiers']],
    ['Retention', ['/admin/settings/run-history', '/admin/settings/run-recordings', '/admin/settings/request-history', '/admin/settings/agent-files']],
    ['Features', ['/admin/settings/kgraph', '/admin/settings/skills', '/admin/settings/decision-model', '/admin/settings/secrets', '/admin/settings/voice']],
    ['Reports', ['/admin/settings/usage', '/admin/runs/analytics', '/admin/settings/benchmarks', '/admin/settings/ai/usage']],
  ] as const)('%s holds its cards, in order', (label, paths) => {
    expect(ADMIN_SECTIONS.find((s) => s.label === label)?.cards.map((c) => c.path)).toEqual(paths);
  });

  it('keeps Access and Observability as they were, and Operations plus Android app', () => {
    for (const path of ['/admin/settings/users', '/admin/settings/organization', '/admin/settings/organizations', '/admin/settings/oauth-clients']) expect(groupOf(path)).toBe('Access');
    for (const path of ['/admin/settings/jobs', '/admin/settings/jobs/insights', '/admin/settings/doctor', '/admin/settings/webhooks', '/admin/settings/alerts', '/admin/settings/about', '/admin/settings/broadcasts', '/admin/settings/db-backup', '/admin/settings/software-update', '/admin/settings/android']) expect(groupOf(path)).toBe('Operations');
    for (const path of ['/admin/settings/telemetry', '/admin/settings/telemetry/explorer', '/admin/settings/telemetry/dashboard']) expect(groupOf(path)).toBe('Observability');
  });

  it('neither hub has a Browser agent group (the user hub was regrouped by E63.5, #1498)', () => {
    expect(USER_SETTINGS_SECTIONS.map((s) => s.label)).not.toContain('Browser agent');
  });
});
