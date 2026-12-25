import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connect, User, Event, Slot, QueueEntry } from '../src/models/index.js';
import assert from 'node:assert/strict';
import { eventTransaction } from '../src/services/transaction.js';
const dbName = 'slotwise_probe_' + crypto.randomUUID().replaceAll('-', '');
const repl = process.env.TEST_MONGODB_URI
  ? null
  : await MongoMemoryReplSet.create({ binary: { version: '7.0.24' }, replSet: { count: 1 } });
try {
  await connect(process.env.TEST_MONGODB_URI || repl.getUri(), { dbName });
  const user = await User.create({
    name: 'Test',
    email: 'phase0@test.invalid',
    passwordHash: 'fixture'
  });
  const event = await Event.create({
    ownerUserId: user._id,
    slug: 'test-phase0',
    title: 'Infrastructure',
    mode: 'GENERAL',
    capacity: 2
  });
  await eventTransaction(event.id, async (e, s) => {
    await Slot.create(
      [
        { eventId: e.id, slotNumber: 1 },
        { eventId: e.id, slotNumber: 2 }
      ],
      { session: s, ordered: true }
    );
  });
  assert.equal(await Slot.countDocuments({ eventId: event.id }), 2);
  await assert.rejects(
    eventTransaction(event.id, async (e, s) => {
      await Slot.updateOne(
        { eventId: e.id, slotNumber: 1 },
        { $set: { state: 'HELD' } },
        { session: s }
      );
      await Slot.updateOne(
        { eventId: e.id, slotNumber: 2 },
        { $set: { state: 'HELD' } },
        { session: s }
      );
      throw Error('abort');
    }),
    /abort/
  );
  assert.equal(await Slot.countDocuments({ eventId: event.id, state: 'AVAILABLE' }), 2);
  console.log('PASS commit and rollback');
  await assert.rejects(
    User.create({ name: 'Duplicate', email: user.email, passwordHash: 'fixture' }),
    { code: 11000 }
  );
  await assert.rejects(
    Event.create({ ownerUserId: user.id, slug: event.slug, title: 'Duplicate', mode: 'GENERAL' }),
    { code: 11000 }
  );
  await assert.rejects(Slot.create({ eventId: event.id, slotNumber: 1 }), { code: 11000 });
  await QueueEntry.create({
    eventId: event.id,
    userId: user.id,
    seq: 1,
    attemptId: 'a',
    state: 'WAITING'
  });
  await assert.rejects(
    QueueEntry.create({
      eventId: event.id,
      userId: user.id,
      seq: 2,
      attemptId: 'b',
      state: 'WAITING'
    }),
    { code: 11000 }
  );
  const results = await Promise.all(
    [1, 2].map(() =>
      eventTransaction(event.id, async (e, s) => {
        return Slot.findOneAndUpdate(
          { eventId: e.id, slotNumber: 1, state: 'AVAILABLE' },
          { $set: { state: 'HELD', assignedUserId: user.id } },
          { session: s, returnDocument: 'after' }
        );
      })
    )
  );
  assert.equal(results.filter(Boolean).length, 1);
  await assert.rejects(
    Slot.updateOne({ eventId: event.id, slotNumber: 2 }, { $set: { assignedUserId: user.id } }),
    { code: 11000 }
  );
  console.log('PASS unique and partial indexes; separate-session conditional claim');
} finally {
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await repl?.stop();
}
