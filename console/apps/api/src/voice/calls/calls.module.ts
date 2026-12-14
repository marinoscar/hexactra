import { Module } from '@nestjs/common';

import { RunCallsController } from './calls.controller';
import { CallsService } from './calls.service';

/** A run's phone calls (E64.6, #1509): the writer of `run_calls` and `run_call_turns`, and the owner's read routes. */
@Module({
  controllers: [RunCallsController],
  providers: [CallsService],
  exports: [CallsService],
})
export class CallsModule {}
