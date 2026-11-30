import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches } from 'class-validator';

export class VerifyStreamKeyDto {
  @ApiProperty({
    description: 'Lowercase 64-char SHA-256 hex digest of the stream key',
    example: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  })
  @IsString()
  @Matches(/^[a-fA-F0-9]{64}$/, {
    message: 'keyHash must be a 64-character SHA-256 hex string',
  })
  keyHash: string;

  @ApiPropertyOptional({
    description: 'Optional channel slug from RTMP path to verify ownership match',
    example: 'demo',
  })
  @IsOptional()
  @IsString()
  slug?: string;
}
