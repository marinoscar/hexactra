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
  return usePhoneSettings().on;
}

/** The owner's phone: switched on, and their Record call audio default (#1599). Both false until read, or when they cannot be read. */
export function usePhoneSettings(): { on: boolean; recordCalls: boolean } {
  const { api, viewer } = usePlatformHost();
  const canRead = viewer.hasPermission('connections:read');
  const [state, setState] = useState({ on: false, recordCalls: false });
  useEffect(() => {
    if (!canRead) return;
    let live = true;
    getVoiceSettings(api)
      .then((v) => live && setState({ on: v.phoneOn, recordCalls: v.phoneOn && v.settings.recordCalls === true }))
      .catch(() => live && setState({ on: false, recordCalls: false }));
    return () => {
      live = false;
    };
  }, [api, canRead]);
  return canRead ? state : { on: false, recordCalls: false };
}
