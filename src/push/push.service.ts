import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreatePushSubscriptionDto } from './dto/create-push-subscription.dto';
import { PushSubscription } from './entities/push-subscription.entity';

export type PushNotificationType =
  | 'invitation'
  | 'match_found'
  | 'your_turn'
  | 'wager_settled'
  | 'wager_refunded'
  | 'level_up';

export interface PushSubscriptionRecord {
  id: string;
  userId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  platform: 'web' | 'android' | 'ios';
  fcmToken?: string;
  apnsToken?: string;
  createdAt: Date;
}

export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

/**
 * Provider receipt for a single push delivery attempt.
 *
 * - `accepted`: the provider accepted the message for delivery.
 * - `gone`: the subscription is permanently invalid (404/410) and must be pruned.
 * - `temporary_failure`: a transient error; the subscription must be kept for retry.
 * - `disabled`: no transport is configured, so nothing was delivered.
 */
export type PushDeliveryOutcome =
  | 'accepted'
  | 'gone'
  | 'temporary_failure'
  | 'disabled';

export interface PushDeliveryReceipt {
  outcome: PushDeliveryOutcome;
  statusCode?: number;
  providerMessageId?: string;
  error?: string;
}

/**
 * Injectable transport abstraction for push providers (Web Push / FCM / APNs).
 * Implementations must return a receipt describing the provider response.
 */
export interface PushTransport {
  readonly enabled: boolean;
  send(
    subscription: PushSubscriptionRecord,
    payload: PushPayload,
  ): Promise<PushDeliveryReceipt>;
}

export const PUSH_TRANSPORT = Symbol('PUSH_TRANSPORT');

/**
 * Push notification service (issue #539).
 *
 * Stores Web Push (VAPID) subscriptions and optional FCM/APNs tokens, and
 * delivers push notifications for invitations, match found, your turn, wager
 * settled/refunded and level-up. Delivery respects per-type user preferences
 * and quiet hours, and prunes subscriptions that respond with 404/410.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);

  constructor(
    @Optional()
    @InjectRepository(PushSubscription)
    private readonly subscriptionRepository?: Repository<PushSubscription>,
    @Optional()
    private readonly transport?: PushTransport,
  ) {}

  async registerSubscription(
    userId: string,
    dto: CreatePushSubscriptionDto,
  ): Promise<PushSubscriptionRecord> {
    const endpoint = dto.webPush?.endpoint ?? dto.fcmToken ?? dto.apnsToken;
    if (!endpoint) {
      throw new Error('A webPush subscription or FCM/APNs token is required');
    }

    const keys = dto.webPush?.keys
      ? { p256dh: dto.webPush.keys.p256dh, auth: dto.webPush.keys.auth }
      : { p256dh: '', auth: '' };

    const id = `${userId}:${endpoint}`;
    const record: PushSubscriptionRecord = {
      id,
      userId,
      endpoint,
      keys,
      platform: dto.platform ?? 'web',
      fcmToken: dto.fcmToken,
      apnsToken: dto.apnsToken,
      createdAt: new Date(),
    };

    if (!this.subscriptionRepository) {
      throw new Error('PushSubscription repository is not configured');
    }

    // Upsert on the unique device identity so repeated registration (including
    // from other instances or after a restart) preserves a single record.
    await this.subscriptionRepository.upsert(
      {
        id,
        userId,
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        platform: record.platform,
        fcmToken: dto.fcmToken ?? null,
        apnsToken: dto.apnsToken ?? null,
      },
      ['id'],
    );

    return record;
  }

  async removeSubscription(id: string): Promise<void> {
    if (!this.subscriptionRepository) return;
    await this.subscriptionRepository.delete({ id });
  }

  async getSubscriptionsForUser(
    userId: string,
  ): Promise<PushSubscriptionRecord[]> {
    if (!this.subscriptionRepository) return [];
    const rows = await this.subscriptionRepository.find({ where: { userId } });
    return rows.map((row) => this.toRecord(row));
  }

  private toRecord(row: PushSubscription): PushSubscriptionRecord {
    return {
      id: row.id,
      userId: row.userId,
      endpoint: row.endpoint,
      keys: { p256dh: row.p256dh, auth: row.auth },
      platform: row.platform,
      fcmToken: row.fcmToken ?? undefined,
      apnsToken: row.apnsToken ?? undefined,
      createdAt: row.createdAt,
    };
  }

  /**
   * Send a push notification of the given type to a user, honouring their
   * per-type preferences and quiet hours. Returns the number delivered.
   */
  async send(
    userId: string,
    type: PushNotificationType,
    payload: PushPayload,
    preferences?: {
      pushEnabled?: boolean;
      pushTypes?: Partial<Record<PushNotificationType, boolean>>;
      quietHours?: { start: number; end: number };
    },
  ): Promise<number> {
    if (preferences?.pushEnabled === false) return 0;
    if (preferences?.pushTypes?.[type] === false) return 0;
    if (this.isQuietHours(preferences?.quietHours)) return 0;

    if (!this.isTransportEnabled()) {
      this.logger.debug('push transport disabled; reporting zero deliveries');
      return 0;
    }

    const subs = await this.getSubscriptionsForUser(userId);
    let delivered = 0;
    for (const sub of subs) {
      const receipt = await this.deliver(sub, payload);
      if (receipt.outcome === 'accepted') {
        delivered += 1;
      } else if (receipt.outcome === 'gone') {
        await this.removeSubscription(sub.id);
      }
      // temporary_failure / disabled: keep the subscription for retry.
    }
    return delivered;
  }

  private isTransportEnabled(): boolean {
    return Boolean(this.transport && this.transport.enabled);
  }

  private isQuietHours(
    quiet?: { start: number; end: number },
    now: Date = new Date(),
  ): boolean {
    if (!quiet) return false;
    const hour = now.getHours();
    return quiet.start <= quiet.end
      ? hour >= quiet.start && hour < quiet.end
      : hour >= quiet.start || hour < quiet.end;
  }

  /**
   * Deliver a single push through the configured transport and return the
   * provider receipt so callers can count accepted deliveries and prune only
   * permanently gone subscriptions (404/410).
   */
  private async deliver(
    sub: PushSubscriptionRecord,
    payload: PushPayload,
  ): Promise<PushDeliveryReceipt> {
    if (!this.isTransportEnabled()) {
      return { outcome: 'disabled' };
    }

    try {
      const receipt = await this.transport!.send(sub, payload);
      if (receipt.outcome === 'gone') {
        this.logger.debug(`push gone for ${sub.endpoint}; pruning subscription`);
      } else if (receipt.outcome === 'temporary_failure') {
        this.logger.warn(
          `push temporary failure (${receipt.statusCode ?? 'unknown'}) for ${sub.endpoint}`,
        );
      }
      return receipt;
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode;
      this.logger.warn(
        `push delivery error (${status ?? 'unknown'}) for ${sub.endpoint}`,
      );
      if (status === 404 || status === 410) {
        return { outcome: 'gone', statusCode: status };
      }
      return { outcome: 'temporary_failure', statusCode: status };
    }
  }
}
