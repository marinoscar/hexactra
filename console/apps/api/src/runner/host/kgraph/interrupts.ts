// Interrupt handlers (E46.15): rung 2 of the recovery ladder. On a failed precondition or check, the page is read (in memory only) and:
//   consent    → repeat the choice the owner's own run made on that site (kept on the site); none recorded → hand over.
//   overlay    → click its one close control.
//   signed_out → sign in again with the saved-login tool and the reference the owner's run used (the fabric types the password; the
//                origin is read from the browser at the moment of typing, as today); none recorded → hand over.
//   blocked    → never automated: hand over (the agent asks the owner).
// Every action is a tool call through `executeTool` (the site and risk gates apply) and an ordinary step. At most 2 per step, 5 per run.
// E62.10: when the decision model classified the mismatch as an interrupt (only in a `decision_model` run) and no detector named one, the
// page's one control whose whole label is a close word is clicked (the overlay handler's list); none, or several: hand over.
import type { BrowserPort } from '@marinoscar/hexactra-browser-agent/browser-port';
import { detectInterrupt, OVERLAY_CLOSE_LABEL, pageSnapshot, resolveFingerprint, type ElementFingerprint } from '@marinoscar/hexactra-browser-agent/surface';
import type { RecoveryStrategy, ToolInvokerPort } from '@marinoscar/hexactra-kgraph';

/** What the owner's own runs taught about a site: their consent choice and how they signed in (references only, never a secret). */
export interface SiteMemory {
  consent?: Omit<ElementFingerprint, 'frame'>;
  signIn?: { ref: string; username_selector: string; password_selector: string; submit: boolean };
}

export const INTERRUPT_LIMITS = Object.freeze({ perStep: 2, perRun: 5 });

/** An interrupt the page showed (E46.31): its kind and the page's URL, as the browser reported it. Never page text. */
export interface InterruptSeen {
  kind: 'consent' | 'overlay' | 'signed_out' | 'blocked';
  url: string | null;
}

export function interruptStrategy(o: { browser: BrowserPort; invoke: ToolInvokerPort; site(url: string | null): Promise<SiteMemory | null>; seen?(i: InterruptSeen): Promise<void> }): RecoveryStrategy {
  const perStep = new Map<string, number>();
  let perRun = 0;
  const act = async (stepId: string, tool: string, args: Record<string, unknown>) => {
    const r = await o.invoke.invoke({ tool, args, step: `${stepId}:interrupt`, commitClass: false });
    return r.ok && !r.refused && !r.stopped && !r.paused;
  };
  return {
    rung: 'interrupts',
    attempt: async (f) => {
      const n = perStep.get(f.step.id) ?? 0;
      if (n >= INTERRUPT_LIMITS.perStep || perRun >= INTERRUPT_LIMITS.perRun) return 'no';
      const snap = await pageSnapshot(o.browser);
      const found = snap ? detectInterrupt(snap) : null;
      // Kept for the site fact proposals of the run (best effort: never changes the recovery).
      if (found && o.seen) await o.seen({ kind: found.kind, url: snap?.url ?? null }).catch(() => undefined);
      if (!found && f.classified === 'interrupt' && snap) {
        const closes = snap.elements.filter((e) => e.visible !== false && e.enabled !== false && e.name !== null && OVERLAY_CLOSE_LABEL.test(e.name.trim()));
        if (closes.length !== 1) return 'no';
        perStep.set(f.step.id, n + 1);
        perRun++;
        if (o.seen) await o.seen({ kind: 'overlay', url: snap.url ?? null }).catch(() => undefined);
        return (await act(f.step.id, 'click', { selector: closes[0]!.selector, reason: 'close a pop-up over the page' })) ? 'recovered' : 'no';
      }
      if (!found || found.kind === 'blocked') return 'no';
      perStep.set(f.step.id, n + 1);
      perRun++;
      if (found.kind === 'overlay') return (await act(f.step.id, 'click', { selector: found.close, reason: 'close a pop-up over the page' })) ? 'recovered' : 'no';
      const site = await o.site(snap?.url ?? null).catch(() => null);
      if (found.kind === 'consent') {
        if (!site?.consent) return 'no';
        const choice = await resolveFingerprint(o.browser, { ...site.consent, frame: 'top' });
        if (choice.kind !== 'found') return 'no';
        return (await act(f.step.id, 'click', { selector: choice.selector, reason: "repeat the owner's earlier cookie choice" })) ? 'recovered' : 'no';
      }
      // signed_out
      if (!site?.signIn) return 'no';
      return (await act(f.step.id, 'sign_in_with_saved_login', { ...site.signIn })) ? 'recovered' : 'no';
    },
  };
}

/** The sign-in recipe of an owner's run, when its arguments are only a reference and selectors (never a secret). */
export function signInRecipe(args: unknown): SiteMemory['signIn'] | null {
  const a = (args ?? {}) as Record<string, unknown>;
  if (typeof a.ref !== 'string' || typeof a.username_selector !== 'string' || typeof a.password_selector !== 'string') return null;
  return { ref: a.ref.slice(0, 200), username_selector: a.username_selector.slice(0, 500), password_selector: a.password_selector.slice(0, 500), submit: a.submit === true };
}
