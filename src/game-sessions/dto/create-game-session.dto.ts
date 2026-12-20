import {
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  Matches,
  Min,
  IsString,
} from 'class-validator';
import {
  GameCategory,
  GameSessionStatus,
  GameMode,
} from '../entities/game-session.entity';
import { ApiProperty } from '@nestjs/swagger';
import { getTokenDecimals } from '../../common/utils/amount.util';

/**
 * Responsible-play policy for wagers.
 *
 * - Stakes must fall within [WAGER_MIN_STAKE, WAGER_MAX_STAKE] (inclusive).
 * - A user may hold at most WAGER_MAX_OPEN_PER_USER open wagers at a time.
 * - Per-user daily stake limits and self-exclusion are enforced in the wager
 *   service; a self-excluded user cannot create or accept wagers until the
 *   exclusion end date passes.
 *
 * These values are the defaults; deployments may override them via the
 * corresponding environment settings.
 */
export const WAGER_MIN_STAKE = '1';
export const WAGER_MAX_STAKE = '10000';
export const WAGER_MAX_OPEN_PER_USER = 10;

/**
 * Parse a decimal LYRIC string into a scaled integer using the configured
 * token precision so that range comparisons avoid floating-point rounding.
 *
 * Excess fractional digits are rejected rather than silently truncated.
 */
export function parseStakeToScaled(
  value: string,
  decimals: number = getTokenDecimals(),
): bigint {
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > decimals) {
    throw new Error(
      `Amount "${value}" has more than ${decimals} decimal places`,
    );
  }
  const scale = 10n ** BigInt(decimals);
  const paddedFraction = fraction.padEnd(decimals, '0');
  return BigInt(whole) * scale + (paddedFraction ? BigInt(paddedFraction) : 0n);
}

/**
 * Build the decimal-string validation pattern for the configured token
 * precision. When decimals is 0, only whole numbers are accepted.
 */
export function buildStakeAmountPattern(decimals: number): RegExp {
  return decimals > 0
    ? new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`)
    : /^\d+$/;
}

export class CreateGameSessionDto {
  @ApiProperty({ enum: GameCategory, description: 'Game category' })
  @IsNotEmpty()
  @IsEnum(GameCategory)
  category: GameCategory;

  @ApiProperty({ enum: GameMode, description: 'Game mode', required: false })
  @IsOptional()
  @IsEnum(GameMode)
  mode?: GameMode;

  @ApiProperty({
    description: 'Player Two ID for multiplayer games',
    required: false,
  })
  @IsOptional()
  @IsString()
  playerTwoId?: string;

  @ApiProperty({
    description: 'Score',
    required: false,
    minimum: 0,
    type: Number,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  score?: number;

  @ApiProperty({
    enum: GameSessionStatus,
    description: 'Session status',
    required: false,
  })
  @IsOptional()
  @IsEnum(GameSessionStatus)
  status?: GameSessionStatus;

  @ApiProperty({
    description:
      'Amount each player stakes, as a decimal LYRIC string ("10", "2.5"). ' +
      'Sent as a string rather than a number so that fractional stakes cannot ' +
      'be mangled by floating-point rounding on the way in. Only honoured when ' +
      'mode is "wagered"; the server derives hasWager from the mode. Must be ' +
      `within the configured stake range (${WAGER_MIN_STAKE}–${WAGER_MAX_STAKE} LYRIC).`,
    required: false,
    example: '10',
    type: String,
  })
  @IsOptional()
  @IsString()
  @Matches(buildStakeAmountPattern(getTokenDecimals()), {
    message: () =>
      `wagerAmount must be a non-negative decimal with at most ${getTokenDecimals()} decimal places`,
  })
  wagerAmount?: string;
}
