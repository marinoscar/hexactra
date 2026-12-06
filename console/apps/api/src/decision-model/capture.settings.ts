// E62.3 (#1398): the owner's "Help improve the agent: keep a masked record of what the agent saw" switch, `captureRounds` in the
// `decisionModel` namespace of their user settings (`user_settings.value.decisionModel`). Off by default (absent is off). Shown on
// Settings → Browser agent → Run history (the web's `CaptureRoundsSwitch`), written there with
// `PATCH /api/user-settings { decisionModel: { captureRounds } }`: the namespace's merge (E62.15, `decision-model.settings.ts`, which
// registers it and declares the field) changes only the keys a patch names, so `enabled` and `defaultMode` are kept.
import { decisionModelUserSettingsPatchSchema } from './decision-model.settings';

/** The field this issue owns in the `decisionModel` user namespace (declared by E62.15's schema). */
export const captureRoundsField = decisionModelUserSettingsPatchSchema.shape.captureRounds;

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
