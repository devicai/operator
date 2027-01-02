import { SnapshotJournal, PendingSave } from './snapshot-journal';

const artifact = { key: 'v2', size: 20, sha256: 'a'.repeat(64) };
const previous = { ...artifact, key: 'v1' };
const pending: PendingSave = {
  id: 'attempt',
  base: 1,
  artifact,
  owner: 'writer',
  sandbox: 'writer',
  creating: false,
  path: 'snap.gz',
};
const doc = {
  snapshotId: 'snapshot',
  persistVersion: 1,
  remoteArtifact: previous,
  verifiedRestoreVersion: 1,
  metadata: { deletes: ['/removed'] },
} as any;
function setup() {
  const repo = {
    updateOne: jest.fn(),
    findOne: jest.fn(),
    journalEntries: jest.fn(),
  };
  return { repo, journal: new SnapshotJournal(repo as any) };
}
it('guards the final pointer, backup and version in a single update', async () => {
  const { repo, journal } = setup();
  repo.updateOne.mockResolvedValue({});
  await journal.commit(doc, pending);
  const [filter, update] = repo.updateOne.mock.calls[0];
  expect(filter).toMatchObject({
    snapshotId: doc.snapshotId,
    saveId: pending.id,
    ownerSandboxId: 'writer',
    savingSandboxId: 'writer',
    persistVersion: 1,
    'pendingSave.artifact.key': 'v2',
  });
  expect(update.$set).toMatchObject({
    remoteArtifact: artifact,
    saveState: 'idle',
    recoveryGeneration: {
      artifact: previous,
      deletes: ['/removed'],
      verified: true,
    },
  });
  expect(update.$inc.persistVersion).toBe(1);
  expect(update.$push).toBeUndefined();
});
it('keeps the replayed recovery copy through repeated unchecked saves', async () => {
  const { repo, journal } = setup();
  repo.updateOne.mockResolvedValue({});
  await journal.commit(
    {
      ...doc,
      verifiedRestoreVersion: 0,
      recoveryGeneration: { artifact: { key: 'v0' }, verified: true },
    },
    pending,
  );
  const update = repo.updateOne.mock.calls[0][1];
  expect(update.$set.recoveryGeneration).toBeUndefined();
  expect(update.$push.retiredArtifacts.artifact.key).toBe('v1');
});
it('recognizes a committed write despite a missing acknowledgement', async () => {
  const { repo, journal } = setup();
  repo.updateOne.mockRejectedValue(new Error('timeout'));
  const published = {
    lastCommittedSaveId: pending.id,
    remoteArtifact: artifact,
  };
  repo.findOne.mockResolvedValue(published);
  expect(await journal.commit(doc, pending)).toBe(published);
  expect(repo.updateOne).toHaveBeenCalledTimes(1);
});
it('cannot publish or clear a newer attempt', async () => {
  const { repo, journal } = setup();
  repo.updateOne.mockResolvedValue(null);
  repo.findOne
    .mockResolvedValueOnce({ pendingSave: { id: 'new' } })
    .mockResolvedValue(null);
  await expect(journal.commit(doc, pending)).rejects.toThrow('changed');
  await journal.abort(doc.snapshotId, pending.id, 'old');
  expect(repo.findOne).toHaveBeenLastCalledWith(
    { snapshotId: doc.snapshotId, saveId: pending.id },
    {},
  );
  expect(repo.updateOne).toHaveBeenCalledTimes(1);
});
it('leaves referenced, leased and recent artifacts untouched', async () => {
  const { repo, journal } = setup();
  repo.journalEntries.mockReturnValue([
    {
      ...doc,
      pendingSave: pending,
      recoveryGeneration: { artifact: { key: 'v0' } },
      retiredArtifacts: ['v0', 'v1', 'v2', 'leased', 'obsolete', 'recent'].map(
        (key) => ({
          artifact: { key },
          after: new Date(key === 'recent' ? Date.now() + 10000 : 0),
        }),
      ),
    },
  ]);
  const remove = jest.fn(async (item) => item.key !== 'leased');
  await journal.collect(remove);
  expect(remove.mock.calls.map(([item]) => item.key)).toEqual([
    'leased',
    'obsolete',
  ]);
  expect(repo.updateOne).toHaveBeenCalledTimes(1);
  expect(
    repo.updateOne.mock.calls[0][1].$pull.retiredArtifacts.artifact.key,
  ).toBe('obsolete');
});

it('swaps browser download ownership with the recovery generation', async () => {
  const { repo, journal } = setup();
  repo.updateOne.mockResolvedValue({});
  const old = { downloads: ['first'] };
  const current = { downloads: ['second'] };
  await journal.rollback({
    ...doc, metadata: { fullCapture: current },
    recoveryGeneration: { artifact, fullCapture: old, deletes: [] },
  }, 1, {});
  const update = repo.updateOne.mock.calls[0][1];
  expect(update.$set['metadata.fullCapture']).toEqual(old);
  expect(update.$set.recoveryGeneration.fullCapture).toEqual(current);
  expect(update.$unset).toBeUndefined();
});
