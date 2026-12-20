import { IngressService } from './ingress.service';
import { LinkPolicyService, LinkTarget } from './link-policy.service';
import { RUNTIME_PROVIDER, RuntimeProvider } from '../runtime/runtime-provider.interface';
import { ingressPolicy } from '../config/traffic';
import { authorize, Grant, matchesRoute } from './signed-access';
import { isValidDnsLabel } from './subdomain.util';
import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import * as http from 'http';
import * as net from 'net';
import { Duplex } from 'stream';
import { CONFIG } from '../config/config.loader';
import { IngressConfig, ModuleConfig } from '../config/config.types';
import { SandboxRepository } from '../repositories/sandbox.repository';
import { SandboxStatus } from '../schemas/sandbox.schema';
import { IngressRegistry } from './ingress-registry';
import { SandboxWakeupService } from './sandbox-wakeup.service';
import {
  STATUS_PATH,
  disabledPage,
  errorPage,
  notFoundPage,
  waitingPage,
} from './wakeup-page';

/**
 * How long to wait to establish a TCP connection to an upstream, as opposed to
 * waiting for its response. Sandboxes are on the same host, so anything alive
 * accepts immediately.
 */
const CONNECT_TIMEOUT_MS = 2000;

/**
 * Whether an error means the upstream address answers to nothing — as opposed
 * to a service that is there but misbehaving, which is the upstream's own
 * problem and stays a 502.
 */
function isUnreachable(err: NodeJS.ErrnoException): boolean {
  return (
    err.code === 'ECONNREFUSED' ||
    err.code === 'EHOSTUNREACH' ||
    err.code === 'ENETUNREACH' ||
    err.code === 'ETIMEDOUT' ||
    err.code === 'EHOSTDOWN'
  );
}

/**
 * Embedded HTTP reverse proxy that routes requests to running sandboxes by
 * Host header. Listens on `ingress.proxyPort` (separate from the API server)
 * and only speaks plain HTTP — TLS termination is expected upstream.
 *
 * For each request:
 *   1. Parse the Host header.
 *   2. Strip the configured wildcard domain to obtain the subdomain label.
 *   3. Read `sandbox:ingress:<subdomain>` from Redis to get the upstream
 *      `host:port` (the runtime provider populated this on publish).
 *   4. Resolve the current link policy and authorize before forwarding,
 *      polling startup status, or waking a dormant snapshot.
 */
