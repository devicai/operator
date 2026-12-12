import type { IncomingHttpHeaders } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  Inject,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ModuleConfig } from '../config/config.types';
import { CONFIG } from '../config/config.loader';

export const IS_PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    @Inject(CONFIG) private readonly config: ModuleConfig,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.config.auth?.enabled) return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    const req = context.switchToHttp().getRequest();
    if (req.path === '/health' || req.path === '/health/ready') return true;
    if (!hasApiAccess(this.config, req.headers)) {
      throw new UnauthorizedException('A valid API key is required');
    }
    return true;
  }
}

/** Used for both HTTP requests and the raw terminal WebSocket handshake. */
export function hasApiAccess(
  config: ModuleConfig,
  headers: IncomingHttpHeaders,
) {
  if (!config.auth?.enabled) return true;
  if (config.auth.strategy !== 'api-key') return false;
  const bearer = headers.authorization;
  const value = bearer?.startsWith('Bearer ')
    ? bearer.slice(7)
    : headers['x-api-key'];
  if (typeof value !== 'string' || !value.trim()) return false;
  const digest = (key: string) => createHash('sha256').update(key).digest();
  const actual = digest(value);
  return (
    config.auth.apiKeys?.some(
      ({ key }) => !!key && timingSafeEqual(digest(key), actual),
    ) ?? false
  );
}
