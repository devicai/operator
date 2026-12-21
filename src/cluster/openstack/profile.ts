import { z } from 'zod';
import type { WorkerStatus } from '../placement';

// Only trusted, prepared worker images report host capabilities. The worker
// process separately reports its effective runtime and cache over mTLS.
export const hostProfile = z
  .object({
    kernel: z
      .string()
      .regex(/^\d{1,3}\.\d{1,3}\.\d{1,6}$/)
      .refine((release) => {
        const [major, minor] = release.split('.').map(Number);
        return major > 6 || (major === 6 && minor >= 8);
      }),
    driver: z.literal('overlay2'),
    runtime: z.literal('sysbox-runc'),
    idmappedOverlay: z.literal(true),
  })
  .strict();
export type HostProfile = z.infer<typeof hostProfile>;

// Never copy arbitrary provider or bootstrap diagnostics into status or logs.
const failure = z
  .object({
    error: z.enum([
      'kernel',
      'docker',
      'sysbox',
      'idmapped-overlay',
      'worker-config',
      'probe',
    ]),
  })
  .strict();

export function failureReason(report: unknown) {
  const result = failure.safeParse(report);
  return (
    'Worker profile rejected: ' +
    (result.success ? result.data.error : 'invalid or missing report')
  );
}

export function compatibleWorker(
  status: Pick<WorkerStatus, 'dockerRuntime' | 'cacheSlots'>,
) {
  return status.dockerRuntime === 'sysbox-runc' && (status.cacheSlots ?? 0) > 0;
}
