import mongoose from 'mongoose';
import { Event } from '../models/index.js';
export class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const fail = (status, code, message) => {
  throw new AppError(status, code, message);
};
export const same = (a, b) => String(a) === String(b);
export const owner = (event, userId) => {
  if (!same(event.ownerUserId, userId)) fail(403, 'FORBIDDEN', 'Only the event owner can do this.');
};
export async function eventTransaction(eventId, work, { clock = () => new Date() } = {}) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      async () => {
        // All allocation decisions serialize on this first database write.
        const event = await Event.findOneAndUpdate(
          { _id: eventId },
          { $inc: { allocationVersion: 1 } },
          { returnDocument: 'after', session }
        );
        if (!event) fail(404, 'NOT_FOUND', 'Event not found.');
        return work(event, session, clock());
      },
      {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
        readPreference: 'primary',
        timeoutMS: 12000
      }
    );
  } finally {
    await session.endSession();
  }
}
export async function readSnapshot(work) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => work(session, new Date()), {
      readConcern: { level: 'snapshot' },
      readPreference: 'primary',
      timeoutMS: 12000
    });
  } finally {
    await session.endSession();
  }
}
