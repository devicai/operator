import type { ControllerConfig, WorkerConfig } from './config';

export type Capacity = WorkerConfig['capacity'];
export interface WorkerStatus {
  captureVersion?: number;
  filesystemCaptureVersion?: number;
  restoreVersion?: number;
  directS3Version?: number;
  parallelS3Version?: number;
  // Computed by the controller, never accepted from a heartbeat.
  launchMs?: number;
  dockerRuntime?: 'sysbox-runc' | 'runc';
  cacheKeys?: string[];
  // Older workers can restore on demand but cannot stage an image alone.
  cacheSlots?: number;
  incarnation: string;
  id: string;
  pool: string;
  platform: string;
  volume: string;
  draining: boolean;
  capacity: Capacity;
  used: Capacity;
  freeDiskMib: number;
}
export interface Pin {
  workerId: string;
  volume: string;
}
export type Allocation = Pin & { name: string };
export const dimensions = ['slots', 'memoryMib', 'cpus', 'diskMib'] as const;
export const empty = (): Capacity => ({
  slots: 0,
  memoryMib: 0,
  cpus: 0,
  diskMib: 0,
});
export function add(target: Capacity, inc: Capacity) {
  for (const key of dimensions) target[key] += inc[key];
  return target;
}
export function fits(w: WorkerStatus, need: Capacity) {
  return (
    !w.draining &&
    w.freeDiskMib >= need.diskMib &&
    dimensions.every(
      (k) =>
        Number.isSafeInteger(need[k]) &&
        need[k] > 0 &&
        w.used[k] + need[k] <= w.capacity[k],
    )
  );
}
export function rank(
  c: ControllerConfig,
  workers: WorkerStatus[],
  need: Capacity,
  pin?: Pin,
  key?: string,
) {
  // The preferred tier wins only among compatible, eligible placements.
  const preferred = (w: WorkerStatus) => Number(!!c.preferredWorkers?.includes(w.id));
  const score = (w: WorkerStatus) =>
    Math.max(...dimensions.map((k) => (w.used[k] + need[k]) / w.capacity[k]));
  const warm = (w: WorkerStatus) =>
    Number(!!key && !!w.cacheKeys?.includes(key));
  // Give unmeasured peers an opportunity only after locality and load tie.
  const latency = (w: WorkerStatus) =>
    c.preferLowLatency && key ? (w.launchMs ?? -1) : 0;
  return workers
    .filter(
      (w) =>
        w.platform === c.platform &&
        w.pool === c.pool &&
        c.workers.includes(w.id) &&
        fits(w, need) &&
        (!pin || (pin.workerId === w.id && pin.volume === w.volume)),
    )
    .sort(
      (a, b) =>
        preferred(b) - preferred(a) ||
        warm(b) - warm(a) ||
        score(a) - score(b) ||
        latency(a) - latency(b) ||
        a.id.localeCompare(b.id),
    )[0];
}
export function workerName(w: Pin, id: string) {
  return 'opw-' + w.workerId + '.' + w.volume + '.' + id;
}
export function placement(name: string): Pin {
  const m = /^opw-([a-z][a-z0-9-]{0,30})\.([a-f0-9]{32})\.([\w-]{12})$/.exec(
    name,
  );
  if (!m) throw new Error('Invalid worker allocation');
  return { workerId: m[1], volume: m[2] };
}
