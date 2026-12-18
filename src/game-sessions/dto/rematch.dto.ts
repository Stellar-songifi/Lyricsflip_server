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
}
