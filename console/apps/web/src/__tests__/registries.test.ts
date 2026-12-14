import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DANGER_ZONE_GROUP_LABEL, dangerZoneLastViolations } from '@marinoscar/platform-web/user-data/headless';

import { ADMIN_SECTIONS } from '../config/adminSections';
import { NAVIGATION, PHONE_BAR_KEYS, PHONE_NAVIGATION } from '../config/navigation';
import { AGENT_CAN_USE_GROUP, AGENT_KNOWS_GROUP, AGENT_RUNS_GROUP, CONTROL_APPS_GROUP, COST_HISTORY_GROUP, USER_SETTINGS_SECTIONS } from '../config/userSettingsSections';

const AGENT_GROUPS = [AGENT_CAN_USE_GROUP, AGENT_KNOWS_GROUP, AGENT_RUNS_GROUP, COST_HISTORY_GROUP, CONTROL_APPS_GROUP] as const;
import { sliceRoutes } from '../slices/manifest';

// The Settings UI Pattern, as tests: every card is reachable (App.tsx has its
// route) and the app's own card declares the exact permission its API route
// enforces. The packaged cards are checked by the platform's own suites.
const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const appSource = read('../App.tsx');
// Every path the app routes: the core's literal routes in App.tsx and the enabled slices' (src/slices/<id>.tsx).
const routedPaths = new Set([...[...appSource.matchAll(/path="([^"]+)"/g)].map((match) => match[1]!), ...sliceRoutes.map((route) => route.path)]);
const cards = [...ADMIN_SECTIONS, ...USER_SETTINGS_SECTIONS].flatMap((section) => section.cards);

describe('settings registries', () => {
  it('give every card a unique path', () => {
    const paths = cards.map((card) => card.path);
    expect(paths.every(Boolean)).toBe(true);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it.each(cards.map((card) => [card.path!]))('route %s exists (App.tsx or an enabled slice)', (path) => {
    expect(routedPaths.has(path.replace(/^\//, ''))).toBe(true);
  });

  it('keep the Danger Zone group last in both hubs', () => {
    expect(dangerZoneLastViolations(ADMIN_SECTIONS, '/admin/settings/factory-reset')).toEqual([]);
    expect(dangerZoneLastViolations(USER_SETTINGS_SECTIONS, '/settings/danger-zone')).toEqual([]);
  });

  it('gate the About card with the permission GET /api/admin/about enforces (the host slice default)', () => {
    const card = cards.find((c) => c.path === '/admin/settings/about');
    expect(card?.permission).toBe('system_settings:read');
    expect(appSource).toMatch(/path="admin\/settings\/about" element=\{<Gate permission="system_settings:read">/);
    // The API binds AboutModule without a `permission` override, so the slice's default applies.
    expect(read('../../../api/src/platform/about.config.ts')).not.toMatch(/permission\s*:/);
  });

  it('have no My notes card or route: the starter\'s sample feature is gone (#1494)', () => {
    expect(cards.find((c) => c.path === '/notes')).toBeUndefined();
    expect(cards.some((c) => [c.permission ?? []].flat().some((p) => p.startsWith('notes:')))).toBe(false);
    // `/notes` only redirects to Settings, where the card was (no route breaks, epic E63).
    expect(appSource).toMatch(/<Route path="notes" element=\{<Navigate to="\/settings" replace \/>\} \/>/);
    expect(appSource).not.toMatch(/NotesPage/);
  });
});

// The shell's navigation (the rail, the bottom bar, the user menu) reaches the
// same routes, behind the same permissions, as the cards.
describe('shell navigation', () => {
  it.each(NAVIGATION.destinations.filter((d) => d.path !== '/').map((d) => [d.path]))('destination %s has a route', (path) => {
    expect(routedPaths.has(path.replace(/^\//, ''))).toBe(true);
  });

  it('gate the Fleet destination with the permission the fleet API enforces', () => {
    const destination = NAVIGATION.destinations.find((d) => d.key === 'fleet');
    expect(destination?.permission).toBe('fleet:read');
  });

  it('pins the phone bottom bar: Chat, Tasks, Runs and Inbox, the first four destinations in that order (#1353)', () => {
    // The shell draws at most four tabs; with more destinations it draws the first
    // three and "More". Four keys means four tabs and no "More": Chat is the home
    // (#713), Tasks and Runs the main things, Inbox the agent's questions.
    expect([...PHONE_BAR_KEYS]).toEqual(['chat', 'tasks', 'runs', 'inbox']);
    expect(NAVIGATION.destinations.slice(0, 4).map((d) => d.key)).toEqual([...PHONE_BAR_KEYS]);
    expect(PHONE_NAVIGATION.destinations.map((d) => d.label)).toEqual(['Chat', 'Tasks', 'Runs', 'Inbox']);
    // Active state still resolves against every destination's routes.
    expect(PHONE_NAVIGATION.destinationRoutes).toBe(NAVIGATION.destinationRoutes);
  });

  it('keeps Fleet, Settings and Administration in the full table the user menu and the rail draw', () => {
    // The Knowledge Graph (E46.20) shows only while the `kgraph` feature is on (both switches), behind what GET /api/kgraph/procedures enforces.
    // Files (E57.5, #1138) comes after the daily four (the phone's bar; Overview was removed in E63.2), behind what GET /api/files enforces.
    expect(NAVIGATION.destinations.slice(4).map((d) => d.key)).toEqual(['files', 'kgraph', 'fleet', 'settings', 'console']);
    const files = NAVIGATION.destinations.find((d) => d.key === 'files');
    expect([files?.path, files?.permission]).toEqual(['/files', 'files:read']);
    const kgraph = NAVIGATION.destinations.find((d) => d.key === 'kgraph');
    expect([kgraph?.path, kgraph?.permission, kgraph?.feature]).toEqual(['/kgraph', 'kgraph:read', 'kgraph']);
  });

  it('mounts the phone bar and the Inbox count in the shell', () => {
    expect(appSource).toMatch(/bottomNav=\{<ShellBottomNav navigation=\{PHONE_NAVIGATION\} \/>\}/);
    expect(appSource).toMatch(/AppPlatformHost, InboxCountProvider,/);
  });
});

// The browser agent's cards (#407): the exact strings the API routes enforce,
// the AI-dependent ones behind the `ai` feature, appended as their own group
// so no existing card moves.
describe('browser agent cards', () => {
  const group = (sections: typeof ADMIN_SECTIONS) => sections.find((s) => s.label === 'Browser agent');
  // Administration has no Browser agent group since E63.6 (#1499): its cards are found by path, in the order listed.
  const adminCards = (paths: readonly string[]) => paths.map((path) => ADMIN_SECTIONS.flatMap((s) => s.cards).find((c) => c.path === path));
  // E63.5 (#1498): the Settings hub's agent cards, across its five agent groups (webhooks are the platform's card, not an agent card).
  const userAgentCards = () =>
    USER_SETTINGS_SECTIONS.filter((s) => (AGENT_GROUPS as readonly string[]).includes(s.label))
      .flatMap((s) => s.cards)
      .filter((c) => c.path !== '/settings/webhooks');
  const policiesController = read('../../../api/src/policies/policies.controller.ts');
  const approvalsController = read('../../../api/src/approvals/approval-rules.controller.ts');
  const secretsController = read('../../../api/src/secrets/secrets.controller.ts');
  const secretsActivityController = read('../../../api/src/secrets/secrets-activity.controller.ts');
  const connectionsController = read('../../../api/src/connections/connections.controller.ts');
  const connectionsAdminController = read('../../../api/src/connections/connections-admin.controller.ts');
  // The platform's system settings routes (GET /api/system-settings) and their permission ids.
  const settingsPermissions = readFileSync(join(__dirname, '..', '..', '..', '..', 'node_modules', '@marinoscar', 'platform-api', 'dist', 'settings', 'settings.permissions.js'), 'utf8');

  it('the user cards: Agent policies and Model tiers, behind what GET /api/agent-policies enforces', () => {
    const listRoute = /@Get\(\)\s*\n\s*@ApiDataResponse\([^)]*\)\)?\s*\n\s*@Auth\(\{ permissions: \['([^']+)'\] \}\)/.exec(policiesController);
    expect(listRoute?.[1]).toBe('agent_policies:read');
    const approvalsList = /@Get\(\)\s*\n\s*@ApiDataResponse\([^)]*\)\s*\n\s*@Auth\(\{ permissions: \['([^']+)'\] \}\)/.exec(approvalsController);
    expect(approvalsList?.[1]).toBe('approvals:read');
    const secretsStatus = /@Get\('status'\)\s*\n\s*@ApiDataResponse\([^)]*\)\s*\n\s*@Auth\(\{ permissions: \['([^']+)'\] \}\)/.exec(secretsController);
    expect(secretsStatus?.[1]).toBe('secrets:read');
    const connectionsList = /@Get\(\)\s*\n\s*@ApiDataResponse\([^)]*\)\)?\s*\n\s*@Auth\(\{ permissions: \['([^']+)'\] \}\)/.exec(connectionsController);
    expect(connectionsList?.[1]).toBe('connections:read');
    const byPath = (a: readonly unknown[], b: readonly unknown[]) => String(a[0]).localeCompare(String(b[0]));
    expect(userAgentCards().map((c) => [c.path, c.permission, c.feature]).sort(byPath)).toEqual([
      ['/settings/agent-policies', listRoute![1], undefined],
      ['/settings/agent-model-tiers', 'agent_policies:read', 'ai'],
      // #422, appended.
      ['/settings/run-history', 'runs:delete', undefined],
      // #464, appended: what GET /api/connected-apps enforces.
      ['/settings/ai-apps', 'connected_apps:read', undefined],
      // #551, appended: what GET /api/memories enforces.
      ['/settings/memories', 'memories:read', undefined],
      // #554, appended: what GET /api/approval-rules enforces.
      ['/settings/approvals', approvalsList![1], undefined],
      // #593, appended: what GET /api/secrets/status enforces.
      ['/settings/secrets', secretsStatus![1], undefined],
      // E39.2 (#599), appended: what GET /api/connections enforces.
      ['/settings/connections', connectionsList![1], undefined],
      // E43.4 (#734), appended: what GET /api/usage/report enforces for the caller's own usage.
      ['/settings/usage', 'usage:read', undefined],
      // E43.5 (#735), appended: the user's own `agentPricing` in GET/PATCH /api/user-settings.
      ['/settings/model-prices', 'user_settings:read', undefined],
      // E55.1 (#1094): the user's own `aiHelpers` in GET/PATCH /api/user-settings; only with the AI slice.
      ['/settings/helper-models', 'user_settings:read', 'ai'],
      // E46.20 (#794), appended: what GET /api/kgraph/status enforces.
      ['/settings/kgraph', 'kgraph:read', undefined],
      // E50.5 (#975) appended `/settings/web-search`; E50.14 (#984) made it a section of Accounts and tools (one card).
      // #1008, appended: what GET /api/skills enforces.
      ['/settings/skills', 'skills:read', undefined],
      // E62.15 (#1412), appended: what GET /api/me/decision-model enforces, shown only while the administrator's switch is on.
      ['/settings/decision-model', 'user_settings:read', 'decisionModel'],
    ].sort(byPath));
  });

  it('the admin cards: model tiers (AI), ceilings and prices, behind what GET /api/system-settings enforces', () => {
    expect(settingsPermissions).toMatch(/SYSTEM_SETTINGS_READ: \{\s*id: 'system_settings:read'/);
    const expected = [
      ['Agent model tiers', '/admin/settings/agent-model-tiers', 'system_settings:read', 'ai'],
      ['Agent budget ceilings', '/admin/settings/agent-ceilings', 'system_settings:read', undefined],
      ['Model prices', '/admin/settings/agent-pricing', 'system_settings:read', undefined],
      // #422, appended.
      ['Run history limit', '/admin/settings/run-history', 'system_settings:read', undefined],
      // #464, appended; #465 made it "AI app limits" (same route, same permission).
      ['AI app limits', '/admin/settings/ai-app-limits', 'system_settings:read', undefined],
      // #593, appended: what GET /api/secrets/admin/summary enforces.
      ['Saved logins for everyone', '/admin/settings/secrets', 'system_settings:read', undefined],
      // E39.2 (#599), appended: what GET /api/connections/admin/apps enforces.
      ['Google and Microsoft apps', '/admin/settings/connections', 'system_settings:read', undefined],
      // E40.4 (#688), appended: the `questions` namespace of the system settings.
      ['Request history', '/admin/settings/request-history', 'system_settings:read', undefined],
      // E43.4 (#734), appended: what GET /api/usage/report?scope=all enforces.
      ['AI usage & cost', '/admin/settings/usage', 'ai_config:read', undefined],
      // E45.6 (#761), appended: the `recordings` namespace of the system settings.
      ['Run recordings', '/admin/settings/run-recordings', 'system_settings:read', undefined],
      // E46.20 (#794), appended: what GET and PUT /api/admin/kgraph/settings enforce.
      ['Knowledge Graph for everyone', '/admin/settings/kgraph', 'kgraph:admin', undefined],
      // E44.5 (#743), appended: what GET /api/benchmarks enforces.
      ['Benchmarks', '/admin/settings/benchmarks', 'benchmarks:read', undefined],
      // E50.5 (#975), appended: what GET /api/web-search/admin enforces.
      ['Web search', '/admin/settings/web-search', 'system_settings:read', undefined],
      // #1008, appended: the `skills` namespace of the system settings.
      ['Skills for everyone', '/admin/settings/skills', 'system_settings:read', undefined],
      // E53.5 (#1073), appended: what GET /api/admin/runs/stats enforces.
      ['Runs analytics', '/admin/runs/analytics', 'run_stats:read_all', undefined],
      // E57.3 (#1136), appended: what GET /api/admin/files/settings enforces.
      ['Agent files', '/admin/settings/agent-files', 'system_settings:read', undefined],
      // E62.15 (#1412), appended: what GET /api/admin/decision-model enforces.
      ['Decision model for everyone', '/admin/settings/decision-model', 'system_settings:read', undefined],
    ] as const;
    expect(adminCards(expected.map((c) => c[1])).map((c) => c && [c.title, c.path, c.permission, c.feature])).toEqual(expected);
    expect(/@Get\(\)\s*\n\s*@ApiDataResponse\([^)]*\)\)?\s*\n\s*@Auth\(\{ permissions: \['([^']+)'\] \}\)/.exec(connectionsAdminController)?.[1]).toBe('system_settings:read');
    // E57.3 (#1136): the Agent files card's permission is the one GET /api/admin/files/settings enforces.
    expect(/@Get\('settings'\)\s*\n\s*@ApiDataResponse\([^)]*\)\s*\n\s*@Auth\(\{ permissions: \['([^']+)'\] \}\)/.exec(read('../../../api/src/agent-files/agent-files-admin.controller.ts'))?.[1]).toBe('system_settings:read');
    // E62.15 (#1412): the Decision model card's permission is the one GET /api/admin/decision-model enforces.
    expect(/@Get\(\)\s*\n\s*@ApiDataResponse\([^)]*\)\s*\n\s*@Auth\(\{ permissions: \['([^']+)'\] \}\)/.exec(read('../../../api/src/decision-model/decision-model.controller.ts'))?.[1]).toBe('system_settings:read');
    expect(/@Get\('admin\/summary'\)\s*\n\s*@ApiDataResponse\([^)]*\)\s*\n\s*@Auth\(\{ permissions: \['([^']+)'\] \}\)/.exec(secretsActivityController)?.[1]).toBe('system_settings:read');
  });

  it('are appended: the existing groups keep their order and cards, the new group comes after them', () => {
    // Administration is grouped by intent since E63.6 (#1499, `admin-groups.test.ts`); the Browser fabric card still opens it.
    expect(ADMIN_SECTIONS[0]!.cards[0]!.path).toBe('/admin/settings/fabric');
    // E63.5 (#1498): the Settings hub's five agent groups come first, then Account and Security.
    const userLabels = USER_SETTINGS_SECTIONS.map((s) => s.label);
    expect(userLabels.slice(0, 7)).toEqual([...AGENT_GROUPS, 'Account', 'Security']);
    expect(userLabels).not.toContain('Notes');
    // No existing group gained one of the new cards.
    const newPaths = new Set(['/settings/agent-policies', '/settings/agent-model-tiers', '/settings/run-history', '/settings/ai-apps', '/settings/secrets']);
    for (const s of USER_SETTINGS_SECTIONS.filter((x) => !(AGENT_GROUPS as readonly string[]).includes(x.label))) {
      for (const c of s.cards) expect(newPaths.has(c.path!), `${s.label}: ${c.path}`).toBe(false);
    }
  });

  it('Run history (#422): the card carries what the retention routes enforce, and its route is gated by it', () => {
    const controller = read('../../../api/src/tasks/run-retention.controller.ts');
    const enforced = [...controller.matchAll(/@Auth\(\{ permissions: \['([^']+)'\] \}\)/g)].map((m) => m[1]);
    expect(enforced).toEqual(['runs:delete', 'runs:delete', 'runs:delete']);
    const card = userAgentCards().find((c) => c.path === '/settings/run-history');
    expect(card).toMatchObject({ title: 'Run history', description: 'How long finished runs are kept.', path: '/settings/run-history', permission: enforced[0] });
    expect(appSource).toMatch(/path="settings\/run-history" element=\{<Gate permission="runs:delete">/);
    expect(appSource).toMatch(/path="admin\/settings\/run-history" element=\{<Gate permission="system_settings:read">/);
  });

  it('route each page behind the card\'s permission (writes are gated in the pages)', () => {
    expect(appSource).toMatch(/path="settings\/agent-policies" element=\{<Gate permission="agent_policies:read">/);
    expect(appSource).toMatch(/path="settings\/agent-model-tiers" element=\{<Gate permission="agent_policies:read">/);
    expect(appSource).toMatch(/path="admin\/settings\/agent-model-tiers" element=\{<Gate permission="system_settings:read">/);
    expect(appSource).toMatch(/path="admin\/settings\/agent-ceilings" element=\{<Gate permission="system_settings:read">/);
    expect(appSource).toMatch(/path="admin\/settings\/agent-pricing" element=\{<Gate permission="system_settings:read">/);
    expect(appSource).toMatch(/path="settings\/secrets" element=\{<Gate permission="secrets:read">/);
    expect(appSource).toMatch(/path="admin\/settings\/secrets" element=\{<Gate permission="system_settings:read">/);
  });
});

// One word, one meaning (E63.4, #1497): "connections" names only what the agent uses; deployment plumbing never says "connection".
describe('card names (E63.4)', () => {
  const cards = [...USER_SETTINGS_SECTIONS, ...ADMIN_SECTIONS].flatMap((section) => section.cards);

  it('gives no two cards across both hubs the same title', () => {
    const seen = new Map<string, number>();
    for (const card of cards) seen.set(card.title, (seen.get(card.title) ?? 0) + 1);
    expect([...seen].filter(([, count]) => count > 1).map(([title]) => title)).toEqual([]);
  });

  it('puts no "Connection" in an Administration card title', () => {
    expect(ADMIN_SECTIONS.flatMap((section) => section.cards).filter((card) => /connection/i.test(card.title)).map((card) => card.title)).toEqual([]);
  });

  it('names the cards that shared the word Connections apart, at the same paths', () => {
    const title = (path: string) => cards.find((card) => card.path === path)?.title;
    expect(title('/settings/connections')).toBe('Accounts and tools');
    expect(title('/settings/secrets')).toBe('Saved logins');
    expect(title('/settings/ai-apps')).toBe('AI apps');
    expect(title('/admin/settings/connections')).toBe('Google and Microsoft apps');
    expect(title('/admin/settings/fabric')).toBe('Browser fabric');
    expect(title('/admin/settings/ai-app-limits')).toBe('AI app limits');
    expect(title('/admin/settings/secrets')).toBe('Saved logins for everyone');
  });

  it('says the direction in the first sentence of the cards about what the agent uses and what uses Hexactra', () => {
    const description = (path: string) => cards.find((card) => card.path === path)?.description ?? '';
    expect(description('/settings/connections')).toMatch(/^The agent uses/);
    expect(description('/settings/secrets')).toMatch(/^The agent uses/);
    expect(description('/settings/ai-apps')).toMatch(/can use Hexactra/);
    expect(description('/admin/settings/ai-app-limits')).toMatch(/can use Hexactra/);
  });
});


// The Settings hub's cards before E63.5 regrouped them (path, permission, feature), less My notes (E63.1 removes it).
const BEFORE_REGROUP = [
  '/settings/agent-model-tiers agent_policies:read ai',
  '/settings/agent-policies agent_policies:read -',
  '/settings/ai ai:use ai',
  '/settings/ai-apps connected_apps:read -',
  '/settings/android-app - -',
  '/settings/approvals approvals:read -',
  '/settings/connected-apps - oauthServer',
  '/settings/connections connections:read -',
  '/settings/danger-zone - -',
  '/settings/data-export - -',
  '/settings/decision-model user_settings:read decisionModel',
  '/settings/getting-started - -',
  '/settings/groups groups:read -',
  '/settings/helper-models user_settings:read ai',
  '/settings/kgraph kgraph:read -',
  '/settings/memories memories:read -',
  '/settings/model-prices user_settings:read -',
  '/settings/notifications - -',
  '/settings/profile - -',
  '/settings/run-history runs:delete -',
  '/settings/secrets secrets:read -',
  '/settings/skills skills:read -',
  '/settings/tokens - -',
  '/settings/usage usage:read -',
  '/settings/webhooks webhooks:read -',
];

// E63.5 (#1498): Settings is grouped by what the owner wants to do.
describe('Settings groups (E63.5)', () => {
  const cardsOf = (label: string) => USER_SETTINGS_SECTIONS.find((s) => s.label === label)?.cards.map((c) => c.title) ?? [];

  it('no Settings group holds more than 5 cards', () => {
    for (const s of USER_SETTINGS_SECTIONS) expect(s.cards.length, s.label).toBeLessThanOrEqual(5);
  });

  it('each agent group holds the cards the issue names, in order', () => {
    expect(cardsOf(AGENT_CAN_USE_GROUP)).toEqual(['Accounts and tools', 'Saved logins', 'Saved approvals']);
    expect(cardsOf(AGENT_KNOWS_GROUP)).toEqual(['Memories', 'Skills', 'Knowledge Graph']);
    expect(cardsOf(AGENT_RUNS_GROUP)).toEqual(['Agent policies', 'Model tiers', 'Helper models', 'Decision model']);
    expect(cardsOf(COST_HISTORY_GROUP)).toEqual(['My usage & cost', 'My model prices', 'Run history']);
    expect(cardsOf(CONTROL_APPS_GROUP).slice(0, 1)).toEqual(['AI apps']);
  });

  it('no Browser agent or Integrations group is left in Settings, and Danger Zone stays last', () => {
    const labels = USER_SETTINGS_SECTIONS.map((s) => s.label);
    expect(labels).not.toContain('Browser agent');
    expect(labels).not.toContain('Integrations');
    expect(labels.at(-1)).toBe(DANGER_ZONE_GROUP_LABEL);
  });

  it('every card keeps its path, permission and feature (the set before the regroup)', () => {
    const now = USER_SETTINGS_SECTIONS.flatMap((s) => s.cards)
      .filter((c) => c.path !== '/notes')
      .map((c) => `${c.path} ${c.permission ?? '-'} ${c.feature ?? '-'}`)
      .sort();
    // E63.7 (#1500) drops the platform's Connected apps card on purpose: AI apps is the one place for those grants.
    expect(now).toEqual([...BEFORE_REGROUP].filter((c) => !c.startsWith('/settings/connected-apps ')).sort());
  });
});
