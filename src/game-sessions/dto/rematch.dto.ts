import { ApiPropertyOptional } from '@nestjs/swagger';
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
