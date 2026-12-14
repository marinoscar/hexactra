import { Module } from '@nestjs/common';

import { RunCallsController } from './calls.controller';
import { CallsService } from './calls.service';
import { LiveCalls } from './live-calls';

/** A run's phone calls (E64.6, #1509): the writer of `run_calls` and `run_call_turns`, the owner's routes, and the calls under way (E64.12). */
@Module({
  controllers: [RunCallsController],
  providers: [CallsService, LiveCalls],
  exports: [CallsService, LiveCalls],
})
export class CallsModule {}
