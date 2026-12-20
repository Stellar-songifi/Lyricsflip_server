import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddReferralRewards1794300000003 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE referral_rounds (
        "roundId" uuid PRIMARY KEY,
        "userId" uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        "lyricId" integer NOT NULL,
        "correctInTime" boolean NOT NULL,
        "elapsedMs" integer NOT NULL,
        "readingFloorMs" integer NOT NULL
      );
      CREATE INDEX "IDX_referral_rounds_user" ON referral_rounds ("userId");
      CREATE TABLE referral_rewards (
        "referredId" uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        "referrerId" uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        "awardedAt" timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX "IDX_referral_rewards_referrer" ON referral_rewards ("referrerId");
      ALTER TABLE referral_rewards
        ADD COLUMN "pendingEvaluation" boolean NOT NULL DEFAULT true,
        ADD COLUMN "updatedAt" timestamptz NOT NULL DEFAULT now();
      CREATE INDEX "IDX_referral_rewards_pending" ON referral_rewards ("pendingEvaluation", "updatedAt");
      CREATE TABLE push_subscriptions (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "userId" uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        "deviceId" varchar(255) NOT NULL,
        "endpoint" text NOT NULL,
        "token" text,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "UQ_push_subscriptions_device" UNIQUE ("deviceId")
      );
      CREATE INDEX "IDX_push_subscriptions_user" ON push_subscriptions ("userId");
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE push_subscriptions;
      DROP INDEX "IDX_referral_rewards_pending";
      ALTER TABLE referral_rewards
        DROP COLUMN "updatedAt",
        DROP COLUMN "pendingEvaluation";
      DROP TABLE referral_rewards, referral_rounds;
    `);
  }
}