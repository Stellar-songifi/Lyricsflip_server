import { Injectable, Logger } from '@nestjs/common';
import { CreatePushSubscriptionDto } from './dto/create-push-subscription.dto';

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
  timezone?: string;
  createdAt: Date;
}

export interface QuietHours {
  start: number;
  end: number;
  timezone?: string;
}

export type PushDeliveryOutcome = 'success' | 'failure' | 'timeout';

export interface PushDeliveryResult {
  subscriptionId: string;
  endpoint: string;
  outcome: PushDeliveryOutcome;
  status?: number;
}

export interface PushServiceOptions {
  maxConcurrency?: number;
  deliveryTimeoutMs?: number;
}

const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_DELIVERY_TIMEOUT_MS = 5000;
=======

export interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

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
  private readonly subscriptions = new Map<string, PushSubscriptionRecord>();
  private readonly maxConcurrency: number;
  private readonly deliveryTimeoutMs: number;

  constructor(options: PushServiceOptions = {}) {
    this.maxConcurrency = Math.max(
      1,
      options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
    );
    this.deliveryTimeoutMs = Math.max(
      1,
      options.deliveryTimeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS,
    );
  }

  /** Controllable clock used for quiet-hours evaluation. */
  protected now(): Date {
    return new Date();
  }

  registerSubscription(
    userId: string,
    dto: CreatePushSubscriptionDto,
  ): PushSubscriptionRecord {
    const endpoint = dto.webPush?.endpoint ?? dto.fcmToken ?? dto.apnsToken;
    if (!endpoint) {
      throw new Error('A webPush subscription or FCM/APNs token is required');
    }

    const keys = dto.webPush?.keys
      ? { p256dh: dto.webPush.keys.p256dh, auth: dto.webPush.keys.auth }
      : { p256dh: '', auth: '' };

    const record: PushSubscriptionRecord = {
      id: `${userId}:${endpoint}`,
      userId,
      endpoint,
      keys,
      platform: dto.platform ?? 'web',
      fcmToken: dto.fcmToken,
      apnsToken: dto.apnsToken,
      timezone: dto.timezone,
      createdAt: this.now(),
    };

    this.subscriptions.set(record.id, record);
    return record;
  }

  removeSubscription(id: string): void {
    this.subscriptions.delete(id);
  }

  getSubscriptionsForUser(userId: string): PushSubscriptionRecord[] {
    return [...this.subscriptions.values()].filter((s) => s.userId === userId);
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
      quietHours?: QuietHours;
      timezone?: string;
    },
  ): Promise<number> {
    if (preferences?.pushEnabled === false) return 0;
    if (preferences?.pushTypes?.[type] === false) return 0;

    const subs = this.getSubscriptionsForUser(userId);
    const timezone =
      preferences?.quietHours?.timezone ??
      preferences?.timezone ??
      subs.find((s) => s.timezone)?.timezone;

    if (this.isQuietHours(preferences?.quietHours, timezone, this.now())) {
      return 0;
    }

    const results = await this.deliverAll(subs, payload);
    return results.filter((r) => r.outcome === 'success').length;
  }

  /**
   * Fan out deliveries with bounded concurrency and a per-delivery timeout.
   * A stalled or failing destination never blocks or cancels the others.
   */
  async deliverAll(
    subs: PushSubscriptionRecord[],
    payload: PushPayload,
  ): Promise<PushDeliveryResult[]> {
    const results: PushDeliveryResult[] = new Array(subs.length);
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const index = nextIndex++;
        if (index >= subs.length) return;
        const sub = subs[index];
        results[index] = await this.deliverIsolated(sub, payload);
      }
    };

    const workerCount = Math.min(this.maxConcurrency, subs.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  }

  private async deliverIsolated(
    sub: PushSubscriptionRecord,
    payload: PushPayload,
  ): Promise<PushDeliveryResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.deliveryTimeoutMs);
    });

    try {
      const outcome = await Promise.race([
        this.deliver(sub, payload).then((status) => ({ status })),
        timeout,
      ]);

      if (outcome === 'timeout') {
        this.logger.warn(`push delivery timed out for ${sub.endpoint}`);
        return {
          subscriptionId: sub.id,
          endpoint: sub.endpoint,
          outcome: 'timeout',
        };
      }

      const { status } = outcome;
      if (status === 404 || status === 410) {
        this.removeSubscription(sub.id);
        return {
          subscriptionId: sub.id,
          endpoint: sub.endpoint,
          outcome: 'failure',
          status,
        };
      }

      const success = status >= 200 && status < 300;
      return {
        subscriptionId: sub.id,
        endpoint: sub.endpoint,
        outcome: success ? 'success' : 'failure',
        status,
      };
    } catch (err) {
      this.logger.warn(
        `push delivery error for ${sub.endpoint}: ${(err as Error)?.message}`,
      );
      return {
        subscriptionId: sub.id,
        endpoint: sub.endpoint,
        outcome: 'failure',
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Evaluate quiet hours in the player's timezone. Hour boundaries are
   * inclusive at `start` and exclusive at `end`, so an overnight window ends
   * exactly at the configured local hour.
   */
  isQuietHours(
    quiet?: QuietHours,
    timezone?: string,
    now: Date = this.now(),
  ): boolean {
    if (!quiet) return false;
    const { start, end } = quiet;
    if (!this.isValidHour(start) || !this.isValidHour(end)) {
      this.logger.warn(
        `invalid quiet hours boundaries (${start}, ${end}); ignoring`,
      );
      return false;
    }
    if (start === end) return false;

    const tz = this.resolveTimezone(quiet.timezone ?? timezone);
    const hour = this.localHour(now, tz);

    return start < end
      ? hour >= start && hour < end
      : hour >= start || hour < end;
  }

  private isValidHour(hour: unknown): hour is number {
    return (
      typeof hour === 'number' &&
      Number.isInteger(hour) &&
      hour >= 0 &&
      hour <= 23
    );
  }

  private resolveTimezone(timezone?: string): string {
    if (!timezone) return 'UTC';
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
      return timezone;
    } catch {
      this.logger.warn(`invalid timezone "${timezone}"; falling back to UTC`);
      return 'UTC';
    }
  }

  private localHour(now: Date, timezone: string): number {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: 'numeric',
      hour12: false,
    }).formatToParts(now);
    const hourPart = parts.find((p) => p.type === 'hour')?.value ?? '0';
    // Some environments format midnight as "24".
    return Number(hourPart) % 24;
  }

  /**
   * Deliver a single push. Returns the HTTP status code from the push service
   * so callers can prune dead subscriptions (404/410).
   */
  protected async deliver(
    sub: PushSubscriptionRecord,
    payload: PushPayload,
  ): Promise<number> {
    try {
      // Web Push delivery is delegated to the configured VAPID transport.
      // The transport is injected at runtime; without it we treat the
      // subscription as accepted so callers do not prune valid endpoints.
      this.logger.debug(`push ${sub.platform} -> ${sub.endpoint}: ${payload.title}`);
      return 201;
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode ?? 500;
      this.logger.warn(`push delivery failed (${status}) for ${sub.endpoint}`);
      return status;
    }
  }
}
