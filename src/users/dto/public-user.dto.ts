import { ApiProperty } from '@nestjs/swagger';
import { User, UserLevel } from '../entities/user.entity';
import { getLevelForXp } from '../../xp-level/xp-level.constants';

/** The minimum needed to show another player: who they are, nothing else. */
export class PlayerSummaryDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  username: string;

  static from(user: Pick<User, 'id' | 'username'>): PlayerSummaryDto {
    return { id: user.id, username: user.username };
  }
}

/** An unlocked achievement as shown on a public profile. */
export class PublicAchievementDto {
  @ApiProperty()
  code: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  description: string;
}

/**
 * A player as anyone may see them (GET /users/:username/public). These are
 * the only public fields; email, wallet, preferences and flags never appear.
 */
export class PublicUserDto {
  @ApiProperty()
  username: string;

  @ApiProperty()
  level: number;

  @ApiProperty({ enum: UserLevel })
  levelTitle: UserLevel;

  @ApiProperty()
  xp: number;

  @ApiProperty({ description: 'When the account was created' })
  createdAt: Date;

  @ApiProperty({ description: 'Completed head-to-head sessions won' })
  wins: number;

  @ApiProperty({ description: 'Completed head-to-head sessions lost' })
  losses: number;

  @ApiProperty({ description: 'wins / (wins + losses), 0 with no games' })
  winRate: number;

  @ApiProperty({ type: [PublicAchievementDto] })
  achievements: PublicAchievementDto[];

  /**
   * Single canonical projection for public player cards. Missing inputs fall
   * back to first-time-player defaults: zero games and no achievements.
   * Level and title are derived from XP so the card always agrees with the
   * authoritative progression table.
   */
  static from(
    user: Pick<User, 'username' | 'xp' | 'createdAt'>,
    record?: { wins?: number; losses?: number } | null,
    achievements?: PublicAchievementDto[] | null,
  ): PublicUserDto {
    const wins = record?.wins ?? 0;
    const losses = record?.losses ?? 0;
    const games = wins + losses;
    const xp = user.xp ?? 0;
    const { level, levelTitle } = getLevelForXp(xp);
    return {
      username: user.username,
      level,
      levelTitle,
      xp,
      createdAt: user.createdAt,
      wins,
      losses,
      winRate: games > 0 ? wins / games : 0,
      achievements: achievements ?? [],
    };
  }
}
