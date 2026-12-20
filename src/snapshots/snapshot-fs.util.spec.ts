import { diffManifests, parseManifest } from '../runtime/sysbox-diff.util';
import {
  archiveFileList,
  buildExcludeMatcher,
  partitionChanges,
  isSafeDeletePath,
  sh,
} from './snapshot-fs.util';

describe('buildExcludeMatcher', () => {
  it('always excludes pseudo / runtime filesystems and our temp files', () => {
    const ex = buildExcludeMatcher({ cleanup: 'none' });
    expect(ex('/proc/1/status')).toBe(true);
    expect(ex('/sys/kernel')).toBe(true);
    expect(ex('/dev/null')).toBe(true);
    expect(ex('/tmp/foo')).toBe(true);
    expect(ex('/run/lock')).toBe(true);
    expect(ex('/workspace/.devic-runtime-snapraw-abc.tar')).toBe(true);
  });

  it('preserves Docker network mounts and keeps user files with similar names', () => {
    const excluded = buildExcludeMatcher({ cleanup: 'none' });
    for (const name of ['hosts', 'hostname', 'resolv.conf']) {
      expect(excluded('/etc/' + name)).toBe(true);
      expect(isSafeDeletePath('/etc/./' + name)).toBe(false);
      expect(excluded('/workspace/etc/' + name)).toBe(false);
      expect(excluded('/etc/' + name + '.backup')).toBe(false);
    }
  });

  it('keeps real installed content under cleanup=none', () => {
    const ex = buildExcludeMatcher({ cleanup: 'none' });
    expect(ex('/usr/local/bin/cowsay')).toBe(false);
    expect(ex('/etc/profile')).toBe(false);
    expect(ex('/var/cache/apt/archives/x.deb')).toBe(false); // not excluded when none
    expect(ex('/workspace/app.js')).toBe(false);
  });

  it('conservative drops regenerable caches but keeps installed binaries', () => {
    const ex = buildExcludeMatcher({ cleanup: 'conservative' });
    expect(ex('/var/lib/apt/lists/deb.list')).toBe(true);
    expect(ex('/var/cache/apt/archives/x.deb')).toBe(true);
    expect(ex('/root/.npm/_cacache/index')).toBe(true);
    expect(ex('/root/.cache/pip/wheels/x')).toBe(true);
    expect(ex('/srv/app/__pycache__/m.pyc')).toBe(true);
    expect(ex('/workspace/node_modules/.cache/babel/x')).toBe(true);
    // still keeps the actually-installed software:
    expect(ex('/usr/local/bin/cowsay')).toBe(false);
    expect(ex('/usr/local/lib/node_modules/typescript/bin/tsc')).toBe(false);
    expect(ex('/home/user/project/file.txt')).toBe(false);
  });

  it('aggressive additionally drops logs/man/doc/locale', () => {
    const con = buildExcludeMatcher({ cleanup: 'conservative' });
    const agg = buildExcludeMatcher({ cleanup: 'aggressive' });
    expect(con('/var/log/apt/history.log')).toBe(false);
    expect(agg('/var/log/apt/history.log')).toBe(true);
    expect(agg('/usr/share/man/man1/ls.1')).toBe(true);
    expect(agg('/usr/share/doc/pkg/README')).toBe(true);
  });

  it('merges extra config patterns (abs prefix, segment, subpath)', () => {
    const ex = buildExcludeMatcher({
      cleanup: 'none',
      extra: ['/opt/scratch', '.cache', 'foo/bar'],
    });
    expect(ex('/opt/scratch/x')).toBe(true);
    expect(ex('/srv/.cache/y')).toBe(true); // segment
    expect(ex('/a/foo/bar/z')).toBe(true); // subpath
    expect(ex('/opt/keep/x')).toBe(false);
  });
});

describe('partitionChanges', () => {
  const keepAll = () => false;

  it('splits into present (A/C, relative) and deletes (D, absolute)', () => {
    const { present, deletes, excludedCount } = partitionChanges(
      [
        { path: '/usr/local/bin/cowsay', kind: 'A' },
        { path: '/etc/profile', kind: 'C' },
        { path: '/workspace/old.txt', kind: 'D' },
      ],
      keepAll,
    );
    expect(present).toEqual(['usr/local/bin/cowsay', 'etc/profile']);
    expect(deletes).toEqual(['/workspace/old.txt']);
    expect(excludedCount).toBe(0);
  });

  it('drops excluded paths from both present and deletes and counts them', () => {
    const isExcluded = buildExcludeMatcher({ cleanup: 'conservative' });
    const { present, deletes, excludedCount } = partitionChanges(
      [
        { path: '/usr/local/bin/cowsay', kind: 'A' },
        { path: '/var/cache/apt/x.deb', kind: 'A' },
        { path: '/var/lib/apt/lists/y', kind: 'D' },
      ],
      isExcluded,
    );
    expect(present).toEqual(['usr/local/bin/cowsay']);
    expect(deletes).toEqual([]);
    expect(excludedCount).toBe(2);
  });
});

