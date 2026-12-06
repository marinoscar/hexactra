// The platform's invariants, run against THIS app (`runPlatformConformance`).
// The package owns each scan; the app supplies only its own data. A suite
// that ships with a slice registers when its testing entry is imported, and
// runs only when this file gives it options: the suites of an OPTIONAL slice
// (`packages/shared/slices.json`) get theirs only while that slice is enabled.
import '@marinoscar/platform-api/identity/testing';
import '@marinoscar/platform-api/host/testing';
import '@marinoscar/platform-api/user-data/testing';
import '@marinoscar/platform-api/credentials/testing';
import '@marinoscar/platform-api/storage/testing';
import '@marinoscar/platform-api/email/testing';
import '@marinoscar/platform-api/notifications/testing';
import '@marinoscar/platform-api/sharing/testing';
import '@marinoscar/platform-api/ai/testing';
import '@marinoscar/platform-api/db-backup/testing';
import '@marinoscar/platform-api/exports/testing';
import '@marinoscar/platform-api/onboarding/testing';
import '@marinoscar/platform-api/android-app/testing';
import '@marinoscar/platform-api/telemetry/testing';

import { join } from 'node:path';
import {
  buildPermissionCatalog,
  catalogGrants,
  permissionRegistry,
  roleRegistry,
  userOwnedModelRegistry,
} from '@marinoscar/platform-api/core';
import { IS_PUBLIC_KEY } from '@marinoscar/platform-api/identity';
import { platformPermissionCatalog } from '@marinoscar/platform-api/manifest';
import { readSchemaDatamodel, runPlatformConformance } from '@marinoscar/platform-api/testing';
import { RAW_SQL_INDEXES } from '@marinoscar/platform-db';
import { Prisma } from '@prisma/client';

// Fills the registries: the platform's entries, then the app's.
import '../src/platform/registrations';
import { AppModule } from '../src/app.module';
import { PERMISSION_OPTIONS } from '../src/platform/permissions';
import { ALL_SLICES } from '../src/platform/slices/definitions';
import { isSliceEnabled } from '../src/platform/slices/manifest';

const SOURCE_ROOT = join(__dirname, '..', 'src');
const API_ROOT = join(__dirname, '..');
const WEB_SOURCE_ROOT = join(API_ROOT, '..', 'web', 'src');
const MANIFESTS = [join(API_ROOT, 'package.json'), join(API_ROOT, '..', 'web', 'package.json'), join(API_ROOT, '..', '..', 'package.json')];

/** The suites of the optional slices that are on. */
function sliceSuites() {
  return {
    ...(isSliceEnabled('credentials') ? { credentials: { appOwners: ['notes', 'fabric', 'secrets', 'connections', 'service_credentials'] } } : {}),
    ...(isSliceEnabled('storage')
      ? { storage: { requiredPrefixIds: isSliceEnabled('db-backup') ? ['database-backups'] : [] } }
      : {}),
    ...(isSliceEnabled('email')
      ? { email: { samples: { 'org-invitation': { recipientEmail: 'guest@example.test', orgName: 'Org Kappa', roleName: 'viewer' }, 'notes-archived': { count: 2 } } } }
      : {}),
    ...(isSliceEnabled('notifications') ? { notifications: { afterCommitAllowlist: [] } } : {}),
    ...(isSliceEnabled('sharing')
      ? {
          sharing: {
            schemaPath: join(API_ROOT, 'prisma', 'schema'),
            migrationsDir: join(API_ROOT, 'prisma', 'migrations'),
            rootModule: AppModule,
            isPublic: (target: object) => Reflect.getMetadata(IS_PUBLIC_KEY, target) === true,
            groupOwnedModels: {},
            // The committed snapshot of the shareable resource types (platform/sharing/resource-types.ts: the sample `document`).
            // A type id is permanent once grants of it exist.
            resourceTypeIds: ['document'],
          },
        }
      : {}),
    ...(isSliceEnabled('ai')
      ? {
          // The five suites that boot the app (kill switch, RBAC matrix, secret egress, key policy, jobs
          // server-only) run in `ai-conformance.spec.ts`, over a mocked database; the two source scans are here.
          // No provider SDK anywhere in the app or the web (AI rule 1).
          aiNoSdkLeak: {
            apiTrees: [{ name: 'apps/api/src', root: SOURCE_ROOT, minFiles: 20 }],
            webTrees: [{ name: 'apps/web/src', root: WEB_SOURCE_ROOT, minFiles: 5 }],
            noSdkManifests: MANIFESTS,
          },
          aiOrchestrationBoundary: {
            apiSourceRoots: [SOURCE_ROOT],
            webSourceRoots: [WEB_SOURCE_ROOT],
            packageJsonPaths: MANIFESTS,
            allowedRoots: {},
            minApiFiles: 20,
          },
        }
      : {}),
    ...(isSliceEnabled('db-backup') ? { dbBackup: {} } : {}),
    ...(isSliceEnabled('exports')
      ? { exports: { datamodel: Prisma.dmmf.datamodel, permissions: permissionRegistry.list() } }
      : {}),
    ...(isSliceEnabled('onboarding')
      ? { onboarding: { permissions: permissionRegistry.list(), factSamples: { 'notes.noteCount': 0 }, minSteps: 3 } }
      : {}),
    ...(isSliceEnabled('android-app')
      ? { androidApp: { rawSqlIndexNames: RAW_SQL_INDEXES.map((index) => index.name) } }
      : {}),
    // The metric groups are the registry's: the platform's six plus the app's (`activity`), registered by
    // `TelemetryModule.forRoot` when AppModule is imported above. The slice's own cron lives in the package,
    // outside this app's source roots, so `cronSourceRoots` is left out.
    ...(isSliceEnabled('telemetry') ? { telemetry: {} } : {}),
  };
}

