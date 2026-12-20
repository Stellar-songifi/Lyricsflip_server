import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  Validate,
  ValidateNested,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';

export const PUSH_PLATFORMS = ['web', 'android', 'ios'] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

@ValidatorConstraint({ name: 'isIanaTimeZone', async: false })
export class IsIanaTimeZoneConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (typeof value !== 'string' || value.trim().length === 0) {
      return false;
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }

  defaultMessage(): string {
    return 'timezone must be a valid IANA time zone identifier (e.g. "America/New_York")';
  }
}

export class WebPushKeysDto {
  @ApiProperty({
    description: 'Base64url-encoded P-256 ECDH public key from the browser subscription.',
    example: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
  })
  @IsString()
  @IsNotEmpty()
  p256dh!: string;

  @ApiProperty({
    description: 'Base64url-encoded authentication secret from the browser subscription.',
    example: 'tBHItJI5svbpez7KI4CCXg',
  })
  @IsString()
  @IsNotEmpty()
  auth!: string;
}

export class WebPushSubscriptionDto {
  @ApiProperty({
    description: 'Push service endpoint URL provided by the browser.',
    example: 'https://fcm.googleapis.com/fcm/send/dpH5lCsTSSM:APA91bH...',
  })
  @IsUrl({ require_tld: false, require_protocol: true })
  @IsNotEmpty()
  endpoint!: string;

  @ApiProperty({
    description: 'Encryption keys required to encrypt the push payload.',
    type: () => WebPushKeysDto,
  })
  @ValidateNested()
  @Type(() => WebPushKeysDto)
  keys!: WebPushKeysDto;
}

export class CreatePushSubscriptionDto {
  @ApiPropertyOptional({
    description:
      'Stable client-generated device identifier used to deduplicate registrations across instances and restarts.',
    example: 'device-9f1c2b7e-4a3d-4c8e-9b2a-1f0e6d5c4b3a',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  deviceId?: string;

  @ApiPropertyOptional({
    description: 'Web Push (VAPID) subscription details.',
    type: () => WebPushSubscriptionDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => WebPushSubscriptionDto)
  webPush?: WebPushSubscriptionDto;

  @ApiPropertyOptional({
    description: 'Firebase Cloud Messaging device token.',
    example: 'fcm-token-example',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  fcmToken?: string;

  @ApiPropertyOptional({
    description: 'Apple Push Notification service device token.',
    example: 'apns-token-example',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  apnsToken?: string;

  @ApiPropertyOptional({
    description: 'Client platform that registered the subscription.',
    enum: PUSH_PLATFORMS,
    example: 'web',
  })
  @IsOptional()
  @IsIn(PUSH_PLATFORMS)
  platform?: PushPlatform;

  @ApiPropertyOptional({
    description:
      'IANA time zone identifier used to evaluate quiet hours in the player’s local time.',
    example: 'America/New_York',
  })
  @IsOptional()
  @IsString()
  @Validate(IsIanaTimeZoneConstraint)
  timezone?: string;
}