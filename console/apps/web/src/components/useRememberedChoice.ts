import { useEffect, useState } from 'react';
import { usePlatformHost } from '@marinoscar/platform-web/core';

import { DEFAULT_CHOICE, type ChatRunChoice } from './ChatOptions';

type Doc = { chat?: { remembered?: Partial<ChatRunChoice> } | null };

/**
 * The policy and the machine a new chat starts with (#1626): what the owner last chose (`chat.remembered` of the user settings), else
 * the defaults. The server applies them to a chat created without a value; this is only what the composer shows. Read again each time
 * a new chat is opened (`active`).
 */
export function useRememberedChoice(active: boolean): ChatRunChoice {
  const { api } = usePlatformHost();
  const [choice, setChoice] = useState<ChatRunChoice>(DEFAULT_CHOICE);
  useEffect(() => {
    if (!active) return;
    let live = true;
    api
      .get<Doc>('/user-settings')
      .then((doc) => {
        const r = doc.chat?.remembered ?? {};
        if (live) setChoice({ policyId: r.policyId ?? null, hostId: r.hostId ?? null, hostFallback: r.hostFallback ?? true });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [api, active]);
  return choice;
}
