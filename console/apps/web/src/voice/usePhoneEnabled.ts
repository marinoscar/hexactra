// "Phone switch on" for the web app (E64.15, #1518): true only when the administrator set voice up AND the owner's Phone switch is on
// (`phoneOn` of `GET /api/voice/settings`). The task form's phone section (E64.16, #1519) is shown only while it is true. False while
// loading, on an error, or without `connections:read`: phone fields are never offered on a guess.
import { usePlatformHost } from '@marinoscar/platform-web/core';
import { useEffect, useState } from 'react';

import { getVoiceSettings } from './api';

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
