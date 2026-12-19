import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource, EntityManager } from 'typeorm';

const QUALIFYING_LYRICS = 10;
const SAFETY_WINDOW_SECONDS = 60;

export async function recordReferralRound(
  manager: EntityManager,
  round: {
    roundId: string;
    userId: string;
    lyricId: number;
    correctInTime: boolean;
    elapsedMs: number;
    snippet: string;
  },
): Promise<void> {
  const words = round.snippet.trim().split(/\s+/).length;
  const readingFloorMs = Math.max(300, words * 125);
  await manager.query(
    `INSERT INTO referral_rounds
       ("roundId", "userId", "lyricId", "correctInTime", "elapsedMs", "readingFloorMs")
     SELECT $1, id, $3, $4, $5, $6
     FROM users WHERE id = $2 AND "referredBy" IS NOT NULL
     ON CONFLICT ("roundId") DO NOTHING`,
    [
      round.roundId,
      round.userId,
      round.lyricId,
      round.correctInTime,
      round.elapsedMs,
      readingFloorMs,
    ],
  );
  // Mark the referral as changed so the next reconciliation tick evaluates it.
  await manager.query(
    `UPDATE referral_candidates
     SET "dirtyAt" = now()
     WHERE "referredId" = $1`,
    [round.userId],
  );
}

export async function markReferralVerified(
  manager: EntityManager,
  userId: string,
): Promise<void> {
  await manager.query(
    `UPDATE referral_candidates
     SET "dirtyAt" = now()
     WHERE "referredId" = $1`,
    [userId],
  );
}

@Injectable()
export class ReferralRewardsService {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Reconcile periodically so email verification and gameplay can happen in
   * either order. A reward row is the cosmetic award for both accounts.
   */
  @Cron('*/30 * * * * *', { waitForCompletion: true })
  async awardEligibleReferrals(): Promise<void> {
    // Only evaluate candidates that were marked dirty by verification or a
    // qualifying play, plus a small safety window for missed markers.
    await this.dataSource.query(
      `WITH candidates AS (
         SELECT c."referredId"
         FROM referral_candidates c
         JOIN users player ON player.id = c."referredId"
         JOIN users referrer ON referrer.id = player."referredBy"
         WHERE c."dirtyAt" IS NOT NULL
           AND c."dirtyAt" >= now() - ($2 || ' seconds')::interval
           AND player."emailVerifiedAt" IS NOT NULL
           AND player."isActive" AND referrer."isActive"
           AND NOT EXISTS (
             SELECT 1 FROM referral_rewards WHERE "referredId" = player.id
           )
       ),
       evidence AS (
         SELECT r."userId",
           count(DISTINCT r."lyricId") FILTER (
             WHERE r."correctInTime" AND r."elapsedMs" >= r."readingFloorMs"
           ) AS qualifying,
           count(*) FILTER (
             WHERE r."correctInTime" AND r."elapsedMs" < r."readingFloorMs"
           ) AS unusually_fast
         FROM referral_rounds r
         JOIN candidates c ON c."referredId" = r."userId"
         GROUP BY r."userId"
       )
       INSERT INTO referral_rewards ("referredId", "referrerId")
       SELECT player.id, referrer.id
       FROM candidates c
       JOIN users player ON player.id = c."referredId"
       JOIN users referrer ON referrer.id = player."referredBy"
       JOIN evidence e ON e."userId" = player.id
       WHERE e.qualifying >= $1
         AND e.unusually_fast < 3
       ON CONFLICT ("referredId") DO NOTHING`,
      [QUALIFYING_LYRICS, SAFETY_WINDOW_SECONDS],
    );
    // Clear markers for candidates that are now awarded or no longer eligible.
    await this.dataSource.query(
      `UPDATE referral_candidates c
       SET "dirtyAt" = NULL
       WHERE c."dirtyAt" IS NOT NULL
         AND (
           EXISTS (
             SELECT 1 FROM referral_rewards r WHERE r."referredId" = c."referredId"
           )
           OR c."dirtyAt" < now() - ($1 || ' seconds')::interval
         )`,
      [SAFETY_WINDOW_SECONDS],
    );
  }
}
