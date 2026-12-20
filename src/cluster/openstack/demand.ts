import { setTimeout as sleep } from 'node:timers/promises';
import type { Request } from 'express';

import { ServiceUnavailableException } from '@nestjs/common';
import type { Capacity } from '../placement';

export class CapacityPending extends ServiceUnavailableException {
  constructor() {
    super({
      statusCode: 503,
      code: 'WORKER_CAPACITY_PENDING',
      message: 'Waiting for worker capacity. Retry the request.',
      retryAfterSeconds: 5,
    });
  }
}
export type RequestCapacity = (need: Capacity) => boolean;

let waiting = 0;

// Prefer: wait=N lets the caller opt in to a bounded wait. Only retry
// admission failures before a document or reservation has been created.
// Re-enter the service so ownership, quotas, TTL and snapshot generations
// are checked again. Never enqueue work on behalf of a disconnected client.
export async function withCapacityWait<T>(req: Request, run: () => Promise<T>) {
  const match = /(?:^|,)\s*wait=(\d{1,4})\s*(?:,|$)/i.exec(
    String(req.headers?.prefer ?? ''),
  );
  const deadline = Date.now() + Math.min(Number(match?.[1] ?? 0), 600) * 1000;
  let queued = false;
  try {
    for (;;) {
      try {
        return await run();
      } catch (error) {
        if (!(error instanceof CapacityPending)) throw error;
        if (deadline <= Date.now() || (!queued && waiting >= 128)) {
          req.res?.setHeader('Retry-After', '5');
          throw error;
        }
        if (!queued) {
          queued = true;
          waiting++;
        }
        await sleep(Math.min(2000, deadline - Date.now()));
        if (req.res?.destroyed || req.socket?.destroyed) throw error;
      }
    }
  } finally {
    if (queued) waiting--;
  }
}
