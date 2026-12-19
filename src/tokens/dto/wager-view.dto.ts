import { ApiProperty } from '@nestjs/swagger';
import { WagerStatus } from '../entities/wager.entity';

class WagerAmountDto {
  @ApiProperty() stroops: string;
  @ApiProperty() display: string;
}

class WagerTransactionDto {
  @ApiProperty() hash: string;
  @ApiProperty({ type: String, nullable: true }) explorerUrl: string | null;
}

export enum WagerFreshness {
  FRESH = 'fresh',
  STALE = 'stale',
  UNAVAILABLE = 'unavailable',
}

export class WagerViewDto {
  @ApiProperty({ format: 'uuid' }) id: string;
  @ApiProperty({ format: 'uuid' }) sessionId: string;
  @ApiProperty({ type: WagerAmountDto }) stake: WagerAmountDto;
  @ApiProperty({ type: WagerAmountDto }) totalPot: WagerAmountDto;
  @ApiProperty({ type: String, nullable: true }) opponentUsername:
    | string
    | null;
  @ApiProperty({ enum: WagerStatus }) status: WagerStatus;
  @ApiProperty({ type: WagerTransactionDto, nullable: true })
  escrow: WagerTransactionDto | null;
  @ApiProperty({ type: WagerTransactionDto, nullable: true })
  playerAStake: WagerTransactionDto | null;
  @ApiProperty({ type: WagerTransactionDto, nullable: true })
  playerBStake: WagerTransactionDto | null;
  @ApiProperty({ type: WagerTransactionDto, nullable: true })
  settlement: WagerTransactionDto | null;
  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Stellar ledger after which players can claim a refund. Null when the deadline is genuinely unset or when ledger enrichment was unavailable (see freshness).',
  })
  claimDeadlineLedger: number | null;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'Stake deadline. Null when the deadline is genuinely unset or when ledger enrichment was unavailable (see freshness).',
  })
  stakeDeadline: Date | null;
  @ApiProperty({
    enum: WagerFreshness,
    enumName: 'WagerFreshness',
    description:
      'Freshness of optional ledger/contract enrichment. "fresh" means all enrichment lookups succeeded; "stale" means some enrichment data is cached/outdated; "unavailable" means a ledger/contract lookup failed, so null deadline/transaction fields indicate unavailable data rather than genuinely missing values.',
  })
  freshness: WagerFreshness;
}