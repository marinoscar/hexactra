import { TASKS_PERMISSIONS } from '../../tasks/tasks.permissions';

/**
 * A run's calls (E64.6, #1509). No permission of their own: a call is part of its run, so reading one needs what reading the run needs
 * (`runs:read`), and only the run's owner ever sees it (the routes read the run through `forUser`). Like the run recording's routes.
 */
export const CALLS_PERMISSIONS = {
  CALLS_READ: TASKS_PERMISSIONS.RUNS_READ.id,
  /** Join (E64.12), Hang up and the other controls of a call under way: what controlling the run needs (`runs:write`). */
  CALLS_CONTROL: TASKS_PERMISSIONS.RUNS_WRITE.id,
} as const;
