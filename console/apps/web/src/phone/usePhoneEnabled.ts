// Whether the owner's phone is switched on (epic E64, #1503): the one place the console asks it. The task form shows its Phone calls section,
// and offers the "Number to call" parameter type, only while it is (E64.16, #1519).
//
// True only when the administrator set voice up AND the owner's Phone switch is on (`phoneOn` of `GET /api/voice/settings`, E64.15,
// #1518). False while loading, on an error, or without `connections:read`: phone fields are never offered on a guess; the API still
// accepts and stores a task's phone fields, and an edit in the form keeps them unchanged.
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useEffect, useState } from 'react';

import { getVoiceSettings } from '../voice/api';

export function usePhoneEnabled(): boolean {
  const { api, viewer } = usePlatformHost();
  const canRead = viewer.hasPermission('connections:read');
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!canRead) return;
    let live = true;
    getVoiceSettings(api)
      .then((v) => live && setOn(v.phoneOn))
      .catch(() => live && setOn(false));
    return () => {
      live = false;
    };
  }, [api, canRead]);
  return canRead && on;
}
