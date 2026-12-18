import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';

export class RematchDto {
  @ApiPropertyOptional({
    enum: [3, 5],
    description: 'Start or continue a best-of-N series.',
  })
  @IsOptional()
  @IsIn([3, 5])
  seriesLength?: 3 | 5;
import { IsIn, IsInt, IsOptional } from 'class-validator';

/** Optional settings for a rematch offer. */
export class RematchDto {
  @ApiPropertyOptional({
    description:
      'Start a best-of-N series. Ignored when the finished game already ' +
      'belongs to a series, which keeps its original length.',
    enum: [3, 5],
  })
  @IsOptional()
  @IsInt()
  @IsIn([3, 5])
  seriesLength?: number;
}
