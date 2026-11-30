import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export const CHANNEL_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

export class RegisterDto {
  @ApiProperty({ example: 'alice@example.com' })
  @IsEmail()
  @MaxLength(255)
  email: string;

  @ApiProperty({ example: 'S3curePass!', minLength: 8 })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password: string;

  @ApiProperty({ example: 'Alice' })
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  displayName: string;

  @ApiPropertyOptional({
    example: 'alice-live',
    description: 'Channel slug matching MediaMTX path regex: [a-z0-9-]{3,32}',
  })
  @IsOptional()
  @IsString()
  @Matches(CHANNEL_SLUG_REGEX, {
    message: 'slug must be 3-32 lowercase alphanumeric characters or hyphens (not starting/ending with hyphen)',
  })
  slug?: string;
}

export class LoginDto {
  @ApiProperty({ example: 'alice@example.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: 'S3curePass!' })
  @IsString()
  @MinLength(1)
  password: string;
}
