import { Exclude, Expose, Transform } from 'class-transformer';
import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  OneToMany,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { GameSession } from '../../game-sessions/entities/game-session.entity';
import { Role } from '../../auth/roles/role.enum';
import { PRIVATE_USER_GROUPS } from '../user-serialization';
import { currentDailyStreak } from '../../challenges/daily-seed.util';

export enum UserLevel {
  GOSSIP_ROOKIE = 'Gossip Rookie',
  WORD_WHISPERER = 'Word Whisperer',
  LYRIC_SNIPER = 'Lyric Sniper',
  BAR_GENIUS = 'Bar Genius',
  GOSSIP_GURU = 'Gossip Guru',
}

export enum MusicGenre {
  POP = 'Pop',
  ROCK = 'Rock',
  HIP_HOP = 'Hip Hop',
  RAP = 'Rap',
  R_AND_B = 'R&B',
  COUNTRY = 'Country',
  JAZZ = 'Jazz',
  BLUES = 'Blues',
  ELECTRONIC = 'Electronic',
  DANCE = 'Dance',
  REGGAE = 'Reggae',
  FOLK = 'Folk',
  INDIE = 'Indie',
  ALTERNATIVE = 'Alternative',
  METAL = 'Metal',
  PUNK = 'Punk',
  SOUL = 'Soul',
  FUNK = 'Funk',
  CLASSICAL = 'Classical',
  WORLD = 'World',
}

export enum MusicDecade {
  SIXTIES = '1960s',
  SEVENTIES = '1970s',
  EIGHTIES = '1980s',
  NINETIES = '1990s',
  TWO_THOUSANDS = '2000s',
  TWENTY_TENS = '2010s',
  TWENTY_TWENTIES = '2020s',
}

/**
 * Time windows supported by the public leaderboard endpoint.
 *
 * `ALL` ranks by the lifetime `xp` column; `WEEKLY` and `MONTHLY` rank by XP
 * earned inside the window, aggregated from `game_history`.
 */
export enum LeaderboardPeriod {
  WEEKLY = 'weekly',
  MONTHLY = 'monthly',
  ALL = 'all',
}

/**
 * Fields without @Expose are public (id, username, xp, level, levelTitle,
 * createdAt). Fields in PRIVATE_USER_GROUPS appear only for the user themself
 * or an admin; see user-serialization.ts.
 */
