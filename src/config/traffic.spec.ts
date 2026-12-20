import { ingressPolicy, resolveRules, validateTraffic } from './traffic';

describe('traffic configuration', () => {
  it('denies an empty list, normalizes mapped peers and ignores untrusted forwarding', async () => {
    expect((await ingressPolicy({ ingress: [] }))('127.0.0.1')).toBeNull();
    const allow = await ingressPolicy({
      ingress: ['192.0.2.0/24', '2001:db8::1'],
    });
    expect(allow('::ffff:192.0.2.44')).toBeTruthy();
    expect(allow('2001:db8::1')).toBeTruthy();
    expect(allow('198.51.100.2', '192.0.2.1')).toBeNull();
  });
  it('stops at the first untrusted peer and fails closed on malformed chains', async () => {
    const allow = await ingressPolicy({
      ingress: ['192.0.2.1'],
      trustedProxies: ['10.0.0.0/8'],
    });
    expect(allow('10.0.0.1', '192.0.2.1, 10.1.1.1')).toBe('192.0.2.1');
    expect(allow('10.0.0.1', '192.0.2.1, 198.51.100.1')).toBeNull();
    expect(allow('10.0.0.1', '192.0.2.1, bogus')).toBeNull();
    expect(allow('10.0.0.1')).toBeNull();
  });
  it('resolves operator supplied ingress names and requires explicit private egress IPs', async () => {
    expect(
      (await ingressPolicy({ ingress: ['localhost'] }))('127.0.0.1'),
    ).toBeTruthy();
    await expect(resolveRules(['localhost'], true)).rejects.toThrow(
      'explicit IP',
    );
    expect((await resolveRules(['192.0.2.1'], true)).addresses).toEqual([
      '192.0.2.1',
    ]);
  });
  it.each([
    '0.0.0.0/33',
    '*.example.com',
    'https://example.com',
    '::1',
    '--bad',
    'a/b',
    '1.2.3.4/0/1',
  ])('rejects invalid IPv4 egress entry %s', (rule) => {
    expect(() => validateTraffic({ egress: [rule] })).toThrow();
  });
});
