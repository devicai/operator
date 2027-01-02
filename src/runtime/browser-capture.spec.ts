import { Logger } from '@nestjs/common';
import {
  captureReport,
  DockerCapture,
  validCaptureIsolation,
} from './filesystem-capture';

const profile = '/run/devic-browser';
const info = {
  Config: {
    User: '1000:18080',
    Labels: {
      'devic-sandbox.browser': 'isolated-v1',
      'devic-sandbox.name': 'box',
      'devic-sandbox.managed': 'true',
    },
  },
  HostConfig: {
    Tmpfs: {
      [profile]:
        'rw,nosuid,nodev,noexec,size=128m,mode=0700,uid=18081,gid=18080',
    },
  },
  Mounts: [],
} as any;

it('requires both the browser identity and the private tmpfs', () => {
  expect(validCaptureIsolation(info, true)).toBe(true);
  expect(validCaptureIsolation(info, false)).toBe(false);
  expect(validCaptureIsolation({ ...info, HostConfig: {} }, true)).toBe(false);
  expect(
    validCaptureIsolation(
      { ...info, Config: { ...info.Config, User: '0' } },
      true,
    ),
  ).toBe(false);
  expect(
    validCaptureIsolation(
      { ...info, Mounts: [{ Type: 'bind', Destination: profile }] },
      true,
    ),
  ).toBe(false);
  expect(
    validCaptureIsolation(
      { ...info, Mounts: [{ Type: 'tmpfs', Destination: '/workspace' }] },
      true,
    ),
  ).toBe(false);
});

it.each(['../escape', 'a/b', '.', '..', 'a\n', 'x'.repeat(256)])(
  'rejects unsafe download metadata %j',
  (name) => {
    expect(
      captureReport.safeParse({
        changed: 1,
        excluded: 0,
        deletes: [],
        downloads: [name],
      }).success,
    ).toBe(false);
  },
);

it('does not expose daemon paths in browser capture errors', async () => {
  const logger = jest
    .spyOn(Logger, 'error')
    .mockImplementation(() => undefined);
  try {
    const capture = new DockerCapture({
      getContainer: () => ({
        inspect: async () => info,
        commit: async () => {
          throw Object.assign(Error('/private/path'), { code: 'ENOSPC' });
        },
      }),
    } as any);
    await expect(
      capture.capture(
        { container: 'box' },
        { browser: true, codec: 'gzip', cleanup: 'none' },
        'unused',
      ),
    ).rejects.toThrow(/^Browser capture failed \(ENOSPC\)$/);
    expect(JSON.stringify(logger.mock.calls)).not.toContain('/private/path');
  } finally {
    logger.mockRestore();
  }
});
