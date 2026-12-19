import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, ValidateIf } from 'class-validator';
import { LINK_MODES, LinkMode } from './access-policy';

export class LinkOptionsDto {
  @ApiPropertyOptional({ enum: [...LINK_MODES], default: 'inherit' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(LINK_MODES)
  ingressAccess?: LinkMode;
}

export class UpdateLinkDto {
  @ApiProperty({ enum: [...LINK_MODES] })
  @IsIn(LINK_MODES)
  ingressAccess: LinkMode;
}
