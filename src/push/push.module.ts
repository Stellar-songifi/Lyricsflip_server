import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PushService } from './push.service';
import { PushSubscription } from './entities/push-subscription.entity';
@Module({
  imports: [TypeOrmModule.forFeature([PushSubscription])],
  providers: [PushService],
  exports: [PushService],
})
export class PushModule {}
