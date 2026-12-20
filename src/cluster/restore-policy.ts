import type { ControllerConfig } from './config';

// Only successful restores count. The cache key identifies exact content, base,
// snapshot and generation. No files or sandbox state live in this index.
export class RestoreDemand {
  private readonly recent = new Map<string, number>();

  lookupOnly(policy: ControllerConfig['restorePolicy'], key: string, now = Date.now()) {
    if (policy === 'direct') return true;
    if (policy !== 'adaptive') return false;
    return (this.recent.get(key) ?? 0) <= now;
  }

  record(key: string, now = Date.now()) {
    this.recent.delete(key);
    this.recent.set(key, now + 3600000);
    if (this.recent.size > 4096) this.recent.delete(this.recent.keys().next().value!);
  }
}

// Owned by a single authenticated connection. Don't carry samples across
// worker replacements or let a stale measurement prevent re-evaluation.
export class LaunchLatency {
  private mean = 0;
  private count = 0;
  private expires = 0;

  record(ms: number, now = Date.now()) {
    if (!Number.isFinite(ms) || ms < 0) return;
    if (now >= this.expires) this.count = 0;
    this.mean = this.count ? (3 * this.mean + ms) / 4 : ms;
    this.count++;
    this.expires = now + 300000;
  }

  estimate(now = Date.now()) {
    return this.count >= 3 && now < this.expires ? Math.round(this.mean) : undefined;
  }
}
