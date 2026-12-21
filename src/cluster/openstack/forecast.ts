import { z } from 'zod';
import { add, Capacity, dimensions, empty, WorkerStatus } from '../placement';

export const forecastPolicy = z
  .object({
    mode: z.enum(['observe', 'proactive']).default('observe'),
    horizonSeconds: z.number().int().min(30).max(1800).default(180),
    historyWindows: z.number().int().min(2).max(20160).default(480),
    minWindows: z.number().int().min(2).max(20160).default(20),
    maxFreePercent: z.number().int().min(0).max(100).default(20),
    minProbabilityPercent: z.number().int().min(1).max(100).default(70),
  })
  .strict()
  .refine(
    (c) => c.minWindows <= c.historyWindows,
    'Insufficient history length',
  );

export type ForecastPolicy = z.infer<typeof forecastPolicy>;

// A bounded count of resources requested in complete, non-overlapping
// intervals. No tenant, object or sandbox identifiers. Start cold after
// a restart or an observation gap instead of treating downtime as zero load.
export class DemandForecast {
  private start = Date.now();
  private last = this.start;
  private history: Capacity[] = [];
  private current = empty();
  private lastRequest?: Capacity;
  constructor(private readonly policy: ForecastPolicy) {}

  private advance(now: number) {
    const ms = this.policy.horizonSeconds * 1000;
    if (now < this.last || now - this.last > ms) {
      this.history = [];
      this.lastRequest = undefined;
      this.current = empty();
      this.start = now;
    }
    this.last = now;
    if (now - this.start >= ms) {
      this.history.push(this.current);
      if (this.history.length > this.policy.historyWindows)
        this.history.shift();
      this.current = empty();
      this.start += ms;
    }
  }

  record(need: Capacity) {
    this.advance(Date.now());
    this.lastRequest = { ...need };
    add(this.current, need);
  }

  assess(inventory: WorkerStatus[]) {
    this.advance(Date.now());
    const available = empty(),
      total = empty();
    const online = inventory.filter((w) => !w.draining);
    for (const w of online) {
      add(total, w.capacity);
      for (const k of dimensions) {
        const left = Math.max(0, w.capacity[k] - w.used[k]);
        available[k] += k === 'diskMib' ? Math.min(w.freeDiskMib, left) : left;
      }
    }
    const p = this.policy;
    const free = online.length
      ? Math.min(...dimensions.map((k) => (100 * available[k]) / total[k]))
      : 0;
    // Replay demand against today's headroom. This assumes no releases
    // during the boot horizon. Exact fits and fragmentation stay in rank().
    const samples = this.history.length;
    const overflow = this.history.filter((h) =>
      dimensions.some((k) => h[k] > available[k]),
    );
    const probability = samples ? (100 * overflow.length) / samples : null;
    const reason = !online.length
      ? 'no-workers'
      : samples < p.minWindows
        ? 'learning'
        : free > p.maxFreePercent
          ? 'capacity-available'
          : probability === null || probability < p.minProbabilityPercent
            ? 'low-probability'
            : 'likely-overflow';
    return {
      ...p,
      samples,
      reason,
      available,
      lastRequest: this.lastRequest,
      freePercent: Number(free.toFixed(2)),
      probabilityPercent:
        probability === null ? null : Number(probability.toFixed(2)),
      recommend: reason === 'likely-overflow',
    };
  }
}
