import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsEnum, Validate } from 'class-validator';
import {
  ValidatorConstraint,
  ValidatorConstraintInterface,
  ValidationArguments,
} from 'class-validator';
import { MusicGenre, MusicDecade } from '../entities/user.entity';

@ValidatorConstraint({ name: 'isValidIanaTimezone', async: false })
export class IsValidIanaTimezoneConstraint
  implements ValidatorConstraintInterface
{
  validate(value: unknown): boolean {
    if (typeof value !== 'string' || value.trim() === '') {
      return false;
    }

    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }

  defaultMessage(args: ValidationArguments): string {
    return `${args.property} must be a valid IANA timezone (e.g. "America/New_York")`;
  }
}

export class UpdateUserPreferencesDto {
  @ApiProperty({
    description: 'User\'s preferred music genre',
    enum: MusicGenre,
    required: false,
    example: MusicGenre.POP,
  })
  @IsOptional()
  @IsEnum(MusicGenre, { message: 'Invalid music genre' })
  preferredGenre?: MusicGenre;

  @ApiProperty({
    description: 'User\'s preferred music decade',
    enum: MusicDecade,
    required: false,
    example: MusicDecade.NINETIES,
  })
  @IsOptional()
  @IsEnum(MusicDecade, { message: 'Invalid music decade' })
  preferredDecade?: MusicDecade;

  @ApiPropertyOptional({
    description:
      'User\'s IANA timezone used to evaluate quiet hours (e.g. "America/New_York")',
    example: 'America/New_York',
  })
  @IsOptional()
  @Validate(IsValidIanaTimezoneConstraint)
  timezone?: string;
}