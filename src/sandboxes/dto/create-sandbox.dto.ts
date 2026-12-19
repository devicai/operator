import { LinkOptionsDto } from '../../ingress/access.dto';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsBoolean, IsString, IsOptional, IsNumber, IsObject, Min, Max } from 'class-validator';

export class CreateSandboxDto extends LinkOptionsDto {
  @ApiPropertyOptional({
    default: false,
    description:
      'Prepare isolated Chromium. Its process starts on first browser use.',
  })
  @IsOptional()
  @IsBoolean()
  browserEnabled?: boolean;

  @ApiPropertyOptional({ description: 'Sandbox profile ID to use as base configuration' })
  @IsOptional()
  @IsString()
  profileId?: string;

  @ApiPropertyOptional({ description: 'External binding identifier for implicit resolution' })
  @IsOptional()
  @IsString()
  bindingId?: string;

  @ApiPropertyOptional({ default: 'node:24' })
  @IsOptional()
  @IsString()
  image?: string;

  @ApiPropertyOptional({ default: '/workspace' })
  @IsOptional()
  @IsString()
  workdir?: string;

  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(8)
  cpus?: number;

  @ApiPropertyOptional({ default: 256 })
  @IsOptional()
  @IsNumber()
  @Min(256)
  @Max(8192)
  memoryMib?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  envVars?: Record<string, string>;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  initScript?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  ports?: Record<string, number>;

  @ApiPropertyOptional({ default: 1800 })
  @IsOptional()
  @IsNumber()
  @Min(60)
  ttlSeconds?: number;

  @ApiPropertyOptional({ default: 'allow-all' })
  @IsOptional()
  @IsIn(['allow-all', 'deny-all'])
  networkPolicy?: string;

  @ApiPropertyOptional({
    description:
      'Keep the sandbox alive while it is in use. When a command, file ' +
      'read/write, upload or download arrives within the last ' +
      '`defaults.autoExtendWindowSeconds` (30s by default) before expiry, the ' +
      'expiry is pushed forward by another `ttlSeconds` — capped by ' +
      '`defaults.maxTtlSeconds`. An idle sandbox still expires on time.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  autoExtend?: boolean;

  @ApiPropertyOptional({
    description:
      'When true, the request first tries to claim a pre-warmed sandbox from ' +
      'the hot pool. Falls back to a regular create if the pool is empty or ' +
      'the requested config is incompatible.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  useHotPool?: boolean;

  @ApiPropertyOptional({
    description:
      'Port inside the sandbox the public ingress proxy should forward HTTP ' +
      'traffic to. Only used when ingress is enabled. Defaults to ' +
      'ingress.defaultUpstreamPort.',
  })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(65535)
  exposedHttpPort?: number;
}
