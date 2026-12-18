import { runtimeEnv } from '../config/runtime-env';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Lyrics } from '../lyrics/entities/lyrics.entity';
import { JobLockService } from '../jobs/job-lock.service';

export interface CalibrationConfig {
  /** Minimum number of gameplay samples required before a lyric is recalibrated. */
  minSamples: number;
  /** Lowest difficulty tier (inclusive). */
  minTier: number;
  /** Highest difficulty tier (inclusive). */
  maxTier: number;
}

export const DEFAULT_CALIBRATION_CONFIG: CalibrationConfig = {
  minSamples: 30,
  minTier: 1,
  maxTier: 5,
};

export interface CandidateSample {
  lyricId: string;
  /** Aggregated success rate in [0, 1]. */
  rate: number;
  /** Number of gameplay samples backing the rate. */
  sampleCount: number;
  /** Current difficulty tier, if known. */
  currentDifficulty: number | null;
}

export interface ProposedChange {
  lyricId: string;
  from: number | null;
  to: number;
}

export interface CandidateEvaluation {
  /** Number of candidate rows considered (before sample-size filtering). */
  totalCandidates: number;
  /** Number of candidates that met the minimum sample size. */
  eligibleCandidates: number;
  /** Sample sizes grouped by proposed tier. */
  sampleSizesByTier: Record<number, number>;
  /** Proposed tier changes (only rows whose tier actually changes). */
  changes: ProposedChange[];
}

/**
 * Pure evaluation of calibration candidates.
 *
 * Computes the proposed difficulty tier for each candidate from its aggregated
 * success rate, reporting per-tier sample sizes and the exact set of tier
 * changes that would be applied. Performs no writes.
 */
export function evaluateCandidates(
  candidates: CandidateSample[],
  config: CalibrationConfig = DEFAULT_CALIBRATION_CONFIG,
): CandidateEvaluation {
  const sampleSizesByTier: Record<number, number> = {};
  const changes: ProposedChange[] = [];
  let eligibleCandidates = 0;

  for (const candidate of candidates) {
    if (candidate.sampleCount < config.minSamples) {
      continue;
    }
    eligibleCandidates += 1;

    const rawTier = Math.round(config.maxTier - candidate.rate * (config.maxTier - config.minTier));
    const proposedTier = Math.max(config.minTier, Math.min(config.maxTier, rawTier));

    sampleSizesByTier[proposedTier] = (sampleSizesByTier[proposedTier] ?? 0) + candidate.sampleCount;

    if (candidate.currentDifficulty !== proposedTier) {
      changes.push({
        lyricId: candidate.lyricId,
        from: candidate.currentDifficulty,
        to: proposedTier,
      });
    }
  }

  return {
    totalCandidates: candidates.length,
    eligibleCandidates,
    sampleSizesByTier,
    changes,
  };
}

/**
 * Nightly difficulty calibration job.
 *
 * Recomputes each lyric's difficulty from aggregated gameplay history.
 * Candidate evaluation is extracted into `evaluateCandidates` so the same
 * logic can be used for a dry-run preview (zero writes) and for applying the
 * exact previewed changes.
 *
 * NOTE: This job depends on `game_history` being populated by gameplay
 * (issue 57). Until that lands the subquery yields no rows and the job is a
 * no-op, so it is gated behind `CALIBRATION_ENABLED` and disabled by default.
 */
@Injectable()
export class DifficultyCalibratorJob {
  private readonly logger = new Logger(DifficultyCalibratorJob.name);

  constructor(
    @InjectRepository(Lyrics)
    private readonly lyricsRepository: Repository<Lyrics>,
    private readonly jobLockService: JobLockService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async calibrate(): Promise<void> {
    if (runtimeEnv().CALIBRATION_ENABLED !== 'true') {
      this.logger.debug(
        'Difficulty calibration disabled (awaiting game_history writes, issue 57)',
      );
      return;
    }

    await this.jobLockService.runExclusive('difficulty-calibrator', async () => {
      await this.runCalibration({ dryRun: false });
    });
  }

  /**
   * Preview the calibration without writing any lyric updates.
   */
  async preview(): Promise<CandidateEvaluation> {
    return this.runCalibration({ dryRun: true });
  }

  private async runCalibration(options: { dryRun: boolean }): Promise<CandidateEvaluation> {
    const candidates = await this.loadCandidates();
    const evaluation = evaluateCandidates(candidates, DEFAULT_CALIBRATION_CONFIG);

    this.logger.log(
      `Difficulty calibration ${options.dryRun ? 'preview' : 'apply'}: ` +
        `${evaluation.eligibleCandidates}/${evaluation.totalCandidates} eligible candidate(s), ` +
        `sample sizes by proposed tier ${JSON.stringify(evaluation.sampleSizesByTier)}, ` +
        `${evaluation.changes.length} proposed change(s)`,
    );

    if (options.dryRun) {
      return evaluation;
    }

    await this.applyChanges(evaluation.changes);
    this.logger.log(`Difficulty calibration updated ${evaluation.changes.length} lyric(s)`);
    return evaluation;
  }

  private async loadCandidates(): Promise<CandidateSample[]> {
    const rows: unknown = await this.lyricsRepository.query(`
      SELECT
        gh."lyricId" AS "lyricId",
        AVG(CASE WHEN gh."success" THEN 1.0 ELSE 0.0 END) AS rate,
        COUNT(*) AS "sampleCount",
        l."difficulty" AS "currentDifficulty"
      FROM "game_history" gh
      LEFT JOIN "lyrics" l ON l."id" = gh."lyricId"
      GROUP BY gh."lyricId", l."difficulty"
    `);

    if (!Array.isArray(rows)) {
      return [];
    }

    return rows.map((row: Record<string, unknown>) => ({
      lyricId: String(row.lyricId),
      rate: Number(row.rate),
      sampleCount: Number(row.sampleCount),
      currentDifficulty:
        row.currentDifficulty === null || row.currentDifficulty === undefined
          ? null
          : Number(row.currentDifficulty),
    }));
  }

  private async applyChanges(changes: ProposedChange[]): Promise<void> {
    if (changes.length === 0) {
      return;
    }

    const ids = changes.map((change) => change.lyricId);
    const tiers = changes.map((change) => change.to);

    await this.lyricsRepository.query(
      `
        UPDATE "lyrics" AS l
        SET "difficulty" = v."tier"
        FROM (
          SELECT * FROM UNNEST($1::text[], $2::int[]) AS t("id", "tier")
        ) AS v
        WHERE l."id" = v."id"
          AND l."difficulty" IS DISTINCT FROM v."tier"
      `,
      [ids, tiers],
    );
  }
}
