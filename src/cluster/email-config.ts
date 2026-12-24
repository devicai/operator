import { z } from 'zod';

const address = z
  .string()
  .email()
  .max(254)
  .regex(/^[^\s\x00-\x1f<>;,]+$/);
const percent = z.number().finite().max(100);
export const workerEmail = z
  .object({
    from: address,
    to: z.array(address).min(1).max(32),
    smtp: z
      .object({
        host: z
          .string()
          .max(253)
          .regex(/^[A-Za-z0-9][A-Za-z0-9.-]*$/),
        port: z.number().int().min(1).max(65535),
        security: z.enum(['tls', 'starttls']),
        auth: z.boolean().default(true),
      })
      .strict(),
    started: z.boolean().default(true),
    stopped: z.boolean().default(true),
    capacity: z
      .object({
        thresholdPercent: percent.positive().default(80),
        rearmPercent: percent.nonnegative().optional(),
        sampleSeconds: z.number().int().min(1).max(300).default(5),
      })
      .strict()
      .refine(
        (c) =>
          c.rearmPercent === undefined || c.rearmPercent < c.thresholdPercent,
        'Capacity reset must be below the threshold',
      )
      .optional(),
  })
  .strict()
  .refine(
    (c) => c.started || c.stopped || c.capacity,
    'Enable at least one worker event',
  );
export type WorkerEmail = z.infer<typeof workerEmail>;
