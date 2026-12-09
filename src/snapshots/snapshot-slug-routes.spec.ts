import { ConflictException } from '@nestjs/common';
import { SnapshotsService } from './snapshots.service';

/**
 * The slug is the snapshot's address, but the live route belongs to whichever
 * sandbox is serving it. Changing the slug has to move that route too, or the
 * address keeps answering from a sandbox of the snapshot that gave it up.
 */
function makeService(doc: Record<string, any>, others: Record<string, any>[] = []) {
  const republishSnapshot = jest.fn(async () => 1);
  const snapshotRepo = {
    findBySubdomain: jest.fn(async (slug: string) =>
      [doc, ...others].find((s) => s.slug === slug) ?? null,
    ),
    updateById: jest.fn(async (_id: string, update: any) => {
      Object.assign(doc, update.$set ?? {});
      for (const k of Object.keys(update.$unset ?? {})) delete doc[k];
    }),
  };
  const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const service = Object.create(SnapshotsService.prototype) as SnapshotsService;
  Object.assign(service as any, {
    logger,
    snapshotRepo,
    ingressService: { isEnabled: () => true, republishSnapshot },
  });
  (service as any).findById = jest.fn(async () => ({ ...doc }));
  return { service, republishSnapshot, logger };
}

const base = () => ({ _id: 'd1', snapshotId: 'OLD', slug: 'cps-demo' });

describe('changing the slug of a snapshot', () => {
  it('moves the running sandboxes when the slug is released', async () => {
    const doc = base();
    const { service, republishSnapshot } = makeService(doc);

    await service.update('OLD', { slug: null }, {} as any);

    expect(doc.slug).toBeUndefined();
    expect(republishSnapshot).toHaveBeenCalledWith('OLD');
  });

  it('moves them when the slug is renamed', async () => {
    const doc = base();
    const { service, republishSnapshot } = makeService(doc);

    await service.update('OLD', { slug: 'cps-next' }, {} as any);

    expect(republishSnapshot).toHaveBeenCalledWith('OLD');
  });

  it('leaves the routes alone when the slug does not change', async () => {
    const { service, republishSnapshot } = makeService(base());

    await service.update('OLD', { slug: 'cps-demo' }, {} as any);
    await service.update('OLD', { startCommand: 'npm start' } as any, {} as any);

    expect(republishSnapshot).not.toHaveBeenCalled();
  });

  it('does not move anything when the slug is refused', async () => {
    const { service, republishSnapshot } = makeService(base(), [
      { snapshotId: 'OTHER', slug: 'taken' },
    ]);

    await expect(
      service.update('OLD', { slug: 'taken' }, {} as any),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(republishSnapshot).not.toHaveBeenCalled();
  });

  it('still saves the slug when the routes cannot be moved', async () => {
    const doc = base();
    const { service, republishSnapshot, logger } = makeService(doc);
    republishSnapshot.mockRejectedValueOnce(new Error('redis down'));

    await expect(
      service.update('OLD', { slug: null }, {} as any),
    ).resolves.toBeDefined();
    expect(doc.slug).toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });
});