@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Index()
  @Column({ type: 'varchar', length: 255, unique: true })
  email: string;

  @Column({ unique: true })
  username: string;

  @Exclude()
  @Index('IDX_users_referral_code', { unique: true })
  @Column({
    type: 'varchar',
    length: 16,
    select: false,
    default: () => 'generate_referral_code()',
  })
  referralCode: string;

  @Exclude()
  @Index('IDX_users_referred_by')
  @Column({ type: 'uuid', nullable: true, select: false })
  referredBy: string | null;

  @Exclude()
  @ManyToOne(() => User, { onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'referredBy',
    foreignKeyConstraintName: 'FK_users_referrer',
  })
  referrer?: User | null;

  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({ type: 'varchar', length: 255, nullable: true })
  name: string;

  // Never loaded unless a query asks for it (only the password login does),
  // and never serialized even if it is.
  @Column({ select: false })
  @Exclude()
  passwordHash: string;

  @Column({ default: 0 })
  xp: number; // total experience points

  @Transform(
    ({ obj }: { obj: User }) =>
      currentDailyStreak(obj.dailyStreak, obj.lastDailyAttemptDate),
    { toPlainOnly: true },
  )
  @Column({ type: 'int', default: 0 })
  dailyStreak: number;

  @Column({ type: 'int', default: 0 })
  bestDailyStreak: number;

  @Exclude()
  @Column({ type: 'date', nullable: true })
  lastDailyAttemptDate: string | null;

  @Column({ default: 1 })
  level: number; // numeric level (1 = Rookie, etc.)

  @Column({
    type: 'enum',
    enum: UserLevel,
    default: UserLevel.GOSSIP_ROOKIE,
  })
  levelTitle: UserLevel; // human-readable title

  /**
   * Consecutive correct answers in the current run. Incremented on a correct
   * guess and reset to 0 on a wrong answer or a timeout. Drives the live
   * streak bonus in round scoring.
   */
  @Column({ type: 'int', default: 0 })
  currentStreak: number;

  /** Highest `currentStreak` ever reached by this user. */
  @Column({ type: 'int', default: 0 })
  bestStreak: number;

  /** When the user last submitted a guess (correct or not). */
  @Column({ type: 'timestamptz', nullable: true })
  lastPlayedAt?: Date | null;

  /**
   * Consecutive days the user has completed the daily challenge. Incremented
   * when the daily challenge is played on a new calendar day and reset when a
   * day is skipped.
   */
  @Column({ type: 'int', default: 0 })
  dailyStreak: number;

  /** The last calendar day (UTC) the daily challenge was completed. */
  @Column({ type: 'date', nullable: true })
  lastDailyPlayedAt?: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @Expose({ groups: PRIVATE_USER_GROUPS })
  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;

  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({ nullable: true })
  lastLoginAt?: Date;

  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({
    type: 'varchar',
    length: 20,
    enum: Role,
    default: Role.User,
  }) // Default role for new users
  role: Role; // 'user' or 'admin'

  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({ type: 'boolean', default: true })
  isActive: boolean;

  /**
   * Bumped whenever outstanding access/refresh tokens should stop working
   * (currently: on password change). Embedded in every access token and
   * compared on each request by JwtStrategy.
   */
  @Column({ type: 'int', default: 0 })
  tokenVersion: number;

  /**
   * The Stellar account (G...) this user stakes from and is paid out to.
   *
   * Null until the user links a wallet by signing a SEP-10 challenge; wagered
   * matches are unavailable until then.
   */
  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Index()
  @Column({ type: 'varchar', length: 56, nullable: true, unique: true })
  stellarAddress?: string | null;

  /** When wallet ownership was last proved via SEP-10. */
  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({ type: 'timestamptz', nullable: true })
  stellarAddressVerifiedAt?: Date | null;

  /**
   * When the user proved ownership of their email address.
   *
   * Null until the verification link is followed. Unverified users may still
   * play and link a wallet, but cannot wager (see docs/email-verification.md).
   */
  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({ type: 'timestamptz', nullable: true })
  emailVerifiedAt?: Date | null;

  /**
   * Balance used only by the mock settlement backend, in token base units
   * (stroops) held as a string.
   *
   * When STELLAR_SETTLEMENT_MODE=stellar this column is ignored entirely and
   * balances are read from the token contract instead. It is a bigint rather
   * than an int because a 7-decimal token passes the safe-integer range at
   * around 900 million tokens.
   */
  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({ type: 'bigint', default: '1000000000' })
  mockBalance: string; // 100.0000000 LYRIC

  /**
   * Responsible-play: per-user daily stake limit in token base units
   * (stroops) held as a string, or null for no personal limit.
   *
   * Lowering the limit applies immediately; raising it is deferred until
   * `dailyStakeLimitEffectiveAt` (a cooling-off period) has passed.
   */
  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({ type: 'bigint', nullable: true })
  dailyStakeLimit?: string | null;

  /** When a pending (raised) daily stake limit becomes effective. */
  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({ type: 'timestamptz', nullable: true })
  dailyStakeLimitEffectiveAt?: Date | null;

  /**
   * Responsible-play: self-exclusion end date. While in the future the user
   * cannot create or accept wagers. Null means no active exclusion.
   */
  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({ type: 'timestamptz', nullable: true })
  selfExclusionEndsAt?: Date | null;

  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({
    type: 'enum',
    enum: MusicGenre,
    nullable: true,
  })
  preferredGenre?: MusicGenre;

  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({
    type: 'enum',
    enum: MusicDecade,
    nullable: true,
  })
  preferredDecade?: MusicDecade;

  /**
   * IANA timezone identifier (e.g. "America/New_York") used to evaluate
   * player-local schedules such as quiet hours. Defaults to UTC.
   */
  @Expose({ groups: PRIVATE_USER_GROUPS })
  @Column({ type: 'varchar', length: 64, nullable: true, default: 'UTC' })
  timezone?: string | null;

  @Exclude()
  @OneToMany(() => GameSession, (gameSession) => gameSession.player)
  gameSessions: GameSession[];
}