runPlatformConformance({
  sourceRoots: [SOURCE_ROOT],
  suites: {
    // Every @Cron only enqueues (CLAUDE.md queue rule 1). No exemption.
    cronEnqueueOnly: { exempt: [], minCronFiles: 1 },
    // Every foreign key to User in the composed schema (the platform's models
    // and the app's fragments) has a registry entry whose purge matches
    // onDelete: the platform's inventory and the app's, as registered.
    userOwnedData: {
      schemaPath: join(__dirname, '..', 'prisma', 'schema'),
      policies: userOwnedModelRegistry.list(),
      // The raw SQL of every slice's code that is in the tree, enabled or not
      // (the scan reads every file under src/), each argued (`ApiSlice.rawSql`).
      rawSqlAllowlist: [
        ...Object.values(ALL_SLICES).flatMap((slice) => slice.rawSql ?? []),
        // The app's own raw SQL, each argued.
        {
          file: 'decision-model/comparison.service.ts',
          why: 'Compare now (E62.12) takes a transaction-scoped advisory lock on the task (`pg_advisory_xact_lock(hashtextextended(...))`) so two starts never create two live pairs of one task. The key is built from the task id the service already resolved as the caller\'s own; it reads and writes no row.',
        },
        {
          file: 'decision-model/run-agent-mode.service.ts',
          why: 'Alternate (E62.12) takes a transaction-scoped advisory lock on the task (`pg_advisory_xact_lock(hashtextextended(...))`) so two runs starting at once never take the same turn. The key is built from the run\'s own task id, read from the run row; it reads and writes no row.',
        },
        {
          file: 'decision-model/comparison-report.service.ts',
          why: 'A comparison\'s report (E62.13) reads one JSON field of `runs.transcript` (the Knowledge Graph step seqs) in SQL, so the transcript never leaves the database. Every value is a bound parameter, and the statement is bound to `user_id = <the caller>`.',
        },
        {
          file: 'decision-model/run-mode-facts.ts',
          why: 'A task\'s runs per mode (E62.13) read one JSON field of `runs.transcript` (the Knowledge Graph step seqs) and count stall steps per run with a GROUP BY, which Prisma cannot express without loading every step. Every value is a bound parameter, and both statements are bound to `runs.user_id = <the caller>`.',
        },
        {
          file: 'tasks/runs.query.ts',
          why: 'The runs list (#420) reads the policy summary out of `runs.policy_snapshot` in SQL, so the snapshot never leaves the database, and settles a keyset cursor to the microsecond, which a JavaScript date cannot hold. Both statements are bound to `user_id = <the caller>`.',
        },
        {
          file: 'platform/ai/ai-usage-ledger.doctor-check.ts',
          why: 'The `ai.usage_ledger` Doctor check (#731) compares deployment-wide totals: counts and sums over `ai_usage_events` (FILTER per operation and feature) and `sum(runs.input_tokens)`, for the last 7 days, through the system client. Admin-only (Doctor), aggregates only, no row content; every value is a bound parameter and no id comes from a request.',
        },
        {
          file: 'usage/usage-rollup.service.ts',
          why: 'The AI usage rollups (#732) replace a window of hours with the ledger\'s sums in one statement (GROUP BY per hour and dimension, jsonb unit sums, date_trunc in UTC) and read reports as the rollups UNION ALL the unrolled ledger, which Prisma cannot express. The tables hold counts and ids only; every value is a bound parameter; a user\'s report is filtered to the caller\'s own `user_id` by the service.',
        },
        {
          file: 'tasks/run-retention.service.ts',
          why: 'Run retention (#422) ranks a user\'s finished runs per task with a window function (ROW_NUMBER() OVER (PARTITION BY task_id)) to find those beyond the newest N, in one statement shared by the preview and the job. Every value is a bound parameter and the statement is bound to one `user_id`: the caller in the routes, the user being processed in the system job.',
        },
        {
          file: 'run-insights/run-stats.service.ts',
          why: 'Run statistics (E53.1, #1069) aggregate the caller\'s runs per group in one statement: count FILTER per status, percentile_cont(0.5) and percentile_disc(0.9) per measure, GROUPING SETS for the groups and the total, and days and weeks in a time zone, which Prisma cannot express. The WHERE is `runWhereSql`, which starts with `r.user_id = <the caller>`, except for the admin statistics (E53.2): a route behind `run_stats:read_all`, read through the system client with the reason `admin-aggregate`, aggregates only, labels by id (never another user\'s task or policy name); every value (ids, statuses, the goal search, the time zone) is a bound parameter. It reads numbers and grouping keys only, never a goal, a result or a step.',
        },
        {
          file: 'runner/host/finish-run.ts',
          why: 'Saving a chunk adds the models it used to `runs.models` (E54.0, #1081) in one statement (`ARRAY(SELECT DISTINCT … unnest(models || new))`), so two chunks never lose each other\'s models, which Prisma\'s `push` cannot express without duplicates. It runs only after the lease-guarded update succeeded, binds `id` and `user_id` of the run this job holds, and every value is a bound parameter (provider:model names from the provider\'s response, never request text).',
        },
        {
          file: 'tasks/task-summary.service.ts',
          why: 'The task list filters and sorts on facts computed from schedules and runs, and the summaries and statistics aggregate runs per task (FILTER, DISTINCT ON, percentile_cont, days in a time zone): one statement each instead of one per task. Every statement binds the caller\'s `user_id`.',
        },
        {
          file: 'mcp/mcp.rate-limit.pg.ts',
          why: 'The shared rate limiter (#517) counts a hit in one statement so that several API processes never both take the last slot: an INSERT … ON CONFLICT DO UPDATE … WHERE on `rate_limit_windows` re-checks the limit under the row lock, which Prisma\'s upsert cannot express. The table holds bucket names (`grant:<id>`, `unauth:<address>`), no user-owned rows; every value is a bound parameter.',
        },
        {
          file: 'memories/memories.service.ts',
          why: 'Memories (#551) take a transaction-scoped advisory lock (`pg_advisory_xact_lock(hashtext(\'memories:<user id>\'))`) before checking the 500-memory limit and the case-insensitive label rule, so two concurrent writes of one user cannot both pass; Prisma has no lock primitive. The only value is the bound caller id; the statement reads and writes no rows.',
        },
        {
          file: 'skills/skills.service.ts',
          why: 'Skills (#1008) take a transaction-scoped advisory lock (`pg_advisory_xact_lock(hashtext(\'skills:<user id>\'))`) before checking the 100-skill limit and the case-insensitive name rule, so two concurrent writes of one user cannot both pass; Prisma has no lock primitive. The only value is the bound caller id; the statement reads and writes no rows.',
        },
        {
          file: 'agent-files/agent-files.service.ts',
          why: 'The agent file store (E57.2, #1135) takes a transaction-scoped advisory lock (`pg_advisory_xact_lock(hashtextextended(\'agent-files:<user id>\', 0))`) before it sums the owner\'s stored bytes and makes a written file ready, so two concurrent writes of one user cannot both pass the owner quota; Prisma has no lock primitive. The only value is the bound owner id; the statement reads and writes no rows.',
        },
        {
          file: 'agent-files/agent-files-retention.jobs.ts',
          why: 'The agent files retention job (E57.3, #1136) shortens the files already held when the administrator lowers `files.keepHours`: one UPDATE sets `expires_at = created_at + make_interval(hours => <keepHours>)` where that is earlier than the stored expiry. Prisma cannot set a column from another column. It is a deployment-wide housekeeping job with no caller, so it is not scoped to a user; the only value is the bound number of hours, read from the validated system settings.',
        },
        {
          file: 'connections/connections.service.ts',
          why: 'Connections (E39.2) take a transaction-scoped advisory lock (`pg_advisory_xact_lock(hashtext(\'connections:<user id>\'))`) before moving a default account (at most one per provider and capability group) so two concurrent writers of one user cannot both claim it; Prisma has no lock primitive. The only value is the bound caller id; the statement reads and writes no rows.',
        },
        {
          file: 'benchmark/benchmark-runner.service.ts',
          why: 'A benchmark pass (E44.3) takes a transaction-scoped advisory lock (`pg_advisory_xact_lock(hashtextextended(\'benchmark:<benchmark id>\', 0))`) so two `benchmark.advance` jobs of one benchmark cannot both start a trial. The key is a bound parameter built from the benchmark\'s own id, the statement names no table and returns nothing.',
        },
        {
          file: 'benchmark/benchmarks.service.ts',
          why: 'Starting a benchmark (E44.3) takes a transaction-scoped advisory lock (`pg_advisory_xact_lock(hashtextextended(\'benchmark:start\', 0))`, a constant key) so two requests cannot both find the same node and profile free. The statement names no table and returns nothing.',
        },
        {
          file: 'kgraph/kgraph-read.service.ts',
          why: "The Knowledge Graph reads (E46.19, #793) pick each procedure's shown version with a LATERAL join and read only parts of its `graph` JSON (the step count, or the steps without their checks, guards and element references, none of its screens or elements), so the map never loads whole versions (the E46.4 load test); a run's replay ids are read out of `runs.transcript` so the transcript never leaves the database. Every statement binds the caller's `user_id` and joins only rows of that user; every value is a bound parameter.",
        },
        {
          file: 'runner/run-live.controller.ts',
          why: "The run page's live stream (#1355) reads a running run's plan as `runs.transcript->'plan'` only, after new steps, so the rest of the run's memory never leaves the database on each refresh. The statement binds the run id and the caller's `user_id`; both are bound parameters, and the result is masked by `runPlanView` as GET /runs/:id masks it.",
        },
        {
          file: 'home/home.service.ts',
          why: 'The Home summary (#430) reads each block in one statement: a window count beside the limited rows, a task name joined on the same user, three named fields out of `runs.policy_snapshot` (the snapshot never leaves the database), and the week bucketed by day in a time zone. Every statement binds the caller\'s `user_id` (`owner_user_id` for questions) and joins only rows of that user.',
        },
      ],
      registerIn: 'src/notes/notes.ownership.ts (or your module\'s own *.ownership.ts)',
    },
    // Every route reachable from AppModule declares @Auth() or @Public(), and
    // every permission it names is one the seed writes.
    identity: {
      rootModule: AppModule,
      permissions: permissionRegistry.list(),
      roles: roleRegistry.list(),
      grants: catalogGrants(buildPermissionCatalog()),
      minRoutes: 4,
    },
    // The host core: exactly one APP_GUARD and it is the maintenance guard
    // (no global JWT guard), one PlatformHostCoreModule, the `{ data }`
    // envelope and the exception filter registered once.
    host: { rootModule: AppModule },
    // The OAuth server (#459): the MCP scopes name registered permissions, the `/api/mcp`
    // resource lists only them and owns its prefix alone, an `oat_` token is confined to it
    // and narrowed, session-only routes refuse it, and its 401 carries the challenge.
    oauthServer: {
      rootModule: AppModule,
      permissions: permissionRegistry.list().map((permission) => permission.id),
      secretEgress: { skip: 'it needs a real flow and a database: mcp-oauth.db.spec.ts runs checkOAuthSecretEgress over one' },
    },
    // Every user-owned model has a keep-or-delete decision in src/platform/user-data/user-data.manifest.ts.
    userData: { datamodel: readSchemaDatamodel(join(__dirname, '..', 'prisma', 'schema')) },
    ...sliceSuites(),
  },
});

// What the seed writes (`prisma/seed.ts` composes the catalog from the same
// options) is exactly what the registries hold.
describe('the seeded permission catalog', () => {
  it('equals the registries the app registered', () => {
    expect(platformPermissionCatalog(PERMISSION_OPTIONS)).toEqual(buildPermissionCatalog());
  });
});
