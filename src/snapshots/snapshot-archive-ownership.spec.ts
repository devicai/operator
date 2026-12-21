import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SnapshotsService } from './snapshots.service';

describe('archive ownership on restore', () => {
  const hardened = 'CapEff:\t0000000000000000\nNoNewPrivs:\t1\n';
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'restore-owner-'));
    writeFileSync(join(dir, 'id'), '#!/bin/sh\necho "$TEST_UID"\n', {
      mode: 0o700,
    });
    writeFileSync(
      join(dir, 'tar'),
      `#!/bin/sh
if [ "$1" = --version ]; then echo "$VERSION"; exit 0; fi
printf '%s\\n' "$@"
exit "$RESULT"
`,
      { mode: 0o700 },
    );
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function run({
    status = hardened,
    uid = '0',
    version = 'GNU tar',
    flags = '-xzpf',
    archive = '-',
    result = 0,
  } = {}) {
    if (status) writeFileSync(join(dir, 'status'), status);
    const command = SnapshotsService.prototype['extractCommand'](
      archive,
      flags === '-xzf' ? dir : '/',
      flags,
    );
    return spawnSync(
      '/bin/sh',
      ['-c', command.replaceAll('/proc/self/status', '"$STATUS_FILE"')],
      {
        encoding: 'utf8',
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          STATUS_FILE: join(dir, 'status'),
          TEST_UID: uid,
          VERSION: version,
          RESULT: String(result),
        },
      },
    );
  }

  it.each(['-xzpf', '-xpf', '-xzf'])('preserves %s and exclusions', (flags) => {
    const { status, stdout } = run({ flags });
    expect(status).toBe(0);
    expect(stdout).toContain(`${flags}\n-\n--no-same-owner\n`);
    expect(stdout).toContain('--anchored');
    if (flags === '-xzf') expect(stdout).not.toContain('--exclude=');
    else expect(stdout).toContain('--exclude=./etc/hosts');
  });

  it('handles a staged archive with spaces', () => {
    const { stdout } = run({ archive: '/tmp/a b.tar.gz' });
    expect(stdout).toContain('/tmp/a b.tar.gz\n--no-same-owner');
  });

  it.each([
    { status: hardened.replace('0000\n', '0001\n') },
    { status: hardened.replace('1\n', '0\n') },
    { status: 'NoNewPrivs:\t1\n' },
    { status: '' },
    { version: 'BusyBox' },
    { uid: '1000', archive: '/tmp/a.tar.gz' },
  ])('keeps the previous ownership behavior for %j', (profile) => {
    const { stdout, status } = run(profile);
    expect(status).toBe(0);
    expect(stdout).toContain('-xzpf');
    expect(stdout).not.toContain('--no-same-owner');
  });

  it('retains the non-root stream guard and propagates tar errors', () => {
    expect(run({ uid: '1000' }).status).toBe(67);
    expect(run({ result: 2 }).status).toBe(2);
  });
});
