import { DemandForecast, forecastPolicy } from './forecast';
import { empty, WorkerStatus } from '../placement';

const need = { slots: 1, memoryMib: 1024, cpus: 1, diskMib: 512 };
const local = {
  capacity: { slots: 5, memoryMib: 5120, cpus: 5, diskMib: 2560 },
  used: { ...empty(), slots: 4 },
  freeDiskMib: 4096,
} as WorkerStatus;
const policy = forecastPolicy.parse({
  horizonSeconds: 30,
  historyWindows: 3,
  minWindows: 2,
  minProbabilityPercent: 50,
});
beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => jest.useRealTimers());

it('measures overflow only in complete windows and expires old observations', () => {
  const f = new DemandForecast(policy);
  expect(f.assess([local])).toMatchObject({
    reason: 'learning',
    mode: 'observe',
    probabilityPercent: null,
  });
  f.record(need);
  f.record(need);
  jest.advanceTimersByTime(30000);
  expect(f.assess([local])).toMatchObject({
    reason: 'learning',
    samples: 1,
    recommend: false,
  });
  f.record(need);
  jest.advanceTimersByTime(30000);
  expect(f.assess([local])).toMatchObject({
    samples: 2,
    probabilityPercent: 50,
    freePercent: 20,
    recommend: true,
  });
  expect(f.assess([{ ...local, used: empty() }])).toMatchObject({
    reason: 'capacity-available',
    recommend: false,
  });
  jest.advanceTimersByTime(30000);
  expect(f.assess([local])).toMatchObject({
    probabilityPercent: 33.33,
    recommend: false,
  });
  jest.advanceTimersByTime(30000);
  expect(f.assess([local])).toMatchObject({
    samples: 3,
    probabilityPercent: 0,
  });
});
it('accounts for physical disk, excludes draining workers, and restarts learning on a time gap', () => {
  const f = new DemandForecast(policy);
  for (let i = 0; i < 2; i++) {
    f.record(need);
    jest.advanceTimersByTime(30000);
  }
  expect(
    f.assess([
      { ...local, freeDiskMib: 256 },
      { ...local, draining: true },
    ]),
  ).toMatchObject({ freePercent: 10, recommend: true });
  expect(f.assess([])).toMatchObject({
    reason: 'no-workers',
    recommend: false,
  });
  jest.advanceTimersByTime(31000);
  expect(f.assess([local])).toMatchObject({ samples: 0, recommend: false });
});
it('requires valid bounded thresholds and complete history', () => {
  for (const p of [
    { mode: 'on' },
    { horizonSeconds: 0 },
    { minWindows: 4, historyWindows: 3 },
    { minProbabilityPercent: 0 },
    { maxFreePercent: 101 },
    { threshold: 99 },
  ])
    expect(forecastPolicy.safeParse(p).success).toBe(false);
});
