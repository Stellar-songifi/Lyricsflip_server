import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { getRepositoryToken } from '@nestjs/typeorm';
import { NotificationsService } from './notifications.service';
import { Notification } from './entities/notification.entity';
import { RealtimeRoomsService } from '../realtime/realtime-rooms.service';
import { RealtimePublisher } from '../realtime/realtime.publisher';
import { PushService } from '../push/push.service';
import { 
  CreateLevelUpNotificationDto, 
  CreateChallengeNotificationDto, 
  CreateAchievementNotificationDto 
} from './dto/create-notification.dto';

describe('NotificationsService', () => {
  let service: NotificationsService;
  let eventEmitter: EventEmitter2;
  let notificationRepository: {
    save: jest.Mock;
    find: jest.Mock;
    delete: jest.Mock;
  };
  let realtimeRoomsService: { emitToUser: jest.Mock };
  let realtimePublisher: { publish: jest.Mock };
  let pushService: { send: jest.Mock };

  beforeEach(async () => {
    notificationRepository = {
      save: jest.fn(async (entity) => entity),
      find: jest.fn(async () => []),
      delete: jest.fn(async () => ({ affected: 0 })),
    };
    realtimeRoomsService = { emitToUser: jest.fn() };
    realtimePublisher = { publish: jest.fn() };
    pushService = { send: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationsService,
        {
          provide: EventEmitter2,
          useValue: {
            emit: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(Notification),
          useValue: notificationRepository,
        },
        {
          provide: RealtimeRoomsService,
          useValue: realtimeRoomsService,
        },
        {
          provide: RealtimePublisher,
          useValue: realtimePublisher,
        },
        {
          provide: PushService,
          useValue: pushService,
        },
      ],
    }).compile();

    service = module.get<NotificationsService>(NotificationsService);
    eventEmitter = module.get<EventEmitter2>(EventEmitter2);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should resolve a single NotificationsService instance', () => {
    const resolved = module.get<NotificationsService>(NotificationsService);
    expect(resolved).toBe(service);
  });

  describe('emitLevelUpEvent', () => {
    it('should emit level up event with correct payload', () => {
      const dto: CreateLevelUpNotificationDto = {
        userId: 'test-user',
        newLevel: 5,
        newTitle: 'Gossip Queen',
        xpGained: 100,
      };

      service.emitLevelUpEvent(dto);

      expect(eventEmitter.emit).toHaveBeenCalledWith('user.leveled_up', {
        userId: 'test-user',
        timestamp: expect.any(Date),
        message: '🎉 You leveled up to Gossip Queen!',
        newLevel: 5,
        newTitle: 'Gossip Queen',
        xpGained: 100,
      });
    });
  });

  describe('emitChallengeCompletedEvent', () => {
    it('should emit challenge completed event with correct payload', () => {
      const dto: CreateChallengeNotificationDto = {
        userId: 'test-user',
        challengeName: 'Perfect Streak',
        streakCount: 5,
        reward: '50 tokens',
      };

      service.emitChallengeCompletedEvent(dto);

      expect(eventEmitter.emit).toHaveBeenCalledWith('user.completed_challenge', {
        userId: 'test-user',
        timestamp: expect.any(Date),
        message: '🔥 You completed Perfect Streak with 5 correct guesses in a row!',
        challengeName: 'Perfect Streak',
        streakCount: 5,
        reward: '50 tokens',
      });
    });
  });

  describe('emitAchievementEvent', () => {
    it('should emit achievement event with correct payload for perfect_guess', () => {
      const dto: CreateAchievementNotificationDto = {
        userId: 'test-user',
        achievementType: 'perfect_guess',
        achievementValue: 10,
        reward: 'Speed boost',
      };

      service.emitAchievementEvent(dto);

      expect(eventEmitter.emit).toHaveBeenCalledWith('user.achievement_unlocked', {
        userId: 'test-user',
        timestamp: expect.any(Date),
        message: '🎯 Perfect guess! (10)',
        achievementType: 'perfect_guess',
        achievementValue: 10,
        reward: 'Speed boost',
      });
    });

    it('should emit achievement event with correct payload for speed_demon', () => {
      const dto: CreateAchievementNotificationDto = {
        userId: 'test-user',
        achievementType: 'speed_demon',
        reward: 'Permanent boost',
      };

      service.emitAchievementEvent(dto);

      expect(eventEmitter.emit).toHaveBeenCalledWith('user.achievement_unlocked', {
        userId: 'test-user',
        timestamp: expect.any(Date),
        message: '⚡ Speed demon! ',
        achievementType: 'speed_demon',
        achievementValue: undefined,
        reward: 'Permanent boost',
      });
    });
  });

  describe('event handlers', () => {
    it('should handle level up event and store notification', () => {
      const payload = {
        userId: 'test-user',
        timestamp: new Date(),
        message: '🎉 You leveled up to Gossip Queen!',
        newLevel: 5,
        newTitle: 'Gossip Queen',
        xpGained: 100,
      };

      service['handleLevelUpEvent'](payload);

      const notifications = service.getAllNotifications();
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toEqual(payload);
    });

    it('should handle challenge completed event and store notification', () => {
      const payload = {
        userId: 'test-user',
        timestamp: new Date(),
        message: '🔥 You completed Perfect Streak with 5 correct guesses in a row!',
        challengeName: 'Perfect Streak',
        streakCount: 5,
        reward: '50 tokens',
      };

      service['handleChallengeCompletedEvent'](payload);

      const notifications = service.getAllNotifications();
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toEqual(payload);
    });

    it('should handle achievement event and store notification', () => {
      const payload = {
        userId: 'test-user',
        timestamp: new Date(),
        message: '🎯 Perfect guess! (10)',
        achievementType: 'perfect_guess' as const,
        achievementValue: 10,
        reward: 'Speed boost',
      };

      service['handleAchievementEvent'](payload);

      const notifications = service.getAllNotifications();
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toEqual(payload);
    });
  });

  describe('retrieval methods', () => {
    beforeEach(() => {
      // Add some test notifications
      service['notifications'] = [
        {
          userId: 'user1',
          timestamp: new Date(),
          message: 'Test notification 1',
          type: 'generic',
        },
        {
          userId: 'user2',
          timestamp: new Date(),
          message: 'Test notification 2',
          type: 'generic',
        },
        {
          userId: 'user1',
          timestamp: new Date(),
          message: 'Test notification 3',
          type: 'generic',
        },
      ];
    });

    it('should get all notifications', () => {
      const notifications = service.getAllNotifications();
      expect(notifications).toHaveLength(3);
    });

    it('should get notifications for specific user', () => {
      const notifications = service.getNotificationsForUser('user1');
      expect(notifications).toHaveLength(2);
      expect(notifications.every(n => n.userId === 'user1')).toBe(true);
    });

    it('should return empty array for non-existent user', () => {
      const notifications = service.getNotificationsForUser('non-existent');
      expect(notifications).toHaveLength(0);
    });
  });

  describe('clearNotifications', () => {
    it('should clear all notifications', () => {
      // Add a test notification first
      service['notifications'] = [
        {
          userId: 'test-user',
          timestamp: new Date(),
          message: 'Test notification',
          type: 'generic',
        },
      ];

      expect(service.getAllNotifications()).toHaveLength(1);

      service.clearNotifications();

      expect(service.getAllNotifications()).toHaveLength(0);
    });
  });

  describe('generateMockNotifications', () => {
    it('should generate mock notifications', () => {
      service.generateMockNotifications();

      // Verify that the event emission methods were called
      expect(eventEmitter.emit).toHaveBeenCalledTimes(3);
      
      // Check that the correct events were emitted
      expect(eventEmitter.emit).toHaveBeenCalledWith('user.leveled_up', expect.any(Object));
      expect(eventEmitter.emit).toHaveBeenCalledWith('user.completed_challenge', expect.any(Object));
      expect(eventEmitter.emit).toHaveBeenCalledWith('user.achievement_unlocked', expect.any(Object));
    });
  });

  describe('push dispatch', () => {
    it('should invoke the push sender once with the saved notification ID for a level-up fixture', async () => {
      const savedNotification = {
        id: 'notification-123',
        userId: 'test-user',
        type: 'level_up',
        title: 'Level Up',
        message: '🎉 You leveled up to Gossip Queen!',
        data: { newLevel: 5, newTitle: 'Gossip Queen', xpGained: 100 },
      };
      notificationRepository.save.mockResolvedValueOnce(savedNotification);

      await service['storeNotification']({
        userId: 'test-user',
        type: 'level_up',
        title: 'Level Up',
        message: '🎉 You leveled up to Gossip Queen!',
        data: { newLevel: 5, newTitle: 'Gossip Queen', xpGained: 100 },
      });

      expect(notificationRepository.save).toHaveBeenCalledTimes(1);
      expect(pushService.send).toHaveBeenCalledTimes(1);
      expect(pushService.send).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'test-user',
          notificationId: 'notification-123',
        }),
      );
    });

    it('should persist an inbox-only event without a missing-method error', async () => {
      const savedNotification = {
        id: 'notification-456',
        userId: 'test-user',
        type: 'inbox_only',
        title: 'Inbox',
        message: 'Stored only in inbox',
        data: {},
      };
      notificationRepository.save.mockResolvedValueOnce(savedNotification);

      await expect(
        service['storeNotification']({
          userId: 'test-user',
          type: 'inbox_only',
          title: 'Inbox',
          message: 'Stored only in inbox',
          data: {},
        }),
      ).resolves.toBeDefined();

      expect(notificationRepository.save).toHaveBeenCalledTimes(1);
      expect(pushService.send).not.toHaveBeenCalled();
    });
  });
  describe('read-state synchronization', () => {
    const makeNotification = (id: string, userId: string, isRead = false) => ({
      id,
      userId,
      message: `Notification ${id}`,
      type: 'generic',
      isRead,
      createdAt: new Date(),
    });

    beforeEach(() => {
      notificationRepository.find.mockResolvedValue([
        makeNotification('n1', 'user1', false),
        makeNotification('n2', 'user1', false),
        makeNotification('n3', 'user1', true),
      ]);
    });

    it('should publish read-state change with unread count after markAsRead succeeds', async () => {
      await service.markAsRead('n1', 'user1');

      expect(notificationRepository.save).toHaveBeenCalled();
      expect(realtimePublisher.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user1',
          unreadCount: expect.any(Number),
        }),
      );
      const published = realtimePublisher.publish.mock.calls[0][0];
      expect(published.unreadCount).toBeGreaterThanOrEqual(0);
    });

    it('should publish read-state change with unread count after markAllAsRead succeeds', async () => {
      await service.markAllAsRead('user1');

      expect(notificationRepository.save).toHaveBeenCalled();
      expect(realtimePublisher.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user1',
          unreadCount: 0,
        }),
      );
    });

    it('should not publish read-state change when the write fails', async () => {
      notificationRepository.save.mockRejectedValueOnce(new Error('db failure'));

      await expect(service.markAsRead('n1', 'user1')).rejects.toThrow('db failure');
      expect(realtimePublisher.publish).not.toHaveBeenCalled();
    });

    it('should include unread count in reconnect synchronization', async () => {
      const sync = await service.getReconnectSyncState('user1');

      expect(sync).toEqual(
        expect.objectContaining({
          unreadCount: expect.any(Number),
        }),
      );
      expect(sync.unreadCount).toBeGreaterThanOrEqual(0);
    });

    it('should never produce a negative unread count when marking repeatedly', async () => {
      await service.markAsRead('n1', 'user1');
      await service.markAsRead('n1', 'user1');
      await service.markAsRead('n1', 'user1');

      const calls = realtimePublisher.publish.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      for (const [payload] of calls) {
        expect(payload.unreadCount).toBeGreaterThanOrEqual(0);
      }

      await service.markAllAsRead('user1');
      await service.markAllAsRead('user1');

      for (const [payload] of realtimePublisher.publish.mock.calls) {
        expect(payload.unreadCount).toBeGreaterThanOrEqual(0);
      }
    });
  });
}); 