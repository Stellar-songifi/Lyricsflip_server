import { Global, Module } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Achievement } from './achievement.entity';
import { UserAchievement } from './user-achievement.entity';
import {
  AchievementsService,
  TypeOrmAchievementsRepository,
} from './achievements.service';

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([Achievement, UserAchievement])],
  providers: [
    TypeOrmAchievementsRepository,
    {
      provide: AchievementsService,
      inject: [TypeOrmAchievementsRepository, EventEmitter2, DataSource],
      useFactory: (
        repository: TypeOrmAchievementsRepository,
        events: EventEmitter2,
        dataSource: DataSource,
      ) => new AchievementsService(repository, events, dataSource),
    },
  ],
  exports: [AchievementsService],
})
export class AchievementsModule {}