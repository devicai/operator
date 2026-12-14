import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import * as ip from 'ipaddr.js';
import { isValidDnsLabel } from '../ingress/subdomain.util';

export interface TrafficConfig {
  /** Absent means unrestricted, [] means deny all. */
  ingress?: string[];
  /** IPs or CIDRs of reverse proxies that append the real peer to XFF. */
  trustedProxies?: string[];
  /** Applied to all networked Docker sandboxes, including restores. */
  egress?: string[];
  firewallImage?: string;
}

export function validateTraffic(config: TrafficConfig) {
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    Object.keys(config).some(
      (k) =>
        !['ingress', 'egress', 'trustedProxies', 'firewallImage'].includes(k),
    )
  ) {
    throw new Error('Invalid traffic configuration');
  }
  for (const key of ['ingress', 'trustedProxies', 'egress'] as const) {
    const list = config[key];
    if (list === undefined) continue;
    if (!Array.isArray(list))
      throw new Error(`traffic.${key} must be an array`);
    for (const entry of list) {
      if (typeof entry === 'string') {
        const [addr] = entry.split('/');
        const family = isIP(addr);
        if (family === 6 && ip.IPv6.parse(addr).isIPv4MappedAddress())
          throw new Error('Use plain IPv4 rules');
        if (
          family &&
          !entry.includes('%') &&
          (key !== 'egress' || family === 4) &&
          (addr === entry || (/^.+\/\d+$/.test(entry) && ip.isValidCIDR(entry)))
        )
          continue;
        if (
          key !== 'trustedProxies' &&
          entry.length <= 253 &&
          /[a-z]/i.test(entry) &&
          !ip.isValid(entry) &&
          entry.toLowerCase().split('.').every(isValidDnsLabel)
        )
          continue;
      }
      throw new Error(`Invalid traffic.${key} entry`);
    }
  }
}

/** Resolve only operator-supplied names, never request data. Pin the answers
 * for the lifetime of the proxy (ingress) or network namespace (egress). */
export async function resolveRules(list: string[], outbound = false) {
  const addresses = new Set<string>();
  const extraHosts: string[] = [];
  for (const entry of list) {
    if (isIP(entry.split('/')[0])) {
      addresses.add(entry);
      continue;
    }
    const records = await lookup(entry, {
      all: true,
      family: outbound ? 4 : 0,
    });
    if (!records.length) throw new Error('Empty traffic DNS response');
    for (const { address } of records) {
      if (
        outbound &&
        (isIP(address) !== 4 || ip.process(address).range() !== 'unicast')
      ) {
        throw new Error(
          'Use an explicit IP for non-public egress destinations',
        );
      }
      addresses.add(address);
      if (outbound) extraHosts.push(`${entry}:${address}`);
    }
  }
  return { addresses: [...addresses], extraHosts };
}

function matches(peer: string, rules: string[]) {
  if (!isIP(peer)) return false;
  const client = ip.process(peer);
  return rules.some((entry) => {
    const [addr, bits] = entry.split('/');
    const network = ip.process(addr);
    return (
      client.kind() === network.kind() &&
      client.match(
        network,
        bits === undefined ? network.toByteArray().length * 8 : Number(bits),
      )
    );
  });
}

export function clientAddress(
  peer: string,
  forwarded: string | undefined,
  trusted: string[],
) {
  if (!matches(peer, trusted)) return peer;
  for (const value of (forwarded ?? '').split(',').reverse()) {
    if (!matches(peer, trusted)) break;
    peer = value.trim();
    if (!isIP(peer)) return '';
  }
  return peer;
}

export async function ingressPolicy(config: TrafficConfig = {}) {
  const rules =
    config.ingress && (await resolveRules(config.ingress)).addresses;
  return (peer: string, forwarded?: string) => {
    const client = clientAddress(peer, forwarded, config.trustedProxies ?? []);
    return client && (!rules || matches(client, rules)) ? client : null;
  };
}
