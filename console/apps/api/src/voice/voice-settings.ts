// What a voice provider reads of its own settings (E64.7, #1510; epic E64 #1503): one value by its dotted key, such as
// `voice.telephony.telnyx.callerNumber`. A provider declares its keys as constants in its own file header; E64.15 (#1518) adds the
// store, the validation and the page, and keeps these keys.
//
// Until E64.15 registers the `voice` system settings namespace, `SystemVoiceSettingsReader` reads the stored namespace the way web
// search reads `webSearch` (`SystemSettingsService.getNamespace`): an unregistered namespace reads as nothing, so every key is null and
// a provider answers `NOT_CONFIGURED`. A failed read is null too: never an exception, never a guess.
//
// A value here is configuration, never Secret Material: a key is never kept in settings (it is a service credential, `voice.auth.ts`).
import { Injectable, Optional } from '@nestjs/common';
import { SystemSettingsService } from '@marinoscar/platform-api/settings';

/** The namespace every voice setting lives under: a key is `voice.<path>`. */
export const VOICE_SETTINGS_NAMESPACE = 'voice';

/** The port. An abstract class so Nest can inject it; a test passes `StaticVoiceSettings`. */
export abstract class VoiceSettingsReader {
  /** The trimmed string value of `key` (`voice.<kind>.<id>.<name>`), or null when it is not set or not a string. */
  abstract get(key: string): Promise<string | null>;
}

/** The value of `voice.<path>` in the `voice` namespace object `ns`, as a trimmed non-empty string, or null. */
export function settingAt(ns: unknown, key: string): string | null {
  const parts = key.split('.');
  if (parts[0] !== VOICE_SETTINGS_NAMESPACE || parts.length < 2) return null;
  let node: unknown = ns;
  for (const part of parts.slice(1)) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    node = (node as Record<string, unknown>)[part];
  }
  if (typeof node !== 'string') return null;
  const v = node.trim();
  return v ? v : null;
}

/** The deployment's stored settings (`voice` namespace of the system settings). */
@Injectable()
export class SystemVoiceSettingsReader extends VoiceSettingsReader {
  constructor(@Optional() private readonly settings?: SystemSettingsService) {
    super();
  }

  async get(key: string): Promise<string | null> {
    if (!this.settings) return null;
    try {
      // Not a registered namespace until E64.15: the untyped read answers undefined for it.
      const ns = await this.settings.getNamespace(VOICE_SETTINGS_NAMESPACE as never);
      return settingAt(ns as unknown, key);
    } catch {
      return null;
    }
  }
}

/** Fixed values by key (tests, and a caller that already holds the settings). */
export class StaticVoiceSettings extends VoiceSettingsReader {
  constructor(private readonly values: Readonly<Record<string, string | null | undefined>> = {}) {
    super();
  }

  async get(key: string): Promise<string | null> {
    const v = this.values[key];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  }
}
