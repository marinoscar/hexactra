// Health checks (E59.2, #1293): the owner's tasks with whether their runs are health checks and the last verdict, read once for a
// screen (the Tasks page, a task's page, Home). A failed read leaves it empty: nothing here blocks the page.
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useCallback, useEffect, useMemo, useState } from 'react';

export type HealthProblem = 'asked' | 'stalled' | 'failed' | 'slow' | 'connection';

/** One task as `GET /api/tasks/health` returns it. */
export interface TaskHealth {
  taskId: string;
  taskName: string;
  on: boolean;
  source: 'owner' | 'default';
  site: string | null;
  status: 'ok' | 'failed' | null;
  problem: HealthProblem | null;
  reason: string | null;
  fix: string | null;
  lastRunId: string | null;
  checkedAt: string | null;
  signedInAt: string | null;
}

export interface TaskHealthSite {
  site: string;
  signedInAt: string | null;
  status: 'ok' | 'failed' | null;
}

export interface TaskHealthList {
  items: TaskHealth[];
  sites: TaskHealthSite[];
}

export interface UseTaskHealth {
  /** `null` until loaded (or when the viewer may not read tasks). */
  health: TaskHealthList | null;
  /** By task id. */
  byTask: Map<string, TaskHealth>;
  reload: () => void;
  /** Sets a task's switch (`null`: back to the default rule) and keeps the answer. */
  set: (taskId: string, enabled: boolean | null) => Promise<TaskHealth>;
}

export function useTaskHealth(): UseTaskHealth {
  const { api, viewer } = usePlatformHost();
  const allowed = viewer.hasPermission('tasks:read');
  const [health, setHealth] = useState<TaskHealthList | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!allowed) return;
    let stale = false;
    api
      .get<TaskHealthList>('/tasks/health')
      .then((h) => {
        if (!stale) setHealth(h);
      })
      .catch(() => {
        if (!stale) setHealth({ items: [], sites: [] });
      });
    return () => {
      stale = true;
    };
  }, [api, allowed, version]);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  const set = useCallback(
    async (taskId: string, enabled: boolean | null) => {
      const item = await api.put<TaskHealth>(`/tasks/${taskId}/health`, { enabled });
      setHealth((h) => (h ? { ...h, items: h.items.some((i) => i.taskId === taskId) ? h.items.map((i) => (i.taskId === taskId ? item : i)) : [...h.items, item] } : h));
      return item;
    },
    [api],
  );
  const byTask = useMemo(() => new Map((health?.items ?? []).map((i) => [i.taskId, i])), [health]);
  return { health: allowed ? health : null, byTask, reload, set };
}
