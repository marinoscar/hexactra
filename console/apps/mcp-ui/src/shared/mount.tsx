// The entry of every widget (the run, question and tasks cards): the small
// bridge (src/shared/lite-host.ts), with ChatGPT's window.openai as the
// fallback (#1543); connect, apply the host's theme, render.
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

import type { HostBridge } from './bridge';
import { LiteHost, openAiGlobals, windowPort } from './lite-host';
import { applyHostContext } from './theme';

/** How long the MCP Apps handshake may stay silent inside ChatGPT before the widget also listens to `window.openai` (#1543). */
export const OPENAI_FALLBACK_MS = 1500;

export function mountWidget<T extends string>(info: { name: string; version: string }, allowed: readonly T[], render: (host: HostBridge<T>) => ReactNode): void {
  const port = windowPort() ?? { post: () => undefined, listen: () => () => undefined };
  const host = new LiteHost<T>(info, port, { allowed });
  host.onHostContextChanged(applyHostContext);
  const root = createRoot(document.getElementById('root')!);
  // Handlers are registered by the widget on its first render, before the handshake ends: no result is missed (the bridge also keeps early ones).
  root.render(render(host));
  // Inside ChatGPT, if the MCP Apps handshake stays silent (or fails), the
  // widget reads its data and calls tools through window.openai instead.
  const oa = openAiGlobals();
  const fallBack = () => {
    if (oa && !host.isConnected()) {
      host.useOpenAi(oa);
      applyHostContext(host.hostContext());
    }
  };
  const timer = oa ? setTimeout(fallBack, OPENAI_FALLBACK_MS) : null;
  host
    .connect()
    .then(() => {
      if (timer) clearTimeout(timer);
      applyHostContext(host.hostContext());
    })
    .catch(() => {
      // Not inside an MCP Apps host: ChatGPT's window.openai if there is one, else the loading state.
      if (timer) clearTimeout(timer);
      fallBack();
    });
}
