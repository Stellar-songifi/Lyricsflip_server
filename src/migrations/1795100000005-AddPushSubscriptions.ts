import { MigrationInterface, QueryRunner } from 'typeorm';
export class AddPushSubscriptions1795100000005 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE push_subscriptions (
      id text PRIMARY KEY, "userId" uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint text NOT NULL, auth text NOT NULL, p256dh text NOT NULL, platform text NOT NULL,
      "fcmToken" text, "apnsToken" text, timezone text, "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(
      'CREATE INDEX idx_push_subscriptions_user ON push_subscriptions ("userId")',
    );
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE push_subscriptions');
  }
}