describe('binary snapshot names', () => {
  it('preserves mixed filename encodings through JSON, filtering and tar input', () => {
    const bad = Buffer.from('work/na\xefve\\name', 'latin1');
    const utf8 = Buffer.from('work/naïve\\name');
    const records = [bad, utf8, Buffer.from('tmp/a\xff', 'latin1')].map((path) =>
      Buffer.concat([Buffer.from('/'), path, Buffer.from('\t3\0')]),
    );
    const changes = diffManifests(new Map(), parseManifest(Buffer.concat(records)));
    const part = partitionChanges(
      JSON.parse(JSON.stringify(changes)),
      buildExcludeMatcher({ cleanup: 'none' }),
    );
    expect(part.excludedCount).toBe(1);
    expect(archiveFileList(part.present)).toEqual(
      Buffer.concat([bad, Buffer.from('\n'), utf8, Buffer.from('\n')]),
    );
  });

  it('rejects an inconsistent name or a non-UTF-8 base deletion', () => {
    const pathBase64 = Buffer.from('/test\xff', 'latin1').toString('base64');
    expect(() => partitionChanges([
      { path: '/other', kind: 'A', pathBase64 },
    ], () => false)).toThrow('Inconsistent');
    expect(() => partitionChanges([
      { path: '/test\uFFFD', kind: 'D', pathBase64 },
    ], () => false)).toThrow('deletion');
  });

  it('keeps carriage returns in added and changed paths, including binary names', () => {
    const raw = Buffer.from('work/file\xff\r', 'latin1');
    const base = parseManifest(Buffer.from('/work/a\rb\t1\0'));
    const current = parseManifest(Buffer.concat([
      Buffer.from('/work/a\rb\t2\0/'), raw, Buffer.from('\t3\0'),
    ]));
    const { present } = partitionChanges(diffManifests(base, current), () => false);
    expect(archiveFileList(present)).toEqual(
      Buffer.concat([Buffer.from('work/a\rb\n'), raw, Buffer.from('\n')]),
    );
  });

  it('rejects CR in deletions, embedded NUL, traversal and CRLF', () => {
    for (const path of ['/work/x\0y', '/work/../x', '/work/x\r\ny']) {
      expect(() => partitionChanges([{ path, kind: 'A' }], () => false))
        .toThrow('manifest');
    }
    expect(() => partitionChanges([{ path: '/x\r', kind: 'D' }], () => false))
      .toThrow('manifest');
    expect(isSafeDeletePath('/x\r')).toBe(false);
  });

  it('does not split a filename at an embedded LF', () => {
    const snapshot = parseManifest(Buffer.from('/a\n/b\t4\0'));
    expect(snapshot.size).toBe(1);
    expect(() => partitionChanges(diffManifests(new Map(), snapshot), () => false))
      .toThrow('manifest');
  });
});

describe('isSafeDeletePath', () => {
  it('accepts concrete absolute paths', () => {
    expect(isSafeDeletePath('/workspace/old.txt')).toBe(true);
    expect(isSafeDeletePath('/usr/local/bin/x')).toBe(true);
  });
  it('rejects root, relative and traversal paths', () => {
    expect(isSafeDeletePath('/')).toBe(false);
    expect(isSafeDeletePath('relative/x')).toBe(false);
    expect(isSafeDeletePath('/a/../../etc')).toBe(false);
    expect(isSafeDeletePath('')).toBe(false);
    expect(isSafeDeletePath('/workspace/name\n/other')).toBe(false);
    expect(() => partitionChanges([{ path: '/bad\nname', kind: 'A' }], () => false)).toThrow('manifest');
  });
});

describe('sh', () => {
  it('single-quotes and escapes embedded single quotes', () => {
    expect(sh('/a/b')).toBe(`'/a/b'`);
    expect(sh("a'b")).toBe(`'a'\\''b'`);
  });
});
