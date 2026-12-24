import { z } from 'zod';
const positive = z.number().int().positive().max(2147483647);
export const transferSettings = {
  directS3: z
    .object({
      // Exact bucket URL, optionally narrowed to an object prefix.
      baseUrl: z
        .string()
        .url()
        .refine((value) => {
          const u = new URL(value);
          return (
            u.protocol === 'https:' &&
            !u.username &&
            !u.password &&
            !u.search &&
            !u.hash &&
            u.pathname.endsWith('/')
          );
        }),
      maxMib: positive.max(1048576),
      maxExpandedMib: positive.max(1048576).default(16384),
    })
    .strict()
    .optional(),
  restoreCache: z
    .object({
      maxMib: positive,
      maxEntries: positive.max(256).default(16),
    })
    .strict()
    .optional(),
};
