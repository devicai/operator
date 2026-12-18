import {
  buildManifestFindCommand,
  diffManifests,
  parseManifest,
} from './sysbox-diff.util';

describe('buildManifestFindCommand', () => {
  const cmd = buildManifestFindCommand();
  it('prunes pseudo and sysbox-volatile trees', () => {
    expect(cmd).toContain('-path /proc');
    expect(cmd).toContain('-path /var/lib/docker');
    expect(cmd).toContain('-prune');
  });
  it('emits path<TAB>size for files and symlinks', () => {
    expect(cmd).toContain('-type f -o -type l');
    expect(cmd).toContain('-printf "%p\\t%s\\0"');
  });
  it('drops stderr', () => {
    expect(cmd).toContain('2>/dev/null');
  });
});

describe('parseManifest', () => {
  it('parses NUL-terminated records and keeps tabs in filenames', () => {
    const m = parseManifest(Buffer.from('/a\t10\0/b/c\t0\0/weird\tname\t42\0'));
    expect(m.get('/a')).toBe(10);
    expect(m.get('/b/c')).toBe(0);
    expect(m.get('/weird\tname')).toBe(42);
    expect(m.size).toBe(3);
  });

  it('rejects truncated or malformed input instead of inventing deletes', () => {
    for (const bad of ['/bad\t5', 'name\0', '/bad\tNaN\0']) {
      expect(() => parseManifest(Buffer.from(bad))).toThrow('manifest');
    }
  });

  it('compares by bytes even when two names render identically', () => {
    const first = Buffer.from('/one\xfe\t1\0', 'latin1');
    const second = Buffer.from('/one\xff\t1\0', 'latin1');
    const sameText = Buffer.from('/one\uFFFD\t1\0');
    const current = parseManifest(Buffer.concat([first, second, sameText]));
    expect(current.size).toBe(3);
    const changes = diffManifests(parseManifest(first), current);
    expect(changes).toEqual([
      { path: '/one\uFFFD', kind: 'A', pathBase64: second.subarray(0, 5).toString('base64') },
      { path: '/one\uFFFD', kind: 'A' },
    ]);
  });

  it('keeps regular Unicode paths in the original wire format', () => {
    const current = parseManifest(Buffer.from('/Málaga/📁\t10\0'));
    expect(diffManifests(new Map(), current)).toEqual([
      { path: '/Málaga/📁', kind: 'A' },
    ]);
  });
});

describe('diffManifests', () => {
  it('detects added, deleted and size-changed paths', () => {
    const base = new Map<string, number>([
      ['/usr/bin/node', 1000],
      ['/etc/hosts', 50],
      ['/etc/debian_version', 5],
    ]);
    const current = new Map<string, number>([
      ['/usr/bin/node', 1000], // unchanged
      ['/etc/hosts', 80], // size changed
      ['/usr/local/bin/snaptool', 30], // added
      // /etc/debian_version removed
    ]);
    const changes = diffManifests(base, current);
    const byPath = Object.fromEntries(changes.map((c) => [c.path, c.kind]));
    expect(byPath['/usr/local/bin/snaptool']).toBe('A');
    expect(byPath['/etc/hosts']).toBe('C');
    expect(byPath['/etc/debian_version']).toBe('D');
    expect(byPath['/usr/bin/node']).toBeUndefined(); // unchanged → omitted
    expect(changes).toHaveLength(3);
  });

  it('returns nothing for identical manifests (zero sysbox-injection noise)', () => {
    const m = new Map<string, number>([
      ['/usr/lib/a', 1],
      ['/usr/lib/b', 2],
    ]);
    expect(diffManifests(new Map(m), new Map(m))).toEqual([]);
  });
});
