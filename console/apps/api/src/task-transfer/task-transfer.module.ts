import { type DynamicModule, Module } from '@nestjs/common';

import { DeliveriesModule } from '../deliveries/deliveries.module';
import { isSliceEnabled } from '../platform/slices/manifest';
import { TasksModule } from '../tasks/tasks.module';
import { TaskTransferController } from './task-transfer.controller';
import { TaskTransferService } from './task-transfer.service';

/** Deliveries come with the credentials and notifications slices (app.module.ts); without them a file's deliveries are left out. */
function deliveries(): NonNullable<DynamicModule['imports']> {
  return isSliceEnabled('credentials') && isSliceEnabled('notifications') ? [DeliveriesModule] : [];
}

/** A task as a JSON file and back (#1257). Its own module: it needs the tasks and the deliveries modules, and deliveries already import tasks. */
@Module({
  imports: [TasksModule, ...deliveries()],
  controllers: [TaskTransferController],
  providers: [TaskTransferService],
})
export class TaskTransferModule {}
