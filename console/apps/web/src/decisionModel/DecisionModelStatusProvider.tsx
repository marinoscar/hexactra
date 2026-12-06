import { usePlatformHost } from '@marinoscar/platform-web/core';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';

import { getDecisionModelMe, type DecisionModelMe } from './api';

// The `decisionModel` feature (E62.15, registered in App.tsx): the user's Decision model card shows only while the administrator's
// switch is on.
declare module '@marinoscar/platform-web/settings/headless' {
  interface SettingsFeatureRegistry {
    decisionModel: true;
  }
}

interface DecisionModelStatusValue {
  status: DecisionModelMe | null;
  refresh: () => Promise<void>;
}

const Ctx = createContext<DecisionModelStatusValue>({ status: null, refresh: async () => undefined });

/** One `GET /api/me/decision-model` per signed-in viewer who may read their settings. A failure reads as off (fail closed). */
export function DecisionModelStatusProvider({ children }: { children: ReactNode }) {
  const { api, viewer } = usePlatformHost();
  const canRead = viewer.hasPermission('user_settings:read');
  const [status, setStatus] = useState<DecisionModelMe | null>(null);
  const refresh = useCallback(async () => {
    if (!canRead) return setStatus(null);
    try {
      setStatus(await getDecisionModelMe(api));
    } catch {
      setStatus(null);
    }
  }, [api, canRead]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const value = useMemo(() => ({ status, refresh }), [status, refresh]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useDecisionModelStatus(): DecisionModelStatusValue {
  return useContext(Ctx);
}

/** The `decisionModel` settings feature: on only while the administrator's switch is on. */
export function useDecisionModelFeature(): boolean {
  return useContext(Ctx).status?.adminEnabled === true;
}
