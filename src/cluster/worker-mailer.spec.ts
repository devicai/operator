import { workerEmail } from './email-config';
import { pressure, smtpTransport } from './worker-mailer';
import { dimensions, empty } from './placement';
import { validateCluster } from './config';
import type { ModuleConfig } from '../config/config.types';

const input = {
  from: 'operator@example.org',
  to: ['ops@example.org'],
  smtp: { host: 'smtp.example.org', port: 587, security: 'starttls' },
  capacity: {},
};
const cfg = workerEmail.parse(input);

it('allows email only on the controller and rejects insecure or invalid policies', () => {
  for (const role of ['worker', 'standalone']) {
    expect(() =>
      validateCluster({
        cluster: { role, email: input },
      } as unknown as ModuleConfig),
    ).toThrow();
  }
  for (const bad of [
    { to: [] },
    { from: 'a@example.org\r\nBcc: other@example.org' },
    { smtp: { ...input.smtp, security: 'plain' } },
    { smtp: { ...input.smtp, password: 'no' } },
    { capacity: { thresholdPercent: 0 } },
    { capacity: { thresholdPercent: 101 } },
    { capacity: { thresholdPercent: 50, rearmPercent: 50 } },
    { capacity: { sampleSeconds: 0 } },
    { started: false, stopped: false, capacity: undefined },
  ])
    expect(workerEmail.safeParse({ ...input, ...bad }).success).toBe(false);
  expect(() => smtpTransport(cfg, {})).toThrow('OPERATOR_SMTP_USER');
  expect(workerEmail.parse(input)).toMatchObject({
    started: true,
    stopped: true,
    capacity: { thresholdPercent: 80 },
  });
});
it.each(dimensions)(
  'handles the threshold, hysteresis and reset for %s',
  (key) => {
    const capacity = { slots: 10, memoryMib: 10, cpus: 10, diskMib: 10 };
    const read = (n: number) =>
      pressure({ capacity, used: { ...empty(), [key]: n } }, cfg.capacity!);
    expect(read(8)?.raised).toBe(true);
    expect(read(10)?.detail).toContain(key + ' 10/10');
    expect(read(7.7)).toBeUndefined();
    expect(read(7.5)?.raised).toBe(false);
    expect(read(NaN)).toBeUndefined();
  },
);
