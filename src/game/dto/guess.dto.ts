import {
  IsEnum,
  IsNotEmpty,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, OmitType } from '@nestjs/swagger';

export enum GuessType {
  ARTIST = 'artist',
  SONG_TITLE = 'songTitle',
}

export class GuessDto {
  /** The round returned by `GET /game/lyric`. */
  @ApiProperty({
    description: 'The active round id returned by the lyric endpoint',
    format: 'uuid',
  })
  @IsUUID()
  roundId: string;

  @ApiProperty({ enum: GuessType, description: 'Guess category' })
  @IsEnum(GuessType)
  @IsNotEmpty()
  guessType: GuessType;

  @ApiProperty({ description: 'Guess text', minLength: 1, maxLength: 200 })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MinLength(1)
  @MaxLength(200)
  guessValue: string;
}

/**
 * Socket guess payload: the round comes from the server-side socket state,
 * never from the client, so `roundId` is omitted (and stripped by whitelist).
 */
export class SubmitGuessDto extends OmitType(GuessDto, ['roundId'] as const) {}
}
