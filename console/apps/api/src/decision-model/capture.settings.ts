// E62.3 (#1398): the owner's "Help improve the agent: keep a masked record of what the agent saw" switch, `captureRounds` in the
// `decisionModel` namespace of their user settings (`user_settings.value.decisionModel`). Off by default. Shown on Settings → Browser
// agent → Run history (the web's `CaptureRoundsSwitch`), written there with `PATCH /api/user-settings { decisionModel: { captureRounds } }`:
// the namespace's merge keeps every sibling key (`enabled`, `defaultMode`, E62.15) and changes only the keys the patch names.
//
// The namespace itself belongs to E62.15 (`decision-model.settings.ts`, which already lists `captureRounds`). Until that file is on the
// branch, this one registers a stand-in with the same rules (the known keys checked, any other key kept), and only when no `decisionModel`
// namespace is registered yet: so whichever build lands, the namespace is registered once and a write never drops a sibling.
// E62.15's file is on the branch now and is imported first, so its namespace is always the one registered, whichever module loads first.
import './decision-model.settings';
import { registerUserSettingsNamespaces, userSettingsNamespaceRegistry, type UserSettingsNamespace } from '@marinoscar/platform-api/settings';
import { z } from 'zod';

/** The field this issue owns in the `decisionModel` user namespace. */
export const captureRoundsField = z.boolean().optional().describe('Help improve the agent: keep a masked record of what the agent saw (E62.3). Off by default.');

const standInFields = { captureRounds: captureRoundsField };
const standInSchema = z.object(standInFields).passthrough();
const standInPatchSchema = z.object(standInFields);
type StandIn = z.infer<typeof standInSchema>;
type StandInPatch = z.infer<typeof standInPatchSchema>;

/** The stand-in `decisionModel` user namespace (see the header): registered only when E62.15's is not. */
export const DECISION_MODEL_CAPTURE_STAND_IN = {
  key: 'decisionModel',
  description: 'Decision model: whether your runs keep a masked record of what the agent saw, to help improve it.',
  schema: standInSchema,
  patchSchema: standInPatchSchema,
  merge: (current: StandIn | undefined, patch: StandInPatch | null | undefined): StandIn | undefined => {
    if (patch === null) return undefined;
    if (patch === undefined) return current;
    const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    return { ...current, ...defined };
  },
} satisfies UserSettingsNamespace<'decisionModel', StandIn, StandInPatch>;

if (!userSettingsNamespaceRegistry.has('decisionModel')) registerUserSettingsNamespaces([DECISION_MODEL_CAPTURE_STAND_IN as unknown as UserSettingsNamespace]);

/** Whether the owner's settings document has the capture switched on. Anything but a stored `true` is off. */
export function readCaptureRounds(doc: unknown): boolean {
  const raw = (doc as { decisionModel?: unknown } | null | undefined)?.decisionModel;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const parsed = captureRoundsField.safeParse((raw as Record<string, unknown>).captureRounds);
  return parsed.success && parsed.data === true;
}

/** The owner's switch, read from their settings row. A read that fails is off. */
export async function captureRoundsFor(prisma: { userSettings: { findUnique(args: { where: { userId: string }; select: { value: true } }): Promise<{ value: unknown } | null> } }, userId: string): Promise<boolean> {
  try {
    const row = await prisma.userSettings.findUnique({ where: { userId }, select: { value: true } });
    return readCaptureRounds(row?.value);
  } catch {
    return false;
  }
}
