import { useEffect, useState } from 'react';
import AddIcon from '@mui/icons-material/Add';
import FactCheckOutlinedIcon from '@mui/icons-material/FactCheckOutlined';
import InsightsOutlinedIcon from '@mui/icons-material/InsightsOutlined';
import { Box, Link, Snackbar, Typography } from '@mui/material';
import { Link as RouterLink, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { usePlatformHost } from '@marinoscar/platform-web/core';

import { NewRunDialog } from '../components/NewRunDialog';
import { RunList } from '../components/RunList';
import { ScheduledNext } from '../components/ScheduledNext';
import { NeedsReconnectBlock } from '../connections/NeedsReconnectBlock';
import { TaskSpendLine } from '../components/RunBudgetMeter';
import type { TaskSpend } from '../components/runBudget';
import { PageContainer, PageHeader, aboveBottomBar } from '../ui';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `/runs`: every run, filtered, searched and paged by the API (`GET /runs`,
 * `GET /runs/counts`), with select and bulk delete (`POST /runs/delete`). The
 * list itself is `RunList`; this page adds the header, "New run" (`POST /runs`)
 * and, on a task's view (`?taskId=`), that task's spend. Above the list (E63.2, #1495, what the removed Overview page showed):
 * an account that must be connected again, and the next scheduled runs.
 */
export function RunsPage() {
  const { api, viewer } = usePlatformHost();
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const taskId = params.get('taskId');
  const canRun = viewer.hasPermission('runs:write');
  // `?new=1` arrives with the dialog open (Home's "More options"); the parameter is then dropped, so a reload or
  // the Back button does not open it again.
  const [creating, setCreating] = useState(() => canRun && params.get('new') === '1');
  useEffect(() => {
    if (!params.has('new')) return;
    const next = new URLSearchParams(params);
    next.delete('new');
    setParams(next, { replace: true, state: location.state });
  }, [params, setParams, location.state]);
  /** The task's spend, on its runs view (#408). */
  const [spend, setSpend] = useState<{ name: string; spend30d?: TaskSpend } | null>(null);
  /** What another page says on arrival ("Run deleted", from the run page). */
  const [toast, setToast] = useState<string | null>(() => (location.state as { toast?: string } | null)?.toast ?? null);
  const canReadTasks = viewer.hasPermission('tasks:read');

  useEffect(() => {
    if (!taskId || !UUID.test(taskId) || !canReadTasks) return setSpend(null);
    let stale = false;
    api
      .get<{ name: string; spend30d?: TaskSpend }>(`/tasks/${encodeURIComponent(taskId)}`)
      .then((task) => {
        if (!stale) setSpend(task);
      })
      .catch(() => {
        if (!stale) setSpend(null);
      });
    return () => {
      stale = true;
    };
  }, [api, taskId, canReadTasks]);

  return (
    <PageContainer width="wide">
      <PageHeader
        title="Runs"
        primary={{ key: 'new', label: 'New run', Icon: AddIcon, onClick: () => setCreating(true), hidden: !canRun }}
        actions={[
          { key: 'review', label: 'Weekly review', Icon: FactCheckOutlinedIcon, to: '/runs/review' },
          { key: 'analytics', label: 'Analytics', Icon: InsightsOutlinedIcon, to: '/runs/analytics' },
        ]}
      />
      {!taskId && (
        <>
          <Box sx={{ mb: 2, '&:empty': { display: 'none' } }}>
            <NeedsReconnectBlock />
          </Box>
          <ScheduledNext />
        </>
      )}
      {spend && taskId && (
        <Box sx={{ mb: 2 }}>
          <Typography variant="subtitle1" component="h2">
            <Link component={RouterLink} to={`/tasks/${taskId}`} underline="hover" color="inherit">
              {spend.name}
            </Link>
          </Typography>
          <TaskSpendLine spend={spend.spend30d} />
        </Box>
      )}
      <RunList showTaskColumn onNewRun={canRun ? () => setCreating(true) : undefined} />
      {canRun && <NewRunDialog open={creating} onClose={() => setCreating(false)} onStarted={(id) => navigate(`/runs/${id}`)} />}
      <Snackbar open={toast !== null} autoHideDuration={6000} onClose={() => setToast(null)} message={toast} sx={{ bottom: aboveBottomBar(24) }} />
    </PageContainer>
  );
}
