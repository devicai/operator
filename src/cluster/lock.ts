import { mongo } from 'mongoose';
import { randomUUID } from 'node:crypto';

// Fail closed. A lost heartbeat cannot prove that a previous writer has stopped.
// An unclean shutdown deliberately leaves a claim for an operator to reconcile.
export async function claimController(uri: string) {
  const db = new mongo.MongoClient(uri);
  const claim = {
    _id: 'controller',
    generation: randomUUID(),
    startedAt: new Date(),
  };
  const locks = db.db().collection<typeof claim>('operator_controller');
  try {
    await locks.insertOne(claim, { writeConcern: { w: 'majority' } });
  } catch {
    await db.close();
    throw Error(
      'Could not claim the controller. Check database connectivity and fence any previous writer before recovery.',
    );
  }
  return async () => {
    try {
      await locks.deleteOne(
        { _id: claim._id, generation: claim.generation },
        { writeConcern: { w: 'majority' } },
      );
    } finally {
      await db.close();
    }
  };
}
