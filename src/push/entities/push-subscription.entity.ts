import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
} from 'typeorm';
@Entity('push_subscriptions')
export class PushSubscription {
  @PrimaryColumn('text') id: string;
  @Index('idx_push_subscriptions_user') @Column('uuid') userId: string;
  @Column('text') endpoint: string;
  @Column('text') auth: string;
  @Column('text') p256dh: string;
  @Column('text') platform: 'web' | 'android' | 'ios';
  @Column('text', { nullable: true }) fcmToken: string | null;
  @Column('text', { nullable: true }) apnsToken: string | null;
  @Column('text', { nullable: true }) timezone: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
}
