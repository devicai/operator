import { execFile } from 'node:child_process';
import {
  createHash,
  createPublicKey,
  randomBytes,
  X509Certificate,
} from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { OpenStackSettings } from './settings';

export const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');

// Only a public key crosses the network. Generate the complete subject and
// extensions here, without trusting any SAN or key usage from the new host.
export async function issue(c: OpenStackSettings, id: string, pem: string) {
  if (
    !/^os-[a-f0-9]{24}$/.test(id) ||
    !pem.startsWith('-----BEGIN PUBLIC KEY-----')
  )
    throw Error('Invalid enrollment request');
  const key = createPublicKey(pem);
  if (
    key.asymmetricKeyType !== 'ec' ||
    key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  )
    throw Error('Invalid enrollment key');
  const dir = await mkdtemp(join(tmpdir(), 'operator-enroll-'));
  try {
    const pub = join(dir, 'public.pem'),
      ext = join(dir, 'extensions');
    await writeFile(pub, key.export({ type: 'spki', format: 'pem' }));
    await writeFile(
      ext,
      [
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature',
        'extendedKeyUsage=clientAuth',
        'subjectAltName=DNS:' + id,
      ].join('\n'),
    );
    const { stdout } = await promisify(execFile)(
      'openssl',
      [
        'x509',
        '-new',
        '-force_pubkey',
        pub,
        '-subj',
        '/CN=' + id,
        '-CA',
        c.issuerCert,
        '-CAkey',
        c.issuerKey,
        '-extfile',
        ext,
        '-set_serial',
        '0x' + randomBytes(16).toString('hex'),
        '-days',
        '30',
      ],
      { timeout: 5000 },
    );
    const cert = new X509Certificate(stdout);
    if (
      !cert.checkHost(id, { subject: 'never' }) ||
      !cert.publicKey.equals(key)
    )
      throw Error('Invalid worker certificate');
    return { certificate: stdout, fingerprint: cert.fingerprint256 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
