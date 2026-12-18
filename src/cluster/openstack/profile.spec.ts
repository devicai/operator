import { compatibleWorker, failureReason, hostProfile } from './profile';

const profile = {
  kernel: '6.8.0',
  driver: 'overlay2',
  runtime: 'sysbox-runc',
  idmappedOverlay: true,
};

it.each(['6.8.0', '6.10.1', '7.0.0'])(
  'accepts a verified profile on %s',
  (kernel) => {
    expect(hostProfile.parse({ ...profile, kernel }).kernel).toBe(kernel);
  },
);

it.each([
  { kernel: '5.15.0' },
  { kernel: '6.7.19' },
  { kernel: '6.8' },
  { kernel: '6.8.0-unsigned' },
  { kernel: '6.8.0', idmappedOverlay: false },
  { idmappedOverlay: 'true' },
  { runtime: 'runc' },
  { driver: 'overlayfs' },
  { unexpected: true },
])('rejects incompatible reports %j', (change) => {
  expect(hostProfile.safeParse({ ...profile, ...change }).success).toBe(false);
});

it('refuses missing evidence and exposes only known boot errors', () => {
  expect(hostProfile.safeParse(undefined).success).toBe(false);
  expect(failureReason({ error: 'kernel' })).toMatch(/kernel/);
  expect(failureReason({ error: 'arbitrary text' })).not.toMatch(/arbitrary/);
});

it('requires both the active runtime and the restore cache in worker heartbeats', () => {
  expect(compatibleWorker({})).toBe(false);
  expect(compatibleWorker({ dockerRuntime: 'runc', cacheSlots: 8 })).toBe(
    false,
  );
  expect(compatibleWorker({ dockerRuntime: 'sysbox-runc' })).toBe(false);
  expect(
    compatibleWorker({ dockerRuntime: 'sysbox-runc', cacheSlots: 8 }),
  ).toBe(true);
});
