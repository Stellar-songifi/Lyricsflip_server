import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource, EntityManager } from 'typeorm';

const QUALIFYING_LYRICS = 10;
const SAFETY_WINDOW_SECONDS = 60;

const UNUSUALLY_FAST_LIMIT = 3;

export interface ReferralEligibility {
  qualifyingLyrics: number;
  unusuallyFast: number;
  emailVerified: boolean;
  isActive: boolean;
  referrerActive: boolean;
  eligible: boolean;
}

export interface ReferralProgressView {
  qualifyingLyrics: number;
  requiredLyrics: number;
  progress: number;
  emailVerified: boolean;
  eligible: boolean;
  rewardState: 'pending' | 'awarded';
}

/**
 * Shared eligibility logic used by both the reconciliation job and the
 * self-view progress endpoint. Counts distinct qualifying lyrics so repeated
 * wins on the same song only advance progress once.
 */
export async function evaluateReferralEligibility(
  manager: EntityManager,
  userId: string,
): Promise<ReferralEligibility | null> {
  const rows: Array<{
    qualifying: string | number | null;
    unusually_fast: string | number | null;
    emailVerifiedAt: Date | string | null;
    isActive: boolean;
    referrerActive: boolean | null;
  }> = await manager.query(
    `SELECT
       (SELECT count(DISTINCT "lyricId") FILTER (
          WHERE "correctInTime" AND "elapsedMs" >= "readingFloorMs"
        ) FROM referral_rounds WHERE "userId" = player.id) AS qualifying,
       (SELECT count(*) FILTER (
          WHERE "correctInTime" AND "elapsedMs" < "readingFloorMs"
        ) FROM referral_rounds WHERE "userId" = player.id) AS unusually_fast,
       player."emailVerifiedAt" AS "emailVerifiedAt",
       player."isActive" AS "isActive",
       referrer."isActive" AS "referrerActive"
     FROM users player
     LEFT JOIN users referrer ON referrer.id = player."referredBy"
     WHERE player.id = $1 AND player."referredBy" IS NOT NULL`,
    [userId],
  );

  const row = rows[0];
  if (!row) {
    return null;
  }

  const qualifyingLyrics = Number(row.qualifying ?? 0);
  const unusuallyFast = Number(row.unusually_fast ?? 0);
  const emailVerified = row.emailVerifiedAt !== null && row.emailVerifiedAt !== undefined;
  const isActive = Boolean(row.isActive);
  const referrerActive = Boolean(row.referrerActive);

  return {
    qualifyingLyrics,
    unusuallyFast,
    emailVerified,
    isActive,
    referrerActive,
    eligible:
      emailVerified &&
      isActive &&
      referrerActive &&
      qualifyingLyrics >= QUALIFYING_LYRICS &&
      unusuallyFast < UNUSUALLY_FAST_LIMIT,
  };
}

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

  /**
   * Self view explaining referral progress before the reward arrives.
   * Uses the same eligibility logic as the reconciliation job.
   */
  async getProgress(userId: string): Promise<ReferralProgressView | null> {
    const eligibility = await evaluateReferralEligibility(
      this.dataSource.manager,
      userId,
    );
    if (!eligibility) {
      return null;
    }

    const awarded: Array<{ referredId: string }> = await this.dataSource.query(
      `SELECT "referredId" FROM referral_rewards WHERE "referredId" = $1`,
      [userId],
    );

    return {
      qualifyingLyrics: eligibility.qualifyingLyrics,
      requiredLyrics: QUALIFYING_LYRICS,
      progress: Math.min(
        1,
        eligibility.qualifyingLyrics / QUALIFYING_LYRICS,
      ),
      emailVerified: eligibility.emailVerified,
      eligible: eligibility.eligible,
      rewardState: awarded.length > 0 ? 'awarded' : 'pending',
    };
  }
}
