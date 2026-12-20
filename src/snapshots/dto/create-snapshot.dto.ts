import { LinkOptionsDto } from '../../ingress/access.dto';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsOptional, IsIn, IsBoolean, IsInt, Min, Max } from 'class-validator';

export type SnapshotScope = 'full' | 'workdir';

export class CreateSnapshotDto extends LinkOptionsDto {
  @ApiPropertyOptional({
    minimum: 0, maximum: 256, nullable: true,
    description: 'Desired workers with this S3 image. Zero opts out. Null uses the controller default.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(256)
  minReplicas?: number | null;

  @ApiPropertyOptional({
    enum: ['local', 's3'],
    description: 'Cluster placement. Local pins the snapshot to its source worker and disk.',
  })
  @IsOptional()
  @IsIn(['local', 's3'])
  storage?: 'local' | 's3';

  @ApiProperty({ description: 'ID of the sandbox to snapshot' })
  @IsString()
  sandboxId: string;

  @ApiPropertyOptional({ description: 'Snapshot name' })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ description: 'Snapshot description' })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional({
    description:
      "What the snapshot captures. 'full' (default): the whole filesystem diff " +
      'vs the base image — installed packages (apt/npm-g/pip), /usr/local/bin ' +
      "binaries and /etc configs survive a restore. 'workdir': only the working " +
      'directory (lighter, legacy behaviour).',
    enum: ['full', 'workdir'],
  })
  @IsOptional()
  @IsIn(['full', 'workdir'])
  scope?: SnapshotScope;

  @ApiPropertyOptional({
    description:
      'Return as soon as the snapshot document exists (status "creating") and ' +
      'capture in the background. A full capture of a large filesystem takes ' +
      'minutes — longer than a typical reverse proxy will hold a request open ' +
      '— so a synchronous call gets cut and the client cannot tell whether the ' +
      'capture is still running. Poll GET /snapshots/:id for the final status.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  async?: boolean;
}