@Injectable()
export class IngressProxyServer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IngressProxyServer.name);
  private allowedClient: Awaited<ReturnType<typeof ingressPolicy>>;
  private server: http.Server | null = null;

  constructor(
    @Inject(CONFIG) private readonly config: ModuleConfig,
    private readonly registry: IngressRegistry,
    private readonly wakeup: SandboxWakeupService,
    private readonly policy: LinkPolicyService,
    private readonly ingress: IngressService,
    // Optional so the proxy still runs where no repository is wired; without it
    // a route is simply trusted, which is the conservative half of the choice.
    @Optional() private readonly sandboxRepo?: SandboxRepository,
    @Optional() @Inject(RUNTIME_PROVIDER) private readonly runtime?: RuntimeProvider,
  ) {}

  async onModuleInit(): Promise<void> {
    const cfg = this.config.ingress;
    if (!cfg?.enabled) return;

    this.allowedClient = await ingressPolicy(this.config.traffic);
    const resolved = this.resolved(cfg);
    const server = http.createServer((req, res) => {
      this.handleRequest(req, res, resolved).catch((err) => {
        this.logger.warn(
          `Unhandled proxy error for ${req.headers.host}: ${(err as Error).message}`,
        );
        if (!res.headersSent) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        }
        if (res.writable) res.end('Bad Gateway');
      });
    });

    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head, resolved).catch((err) => {
        this.logger.warn(
          `Upgrade failed for ${req.headers.host}: ${(err as Error).message}`,
        );
        try {
          socket.destroy();
        } catch {}
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(resolved.proxyPort, resolved.proxyHost, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    this.server = server;
    this.logger.log(
      `Public ingress proxy listening on http://${resolved.proxyHost}:${resolved.proxyPort} for *.${resolved.wildcardDomain}`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => {
      this.server!.close(() => resolve());
    });
    this.server = null;
  }

  // --- Internals --------------------------------------------------------

  private resolved(
    cfg: IngressConfig,
  ): Required<
    Pick<
      IngressConfig,
      | 'wildcardDomain'
      | 'proxyHost'
      | 'proxyPort'
      | 'upstreamTimeoutMs'
      | 'defaultUpstreamPort'
    >
  > {
    return {
      wildcardDomain: cfg.wildcardDomain,
      proxyHost: cfg.proxyHost ?? '0.0.0.0',
      proxyPort: cfg.proxyPort ?? 8080,
      upstreamTimeoutMs: cfg.upstreamTimeoutMs ?? 30000,
      defaultUpstreamPort: cfg.defaultUpstreamPort ?? 80,
    };
  }

  /** Pull the lowercase subdomain label out of a Host header. */
  private extractSubdomain(
    hostHeader: string | undefined,
    wildcardDomain: string,
  ): string | null {
    if (!hostHeader) return null;
    const host = hostHeader.split(':')[0]?.toLowerCase().trim();
    if (!host) return null;
    const suffix = `.${wildcardDomain.toLowerCase()}`;
    if (!host.endsWith(suffix)) return null;
    const label = host.slice(0, -suffix.length);
    if (!isValidDnsLabel(label)) return null;
    return label;
  }

  private async target(label: string): Promise<LinkTarget> {
    const cached = await this.registry.lookup(label);
    const target = await this.policy.resolve(label, cached);
    if (cached && target.stale) {
      // Only remove the stale route if it still belongs to the same sandbox.
      await this.registry.unpublish(label, cached.sandboxId);
    }
    return target;
  }

  private checkAccess(req: http.IncomingMessage, label: string, target: LinkTarget): Grant | false | undefined {
    // A cookie or old signed link can still arrive after a policy change.
    // Always consume Operator credentials, even when the new route is public.
    if (!/^\/(?![\/\\])/.test(req.url ?? '/')) return false;
    const client = this.allowedClient(
      req.socket.remoteAddress ?? '',
      req.headers['x-forwarded-for'] as string,
    );
    if (!client) return false;
    req.headers['x-forwarded-for'] = client;
    delete req.headers.forwarded;
    const grant = authorize(req, this.config.ingress!, label);
    delete req.headers['x-original-url'];
    delete req.headers['x-original-uri'];
    delete req.headers['x-forwarded-uri'];
    delete req.headers['x-rewrite-url'];
    if (target.access === 'public') return undefined;
    delete req.headers.referer;
    if (!grant) return false;
    const valid = target.entry
      ? matchesRoute(grant, target.entry)
      : (target.snapshotId && grant.subject === 'snap-' + target.snapshotId) ||
        (target.repairOwnerId && grant.subject === 'box-' + target.repairOwnerId);
    return valid ? grant : false;
  }

  /** Repair an evicted route only after authorization. Never turn a
   * session-specific grant or public override into a new snapshot start. */
  private async repair(label: string, target: LinkTarget, grant?: Grant) {
    if (!target.snapshotId || !target.repairOwnerId) return target;
    await this.ingress.republishSnapshot(target.snapshotId);
    const fresh = await this.target(label);
    if (
      !fresh.entry || fresh.entry.sandboxId !== target.repairOwnerId ||
      fresh.snapshotId !== target.snapshotId ||
      (fresh.access === 'signed' && (!grant || !matchesRoute(grant, fresh.entry)))
    ) return null;
    return fresh;
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    cfg: ReturnType<IngressProxyServer['resolved']>,
  ): Promise<void> {
    const subdomain = this.extractSubdomain(
      req.headers.host,
      cfg.wildcardDomain,
    );
    if (!subdomain) {
      this.sendHtml(req, res, 404, notFoundPage(), 'Sandbox not found');
      return;
    }

    const target = await this.target(subdomain);
    const grant = this.checkAccess(req, subdomain, target);
    if (grant === false) {
      res.writeHead(403, { 'Cache-Control': 'no-store' }).end('Forbidden');
      return;
    }
    if (grant) {
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'private, no-store');
      if (grant.cookie && (req.method === 'GET' || req.method === 'HEAD')) {
        // Keep the bearer out of the application, HTML, and subsequent requests.
        res
          .writeHead(303, { Location: req.url!, 'Set-Cookie': grant.cookie })
          .end();
        return;
      }
    }

    const route = await this.repair(subdomain, target, grant);
    if (!route) {
      res.writeHead(503, { 'Cache-Control': 'no-store', 'Retry-After': '1' }).end('Service unavailable');
      return;
    }

    // Reserved path: the waiting page polls it to learn when to reload. Served
    // before the upstream lookup so it keeps answering while nothing is
    // running — which is precisely when it is needed.
    if (this.isStatusRequest(req)) {
      await this.sendStatus(res, subdomain, grant);
      return;
    }

    const entry = route.entry;
    if (!entry) {
      await this.serveDormant(req, res, subdomain, grant);
      return;
    }
    const upstream = {
      host: entry.upstreamHost,
      port: entry.upstreamPort,
      sandboxId: entry.sandboxId,
    };

    const headers = { ...req.headers };
    delete headers['connection'];
    delete headers['keep-alive'];
    delete headers['transfer-encoding'];
    delete headers['upgrade'];
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    delete headers['te'];
    delete headers['trailer'];

    headers['x-forwarded-host'] = req.headers.host ?? '';
    headers['x-forwarded-proto'] =
      (req.headers['x-forwarded-proto'] as string | undefined) ?? 'http';
    headers['x-devic-sandbox-id'] = upstream.sandboxId;

    const tunnel = await this.runtime?.tunnel?.(
      upstream.host,
      upstream.port,
      upstream.sandboxId,
    );
    const proxyReq = http.request(
      {
        ...(tunnel && { createConnection: () => tunnel }),
        host: upstream.host,
        port: upstream.port,
        method: req.method,
        path: req.url,
        headers,
        timeout: cfg.upstreamTimeoutMs,
      },
      (proxyRes) => {
        if (grant) {
          proxyRes.headers['cache-control'] = 'private, no-store';
          proxyRes.headers['referrer-policy'] = 'no-referrer';
        }
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );

    // A separate, much shorter budget for reaching the upstream at all. The
    // request timeout covers a slow response, which is the upstream's business;
    // an upstream on the same host either accepts in milliseconds or is not
    // there. Without this, an address that no longer routes anywhere makes the
    // visitor wait the full request timeout for a 502.
    proxyReq.on('socket', (socket) => {
      if (!socket.connecting) return;
      const timer = setTimeout(() => {
        proxyReq.destroy(
          Object.assign(new Error('upstream connect timeout'), {
            code: 'ETIMEDOUT',
          }),
        );
      }, CONNECT_TIMEOUT_MS);
      socket.once('connect', () => clearTimeout(timer));
      socket.once('close', () => clearTimeout(timer));
    });

    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error('upstream timeout'));
    });
    proxyReq.on('error', (err) => {
      this.logger.debug(
        `Upstream error (${upstream.host}:${upstream.port}): ${err.message}`,
      );
      if (res.headersSent) {
        res.end();
        return;
      }

      // Nothing answered at the address. Either the sandbox behind it is gone
      // — a route that outlived what it pointed at — or it is alive and simply
      // has no service listening. Only the first is the route's fault.
      if (isUnreachable(err)) {
        void this.handleUnreachable(
          req,
          res,
          subdomain,
          upstream.sandboxId,
          grant,
        );
        return;
      }

      res.statusCode = 502;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Bad Gateway');
    });

    req.on('aborted', () => proxyReq.destroy());
    req.pipe(proxyReq);
  }

  /**
   * Decide what an unanswered upstream means, and act on it.
   *
   * A live sandbox with no service listening is the normal state right after a
   * restore — a snapshot restores files, not processes — and replacing it would
   * be the wrong move twice over: it abandons a sandbox someone may be working
   * in, and it leaves two linked sandboxes of the same snapshot racing to write
   * themselves back into it. So the route stands, and the visitor gets the
   * waiting page, which reloads the moment anything starts listening.
   *
   * A route pointing at a sandbox that is gone is the opposite: it is a claim
   * that stopped being true, and worse than no route at all, because a route
   * suppresses the wake-up that would replace it.
   */
  private async handleUnreachable(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    subdomain: string,
    sandboxId: string,
    grant?: Grant,
  ): Promise<void> {
    try {
      if (await this.isSandboxAlive(sandboxId)) {
        this.logger.debug(
          `${subdomain} → sandbox ${sandboxId} is running but nothing is listening`,
        );
        this.sendHtml(
          req,
          res,
          503,
          waitingPage({ timeoutSeconds: this.wakeup.timeoutSeconds }),
          'Sandbox is running but no service is listening',
        );
        return;
      }

      this.logger.warn(
        `Dropping route ${subdomain} → sandbox ${sandboxId}: upstream unreachable`,
      );
      await this.registry
        .unpublish(subdomain, sandboxId)
        .catch(() => undefined);
      await this.serveDormant(req, res, subdomain, grant);
    } catch (err) {
      this.logger.warn(
        `Could not serve ${subdomain} after an unreachable upstream: ${(err as Error).message}`,
      );
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Bad Gateway');
      }
    }
  }

  /**
   * Whether the sandbox a route names still exists and is running. Without a
   * repository (the proxy can run standalone) nothing is known, and the safe
   * answer is yes: keeping a route costs a waiting page, dropping one that was
   * fine costs a duplicate sandbox.
   */
  private async isSandboxAlive(sandboxId: string): Promise<boolean> {
    if (!this.sandboxRepo) return true;
    try {
      const doc = await this.sandboxRepo.findOne({ sandboxId } as any, {});
      return doc?.status === SandboxStatus.RUNNING;
    } catch {
      return true;
    }
  }

  /** Whether this request is the waiting page asking whether to reload. */
  private isStatusRequest(req: http.IncomingMessage): boolean {
    const path = (req.url ?? '').split('?')[0];
    return path === STATUS_PATH;
  }

  private async sendStatus(
    res: http.ServerResponse,
    subdomain: string,
    grant?: Grant,
  ): Promise<void> {
    const status = await this.wakeup
      .status(subdomain, grant)
      .catch(() => ({ state: 'starting' as const }));
    const body = JSON.stringify(status);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(body);
  }

  /**
   * Nothing is routing for this subdomain. Either a snapshot is behind it and
   * we wake it, or there is genuinely nothing here.
   */
  private async serveDormant(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    subdomain: string,
    grant?: Grant,
  ): Promise<void> {
    const outcome = await this.wakeup.wake(subdomain, grant).catch((err) => {
      this.logger.warn(
        `Wake-up failed for ${subdomain}: ${(err as Error).message}`,
      );
      return { kind: 'unknown' as const };
    });

    switch (outcome.kind) {
      case 'unknown':
        this.sendHtml(req, res, 404, notFoundPage(), 'Sandbox not found');
        return;

      case 'disabled':
        // 503 rather than 404: the sandbox exists and could serve this address,
        // it is just not allowed to start itself.
        this.sendHtml(req, res, 503, disabledPage(), 'Sandbox is stopped');
        return;

      case 'waking':
      case 'already-waking': {
        const state = await this.wakeup
          .status(subdomain, grant)
          .catch(() => ({ state: 'starting' as const }));
        if (state.state === 'ready') {
          // It came up between the lookup and now. Send the visitor round again
          // rather than making them watch a spinner for a live sandbox.
          res.statusCode = 307;
          res.setHeader('Location', req.url ?? '/');
          res.setHeader('Cache-Control', 'no-store');
          res.end();
          return;
        }
        if (state.state === 'error') {
          this.sendHtml(
            req,
            res,
            503,
            errorPage(state.message ?? ''),
            `Sandbox failed to start: ${state.message ?? ''}`,
          );
          return;
        }
        this.sendHtml(
          req,
          res,
          503,
          waitingPage({ timeoutSeconds: this.wakeup.timeoutSeconds }),
          'Sandbox is starting',
        );
        return;
      }
    }
  }

  /**
   * Serve a page to a browser, or a terse equivalent to anything else.
   *
   * A page load asks for far more than the document — assets, favicon, XHR — and
   * answering those with HTML would corrupt them. Only a request that says it
   * accepts HTML gets the page; everything else gets the status code and a
   * plain-text line, which is what the old behaviour always was.
   */
  private sendHtml(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    statusCode: number,
    html: string,
    plain: string,
  ): void {
    if (res.headersSent) return;
    res.statusCode = statusCode;
    res.setHeader('Cache-Control', 'no-store');
    if (statusCode === 503) res.setHeader('Retry-After', '5');

    const accept = String(req.headers['accept'] ?? '');
    if (!accept.includes('text/html')) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(plain);
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(html);
  }

  private async handleUpgrade(
    req: http.IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    cfg: ReturnType<IngressProxyServer['resolved']>,
  ): Promise<void> {
    const label = this.extractSubdomain(req.headers.host, cfg.wildcardDomain);
    const target = label ? await this.target(label) : undefined;
    const grant = label && target ? this.checkAccess(req, label, target) : false;
    if (
      !label ||
      grant === false ||
      req.headers.upgrade?.toLowerCase() !== 'websocket'
    ) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = target && (await this.repair(label, target, grant))?.entry;
    if (!upstream) {
      clientSocket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const tunnel = await this.runtime?.tunnel?.(
      upstream.upstreamHost,
      upstream.upstreamPort,
      upstream.sandboxId,
    );
    const upstreamSocket = tunnel ?? net.connect(upstream.upstreamPort, upstream.upstreamHost);
    const sendUpgrade = () => {
      const headerLines = [
        `${req.method} ${req.url} HTTP/${req.httpVersion}`,
        ...this.serializeHeaders(req.headers),
        '',
        '',
      ];
      upstreamSocket.write(headerLines.join('\r\n'));
      if (head && head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    };
    if (tunnel) sendUpgrade();
    else upstreamSocket.once('connect', sendUpgrade);

    const closeBoth = () => {
      try {
        upstreamSocket.destroy();
      } catch {}
      try {
        clientSocket.destroy();
      } catch {}
    };
    if (grant) {
      const expiry = setTimeout(
        closeBoth,
        Math.max(0, grant.expires * 1000 - Date.now()),
      );
      clientSocket.once('close', () => clearTimeout(expiry));
    }
    upstreamSocket.on('close', closeBoth);
    clientSocket.on('close', closeBoth);
    upstreamSocket.on('error', closeBoth);
    clientSocket.on('error', closeBoth);
  }

  private serializeHeaders(headers: http.IncomingHttpHeaders): string[] {
    const out: string[] = [];
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const v of value) out.push(`${key}: ${v}`);
      } else {
        out.push(`${key}: ${value}`);
      }
    }
    return out;
  }
}
