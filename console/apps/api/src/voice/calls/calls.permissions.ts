import { TASKS_PERMISSIONS } from '../../tasks/tasks.permissions';

/**
 * A run's calls (E64.6, #1509). No permission of their own: a call is part of its run, so reading one needs what reading the run needs
 * (`runs:read`), and only the run's owner ever sees it (the routes read the run through `forUser`). Like the run recording's routes.
 */
export const CALLS_PERMISSIONS = {
  CALLS_READ: TASKS_PERMISSIONS.RUNS_READ.id,
} as const;
