import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { DockerCapture } from './filesystem-capture';

jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  spawn: jest.fn(() => {
    const stdin = new PassThrough();
    const proc = Object.assign(new EventEmitter(), {
      stdin,
      stdout: Readable.from([Buffer.from('index')]),
      kill: jest.fn(),
    });
    stdin.on('finish', () => proc.emit('exit', 0));
    return proc;
  }),
}));

function fixture() {
  let active = 0;
  let peak = 0;
  const image = { Id: 'image1', RootFS: { Layers: ['layer'] }, Config: { Volumes: {} } };
  const createContainer = jest.fn(async ({ Image }: { Image: string }) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    return {
      inspect: async () => ({ State: { Status: 'created' }, Image, Mounts: [] }),
      export: async () => Readable.from([]),
      remove: async () => { active--; },
    };
  });
  const capture = new DockerCapture({
    getImage: () => ({ inspect: async () => image }),
    createContainer,
  } as any);
  const warm = (extra?: string[]) =>
    capture.warmBrowser('browser:local', { cleanup: 'conservative', extra });
  return { warm, createContainer, image, peak: () => peak };
}

it('shares a warm index across callers and serializes different exports', async () => {
  const { warm, createContainer, image, peak } = fixture();
  await Promise.all([warm(), warm(), warm(['/var/tmp/qa'])]);
  expect(createContainer).toHaveBeenCalledTimes(2);
  expect(peak()).toBe(1);
  image.Id = 'image2';
  await warm();
  expect(createContainer.mock.calls.map(([c]) => c.Image)).toEqual([
    'image1', 'image1', 'image2',
  ]);
});

it('does not cache failed exports or accept bases with volumes', async () => {
  const { warm, createContainer, image } = fixture();
  image.Config.Volumes = { '/data': {} };
  await expect(warm()).rejects.toThrow('Unsupported browser base');
  expect(createContainer).not.toHaveBeenCalled();
  image.Config.Volumes = {};
  createContainer.mockRejectedValueOnce(Error('offline'));
  await expect(warm()).rejects.toThrow('offline');
  await warm();
  await warm();
  expect(createContainer).toHaveBeenCalledTimes(2);
});

it('does not let a failed export block a concurrent retry', async () => {
  const { warm, createContainer, peak } = fixture();
  createContainer.mockRejectedValueOnce(Error('busy'));
  const [first, retry] = await Promise.allSettled([warm(), warm()]);
  expect(first.status).toBe('rejected');
  expect(retry.status).toBe('fulfilled');
  await warm();
  expect(createContainer).toHaveBeenCalledTimes(2);
  expect(peak()).toBe(1);
});
