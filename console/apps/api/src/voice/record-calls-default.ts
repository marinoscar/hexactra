// The owner's Record call audio default (#1599): the one voice setting a chat and a run start read. A narrow reader so that the chat
// and the run-start controller never import the voice settings, where the owner's phone instructions live
// (`test/architecture/voice-instructions.spec.ts`). It answers a boolean and nothing else.
import { Injectable, Optional } from '@nestjs/common';

import { VoiceSettingsService } from './voice-settings.service';

@Injectable()
export class RecordCallsDefault {
  constructor(@Optional() private readonly settings?: VoiceSettingsService) {}

  /** Whether a new chat, a new task or a run started without a value records its calls. False when voice is not set up. Never throws. */
  async of(userId: string): Promise<boolean> {
    return (await this.settings?.recordCallsDefault(userId)) ?? false;
  }
}
