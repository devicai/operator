import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { withCaptureFile, measureBlob } from './volume';
import { collect } from './wire';

describe('worker capture storage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-test-'));
  const file = join(dir, 'archive');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it('unlinks before the first byte and replays the measured file from offset zero', async () => {
    await withCaptureFile(file, async (sink, source) => {
      expect(existsSync(file)).toBe(false);
      const meter = measureBlob();
      await pipeline(Readable.from([Buffer.from('test')]), meter.stream, sink);
      expect(meter.result()).toEqual({
        size: 4,
        sha256:
          '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      });
      expect(await collect(source())).toBe('test');
    });
    expect(existsSync(file)).toBe(false);
  });
  it('leaves no path even when execution fails during capture', async () => {
    await expect(
      withCaptureFile(file, async (sink) => {
        await pipeline(Readable.from(['partial']), sink);
        expect(existsSync(file)).toBe(false);
        throw new Error('interrupted');
      }),
    ).rejects.toThrow('interrupted');
    expect(existsSync(file)).toBe(false);
  });
});
