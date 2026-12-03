import { Module } from '@nestjs/common';

import { QuestionsModule } from '../questions/questions.module';
import { PoliciesModule } from '../policies/policies.module';
import { TasksModule } from '../tasks/tasks.module';
import { SchedulesController } from './schedules.controller';
import { SchedulesTickHandler, SchedulesTickTask } from './schedules.jobs';
import { SchedulesPreflightHandler, SchedulesPreflightTask } from './preflight.jobs';
import { PreflightService } from './preflight.service';
import { SchedulesService } from './schedules.service';

/** Task schedules: a per-minute tick starts due runs of the goal runner. */
@Module({
  imports: [TasksModule, PoliciesModule, QuestionsModule],
  controllers: [SchedulesController],
  providers: [SchedulesService, SchedulesTickHandler, SchedulesTickTask, PreflightService, SchedulesPreflightHandler, SchedulesPreflightTask],
  exports: [SchedulesService, PreflightService],
})
export class SchedulesModule {}
