import { BadRequestException } from '@nestjs/common';
import type { IngressConfig } from '../config/config.types';

export const LINK_MODES = ['inherit', 'public', 'signed'] as const;
export type LinkMode = (typeof LINK_MODES)[number];
export type Access = Exclude<LinkMode, 'inherit'>;

/** Missing fields are legacy documents. Unknown persisted values fail closed. */
export function resolveAccess(
  cfg: IngressConfig | undefined,
  snapshot?: LinkMode,
  sandbox?: LinkMode,
): Access {
  for (const mode of [sandbox, snapshot, cfg?.access]) {
    if (mode == null || mode === 'inherit') continue;
    return mode === 'public' ? 'public' : 'signed';
  }
  return 'public';
}

export function checkLinkMode(cfg: IngressConfig | undefined, mode?: LinkMode) {
  if (mode === undefined) return;
  if (!LINK_MODES.includes(mode)) {
    throw new BadRequestException('Invalid ingressAccess');
  }
  if (mode === 'signed' && (!cfg?.enabled || !cfg.signingSecret)) {
    throw new BadRequestException(
      'Configure signed ingress before requiring a signed link',
    );
  }
}
