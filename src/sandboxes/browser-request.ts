import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

const session = z.string().regex(/^[a-f0-9]{24}$/);
const url = z
  .string()
  .max(4096)
  .url()
  .refine((value) => {
    const u = new URL(value);
    return (
      ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password
    );
  });
const ref = z.number().int().positive();
const num = (max: number) => z.number().int().nonnegative().max(max);
const args = {
  open: z
    .object({
      url: url.optional(),
      width: num(1920).min(320).optional(),
      height: num(1080).min(240).optional(),
    })
    .strict(),
  navigate: z.object({ url, waitForNetwork: z.boolean().optional() }).strict(),
  observe: z.object({}).strict(),
  frame: z.object({}).strict(),
  close: z.object({}).strict(),
  element: z.object({ ref }).strict(),
  upload: z.object({ ref, path: z.string().min(1).max(1024) }).strict(),
  action: z
    .object({
      type: z.enum(['click', 'type', 'press', 'scroll', 'wait']),
      ref: ref.optional(),
      x: num(1920).optional(),
      y: num(1080).optional(),
      text: z.string().max(4096).optional(),
      key: z.string().max(40).optional(),
      direction: z.enum(['up', 'down']).optional(),
      amount: num(10000).optional(),
      ms: num(10000).optional(),
      waitForNetwork: z.boolean().optional(),
    })
    .strict(),
};
export type BrowserRequest = {
  session: string;
  op: keyof typeof args;
  args: Record<string, unknown>;
};
export function browserRequest(value: unknown): BrowserRequest {
  const outer = z
    .object({
      session,
      op: z.enum([
        'open',
        'navigate',
        'observe',
        'frame',
        'close',
        'element',
        'upload',
        'action',
      ]),
      args: z.record(z.unknown()).default({}),
    })
    .strict()
    .safeParse(value);
  if (!outer.success) throw new BadRequestException('INVALID_BROWSER_REQUEST');
  const data = args[outer.data.op].safeParse(outer.data.args);
  if (!data.success) throw new BadRequestException('INVALID_BROWSER_ARGUMENTS');
  return { session: outer.data.session, op: outer.data.op, args: data.data };
}

const owner = z.string().regex(/^[a-f0-9]{64}$/);
const https = url.refine((u) => u.startsWith('https://'));
const key = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);
const cookie = z
  .object({
    id: z.string().regex(/^[a-f0-9]{64}$/),
    origin: https,
    name: z.string().max(512),
    expires: z.number(),
    iv: z.string().max(24),
    tag: z.string().max(32),
    data: z.string().max(32000),
  })
  .strict();
const encrypted = z.union([
  cookie,
  cookie
    .omit({ expires: true })
    .extend({
      type: z.literal('localStorage'),
      name: z.string().max(8 * 1024 * 1024),
      data: z.string().max(8 * 1024 * 1024),
    })
    .strict(),
]);
const controlArgs = {
  terminate: z.object({}).strict(),
  take_control: z.union([
    z.object({ owner, origin: https }).strict(),
    z.object({ owner, currentPage: z.literal(true) }).strict(),
  ]),
  private_frame: z.object({ owner }).strict(),
  private_action: z.discriminatedUnion('type', [
    z
      .object({
        owner,
        type: z.literal('fill'),
        field: z.string().uuid(),
        text: z.string().max(4096),
      })
      .strict(),
    z.object({ owner, type: z.literal('navigate'), url: https }).strict(),
    z
      .object({ owner, type: z.literal('click'), x: num(1920), y: num(1080) })
      .strict(),
    z
      .object({
        owner,
        type: z.literal('press'),
        key: z.enum([
          'Enter',
          'Tab',
          'Backspace',
          'Escape',
          'ArrowDown',
          'ArrowUp',
        ]),
      })
      .strict(),
    z
      .object({ owner, type: z.literal('type'), text: z.string().max(4096) })
      .strict(),
    z
      .object({
        owner,
        type: z.literal('scroll'),
        amount: z.number().int().min(-4000).max(4000),
      })
      .strict(),
  ]),
  release: z.object({ owner }).strict(),
  seal_site: z
    .object({ owner, key, includeLocalStorage: z.boolean().optional() })
    .strict(),
  seal_current_site: z
    .object({ origin: https, key, includeLocalStorage: z.boolean().optional() })
    .strict(),
  restore_profile: z
    .object({ key, records: z.array(encrypted).max(1000) })
    .strict(),
};
export type BrowserControlRequest = {
  session: string;
  op: keyof typeof controlArgs;
  args: Record<string, unknown>;
};
export function browserControlRequest(value: unknown): BrowserControlRequest {
  const v = z
    .object({
      session,
      op: z.enum([
        'terminate',
        'take_control',
        'private_frame',
        'private_action',
        'release',
        'seal_site',
        'seal_current_site',
        'restore_profile',
      ]),
      args: z.record(z.unknown()),
    })
    .strict()
    .safeParse(value);
  if (!v.success)
    throw new BadRequestException('INVALID_BROWSER_CONTROL_REQUEST');
  const result = controlArgs[v.data.op].safeParse(v.data.args);
  if (!result.success)
    throw new BadRequestException('INVALID_BROWSER_CONTROL_ARGUMENTS');
  return { session: v.data.session, op: v.data.op, args: result.data };
}

export function browserStreamRequest(value: unknown) {
  const parsed = z
    .object({
      session,
      op: z.literal('stream'),
      args: z
        .object({
          fps: z.number().int().min(1).max(10),
          owner: owner.optional(),
        })
        .strict(),
    })
    .strict()
    .safeParse(value);
  if (!parsed.success) throw new BadRequestException('INVALID_BROWSER_STREAM');
  return parsed.data;
}
export type BrowserStreamRequest = ReturnType<typeof browserStreamRequest>;
