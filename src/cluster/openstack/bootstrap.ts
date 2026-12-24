import { randomUUID, X509Certificate } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { digest } from './enrollment';
import type { OpenStackSettings } from './settings';

type Bootstrap = NonNullable<OpenStackSettings['bootstrap']>;
type Forward = NonNullable<Bootstrap['forward']>;
const ticketPath = '/run/operator-enroll.json';
const enroll = '/usr/local/sbin/operator-enroll';
const caPath = '/etc/operator/ca.pem';
const proof = (ticket: string) => digest('operator-forward-v1/' + ticket);

function template(b: Bootstrap) {
  return {
    runtime: {
      type: 'docker',
      docker: {
        runtime: 'sysbox-runc',
        allowHostPortPublishing: false,
        hardening: { sysboxApplicationMode: true },
        images: { allowlist: Object.keys(b.images), pinnedIds: b.images },
      },
    },
    mcp: { enabled: false },
    browser: b.browserImage ? { image: b.browserImage } : undefined,
    snapshots: {
      imageCache: { enabled: false, commitLive: false },
      prewarm: false,
      compression: 'gzip',
    },
    cluster: {
      role: 'worker',
      host: b.host,
      ca: '/app/ca.pem',
      key: '/app/worker.key',
      cert: '/app/worker.pem',
      volume: '/data',
      restoreCache: b.restoreCache,
      directS3: b.directS3,
    },
  };
}

function file(path: string, content: string, permissions = '0600') {
  return { path, content, permissions };
}

export function prepare(b: Bootstrap) {
  const ca = new X509Certificate(readFileSync(b.controllerCa));
  if (
    !ca.ca ||
    Date.parse(ca.validFrom) > Date.now() ||
    Date.parse(ca.validTo) <= Date.now()
  )
    throw Error('Invalid bootstrap CA');
  if (b.forward) {
    const dir = statSync(b.forward.directory);
    if (!dir.isDirectory() || (dir.mode & 0o077) !== 0)
      throw Error('Forward directory must be private');
  }
  // Serialize only the parsed certificate, even if the PEM file is a bundle.
  return [
    file(caPath, ca.toString()),
    file('/etc/operator/template.json', JSON.stringify(template(b))),
  ];
}

function access(f: Forward, secret: string) {
  const script = '/etc/operator/verify-forward';
  return {
    files: [
      file('/etc/operator/forward-proof', proof(digest(secret))),
      file(
        script,
        [
          '#!/bin/sh',
          'set -eu',
          'test -s /etc/operator/forward-proof',
          'test -s /etc/ssh/ssh_host_ed25519_key.pub',
          'test -s /var/lib/cloud/data/instance-id',
          "key=$(cut -d' ' -f2 /etc/ssh/ssh_host_ed25519_key.pub)",
          'echo "$(cat /etc/operator/forward-proof)/$(cat /var/lib/cloud/data/instance-id)/$key" | sha256sum',
        ].join('\n') + '\n',
        '0700',
      ),
    ],
    // No interactive session, agent, PTY, X11, or arbitrary remote listeners.
    ssh_authorized_keys: [
      [
        'from="' + f.source + '"',
        'restrict',
        'port-forwarding',
        'permitopen="127.0.0.1:1"',
        'permitlisten="127.0.0.1:9443"',
        'permitlisten="127.0.0.1:19444"',
        'command="sudo -n ' + script + '"',
      ].join(',') +
        ' ' +
        f.publicKey,
    ],
  };
}

export function userData(
  c: OpenStackSettings,
  worker: string,
  secret: string,
  prepared?: ReturnType<typeof prepare>,
) {
  const ticket = file(
    ticketPath,
    JSON.stringify({ worker, secret, url: c.enrollmentUrl }),
  );
  const forward = c.bootstrap?.forward && access(c.bootstrap.forward, secret);
  const data = Buffer.from(
    '#cloud-config\n' +
      JSON.stringify({
        write_files: [ticket, ...(prepared ?? []), ...(forward?.files ?? [])],
        ...(forward && {
          ssh_pwauth: false,
          ssh_authorized_keys: forward.ssh_authorized_keys,
        }),
        runcmd: [
          prepared
            ? ['/usr/bin/env', 'SSL_CERT_FILE=' + caPath, enroll, ticketPath]
            : [enroll, ticketPath],
        ],
      }),
  );
  if (data.length > 48 * 1024) throw Error('Oversized Nova user data');
  return data.toString('base64');
}

function manifest(f: Forward, id: string) {
  return join(f.directory, z.string().uuid().parse(id) + '.json');
}

// Only after Nova ownership and image checks. Keep this durable across
// controller restarts, including recovery of a worker with unfinished saves.
export async function publishForward(
  f: Forward,
  id: string,
  ticket: string,
  addresses: unknown,
) {
  const networks = z
    .record(z.array(z.object({ addr: z.string(), version: z.number() })))
    .parse(addresses);
  const candidates = networks[f.network]?.filter((a) => a.version === 4);
  if (
    candidates?.length !== 1 ||
    !ipaddr.IPv4.isValidFourPartDecimal(candidates[0].addr) ||
    ipaddr.parse(candidates[0].addr).range() !== 'unicast' ||
    !/^[a-f0-9]{64}$/.test(ticket)
  )
    throw Error('Expected one public worker address');
  const path = manifest(f, id);
  const tmp = path + '.' + randomUUID();
  try {
    await writeFile(
      tmp,
      JSON.stringify({ id, ip: candidates[0].addr, proof: proof(ticket) }),
      { flag: 'wx', mode: 0o600 },
    );
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function revokeForward(f: Forward, id: string) {
  await rm(manifest(f, id), { force: true });
}
