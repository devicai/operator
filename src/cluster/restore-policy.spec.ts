import { LaunchLatency, RestoreDemand } from './restore-policy';

describe('on-demand restore policy', () => {
  it('only admits a previously restored generation and ages out demand', () => {
    const demand = new RestoreDemand();
    expect(demand.lookupOnly(undefined, 'v1')).toBe(false);
    expect(demand.lookupOnly('always', 'v1')).toBe(false);
    expect(demand.lookupOnly('adaptive', 'v1', 10)).toBe(true);
    demand.record('v1', 10);
    expect(demand.lookupOnly('direct', 'v1')).toBe(true);
    expect(demand.lookupOnly('adaptive', 'v1', 15)).toBe(false);
    expect(demand.lookupOnly('adaptive', 'v2', 15)).toBe(true);
    expect(demand.lookupOnly('adaptive', 'v1', 3600010)).toBe(true);
  });

  it('bounds generation history and refreshes the most recent entry', () => {
    const demand = new RestoreDemand();
    for (let i = 0; i < 4096; i++) demand.record(String(i));
    demand.record('0');
    demand.record('new');
    expect(demand.lookupOnly('adaptive', '0')).toBe(false);
    expect(demand.lookupOnly('adaptive', '1')).toBe(true);
  });

  it('uses recent successful launches only and expires the estimate', () => {
    const latency = new LaunchLatency();
    latency.record(200, 1);
    latency.record(200, 2);
    latency.record(NaN, 3);
    expect(latency.estimate(4)).toBeUndefined();
    latency.record(400, 5);
    expect(latency.estimate(6)).toBe(250);
    expect(latency.estimate(300005)).toBeUndefined();
    latency.record(350, 300006);
    expect(latency.estimate(300007)).toBeUndefined();
  });
});
