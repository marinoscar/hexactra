// What a voice provider reads of its own settings (E64.7, #1510; epic E64 #1503): one value by its dotted key, such as
// `voice.telephony.telnyx.callerNumber`. A provider declares its keys as constants in its own file header; E64.15 (#1518) adds the
// store, the validation and the page, and keeps these keys.
//
// `SystemVoiceSettingsReader` reads the `voice` system settings namespace (registered by E64.15 in `voice.settings.ts`, where the
// administrator's Voice page writes a provider's declared fields at `voice.<kind>.<id>.<name>`) the way web search reads `webSearch`
// (`SystemSettingsService.getNamespace`). A key never saved is null and a provider answers `NOT_CONFIGURED`. A failed read is null too:
// never an exception, never a guess.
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

/** The value of `voice.<path>` in the `voice` namespace object `ns`, as a trimmed non-empty string (the cost price, a number, as its decimal text), or null. */
export function settingAt(ns: unknown, key: string): string | null {
  const parts = key.split('.');
  if (parts[0] !== VOICE_SETTINGS_NAMESPACE || parts.length < 2) return null;
  let node: unknown = ns;
  for (const part of parts.slice(1)) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    node = (node as Record<string, unknown>)[part];
  }
  // The price the administrator's page stores as a number (`<kind>.<id>.costPerMinuteUsd`) reads as its decimal text; no other number.
  if (typeof node === 'number') return parts[parts.length - 1] === 'costPerMinuteUsd' && Number.isFinite(node) && node >= 0 ? String(node) : null;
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
      const ns = await this.settings.getNamespace('voice');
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
