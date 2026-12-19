import { ConflictException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { IngressConfig } from '../config/config.types';
import type { IngressEntry } from './ingress-registry';

const QUERY = 'operator_token';
const COOKIE = '__Host-operator';
const now = () => Math.floor(Date.now() / 1000);

export interface Grant {
  subject: string;
  expires: number;
  cookie?: string;
}

function signature(cfg: IngressConfig, label: string, payload: string) {
  return createHmac('sha256', cfg.signingSecret!)
    .update(
      `operator.ingress.v1\n${label}.${cfg.wildcardDomain.toLowerCase()}\n${payload}`,
    )
    .digest('base64url');
}

export function signedUrl(
  cfg: IngressConfig | undefined,
  label: string,
  subject: string,
) {
  if (!cfg?.enabled || !cfg.signingSecret) {
    throw new ConflictException('Signed ingress is disabled');
  }
  const expires = now() + (cfg.tokenTtlSeconds ?? 300);
  const payload = `${subject}.${expires}`;
  const token = `${payload}.${signature(cfg, label, payload)}`;
  return {
    url: `https://${label}.${cfg.wildcardDomain}/?${QUERY}=${token}`,
    expiresAt: new Date(expires * 1000).toISOString(),
  };
}

export function matchesRoute(grant: Grant, route: IngressEntry) {
  return (
    grant.subject === 'box-' + route.sandboxId ||
    (!!route.snapshotId && grant.subject === 'snap-' + route.snapshotId)
  );
}

/** Remove credentials before any forwarding. A query credential has priority
 * over an earlier session, even when malformed. Preserve unrelated raw queries. */
export function authorize(
  req: IncomingMessage,
  cfg: IngressConfig,
  label: string,
): Grant | null {
  const url = req.url ?? '/';
  if (!/^\/(?![\/\\])/.test(url)) return null;
  const index = url.indexOf('?');
  const tokens: string[] = [];
  if (index >= 0) {
    const rest = url
      .slice(index + 1)
      .split('&')
      .filter((pair) => {
        const value = new URLSearchParams(pair).get(QUERY);
        if (value === null) return true;
        tokens.push(value);
        return false;
      });
    req.url = url.slice(0, index) + (rest.length ? '?' + rest.join('&') : '');
  }

  const cookies: string[] = [];
  const keep = (req.headers.cookie ?? '')
    .split(';')
    .map((v) => v.trim())
    .filter((pair) => {
      if (!pair.startsWith(COOKIE + '=')) return !!pair;
      cookies.push(pair.slice(COOKIE.length + 1));
      return false;
    });
  if (keep.length) req.headers.cookie = keep.join('; ');
  else delete req.headers.cookie;
  if (tokens.length || cookies.length || req.headers.referer?.includes(QUERY)) {
    delete req.headers.referer;
  }
  if (!cfg.signingSecret) return null;

  if (tokens.length > 1 || (!tokens.length && cookies.length !== 1))
    return null;
  if (
    !tokens.length &&
    req.headers.origin &&
    req.headers.origin !==
      `https://${label}.${cfg.wildcardDomain.toLowerCase()}`
  )
    return null;
  const token = tokens[0] ?? cookies[0];
  const parts = /^((?:snap|box)-[\w-]{1,128})\.(\d{10})\.([\w-]{43})$/.exec(
    token,
  );
  if (!parts) return null;
  const [, subject, exp, mac] = parts;
  const expected = signature(cfg, label, subject + '.' + exp);
  if (!timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  const remaining = Number(exp) - now();
  if (remaining <= 0 || remaining > (cfg.tokenTtlSeconds ?? 300)) return null;
  return {
    subject,
    expires: Number(exp),
    ...(tokens.length && {
      cookie: `${COOKIE}=${token}; Max-Age=${remaining}; Path=/; HttpOnly; Secure; SameSite=Lax`,
    }),
  };
}
