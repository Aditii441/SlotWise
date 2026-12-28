import { randomUUID, randomBytes } from 'node:crypto';
import { Event, Slot, QueueEntry, Booking, User, Notification } from '../models/index.js';
import { eventTransaction, readSnapshot, fail, same, owner } from './transaction.js';
const active = ['WAITING', 'ADMITTED', 'HELD', 'CONFIRMED'];
const pending = ['WAITING', 'ADMITTED'];
const clearSlot = {
  $set: { state: 'AVAILABLE' },
  $unset: { assignedUserId: 1, attemptId: 1, holdExpiresAt: 1, bookingId: 1 }
};
const deadline = (now, seconds, ...limits) =>
  new Date(Math.min(+now + seconds * 1000, ...limits.map(Number)));
export function effective(event, now) {
  if (['DRAFT', 'CANCELLED', 'CLOSED'].includes(event.lifecycle)) return event.lifecycle;
  if (now >= event.closesAt || now >= event.startsAt) return 'CLOSED';
  if (event.lifecycle === 'PAUSED') return 'PAUSED';
  return now < event.opensAt ? 'UPCOMING' : 'OPEN';
}
export async function counts(event, now, session) {
  const eventId = event._id;
  const confirmed = await Slot.countDocuments({ eventId, state: 'CONFIRMED' }).session(session);
  const held = await Slot.countDocuments({
    eventId,
    state: 'HELD',
    holdExpiresAt: { $gt: now }
  }).session(session);
  const admitted = await QueueEntry.countDocuments({
    eventId,
    state: 'ADMITTED',
    admissionExpiresAt: { $gt: now }
  }).session(session);
  const waiting = await QueueEntry.countDocuments({ eventId, state: 'WAITING' }).session(session);
  const checkedIn = await Booking.countDocuments({
    eventId,
    status: 'CONFIRMED',
    checkedInAt: { $exists: true }
  }).session(session);
  const physicalFree = event.capacity - confirmed - held;
  const state = effective(event, now);
  return {
    capacity: event.capacity,
    confirmed: state === 'CANCELLED' ? 0 : confirmed,
    held: state === 'CANCELLED' ? 0 : held,
    admitted: ['CLOSED', 'CANCELLED'].includes(state) ? 0 : admitted,
    waiting: ['CLOSED', 'CANCELLED'].includes(state) ? 0 : waiting,
    checkedIn,
    physicalFree: state === 'CANCELLED' ? 0 : physicalFree,
    available:
      state === 'CANCELLED' ? 0 : physicalFree - (['CLOSED'].includes(state) ? 0 : admitted)
  };
}
export async function reconcile(event, s, now, immediateAttempt) {
  const eventId = event._id;
  const expired = await Slot.find({ eventId, state: 'HELD', holdExpiresAt: { $lte: now } }).session(
    s
  );
  for (const slot of expired) {
    await Slot.updateOne({ _id: slot._id, state: 'HELD', attemptId: slot.attemptId }, clearSlot, {
      session: s
    });
    await QueueEntry.updateOne(
      { eventId, attemptId: slot.attemptId, state: 'HELD' },
      { $set: { state: 'EXPIRED' } },
      { session: s }
    );
  }
  await QueueEntry.updateMany(
    { eventId, state: 'ADMITTED', admissionExpiresAt: { $lte: now } },
    { $set: { state: 'EXPIRED' } },
    { session: s }
  );
  const state = effective(event, now);
  if (state === 'CLOSED' || state === 'CANCELLED') {
    await QueueEntry.updateMany(
      { eventId, state: { $in: pending } },
      { $set: { state: 'CLOSED' } },
      { session: s }
    );
    return;
  }
  if (state !== 'OPEN') return;
  const c = await counts(event, now, s);
  if (c.available <= 0) return;
  const waiters = await QueueEntry.find({ eventId, state: 'WAITING' })
    .sort({ seq: 1 })
    .limit(Math.min(25, Math.max(0, c.available)))
    .session(s);
  // Mongo limit(0) means unlimited: don't query when no capacity.
  for (const q of waiters) {
    if (event.mode === 'SEATED') {
      q.state = 'ADMITTED';
      q.admissionExpiresAt = deadline(now, event.admissionSeconds, event.closesAt, event.startsAt);
    } else {
      const expires = deadline(now, event.holdSeconds, event.startsAt);
      const slot = await Slot.findOneAndUpdate(
        { eventId, state: 'AVAILABLE' },
        {
          $set: {
            state: 'HELD',
            assignedUserId: q.userId,
            attemptId: q.attemptId,
            holdExpiresAt: expires
          }
        },
        { sort: { slotNumber: 1 }, session: s, returnDocument: 'after' }
      );
      if (!slot) throw Error('Capacity invariant violated');
      q.state = 'HELD';
      q.slotId = slot._id;
      q.holdExpiresAt = expires;
    }
    await q.save({ session: s });
    // Immediate admission is already visible to the joining user. Only later
    // promotions create an alert; retries cannot create a duplicate record.
    if (q.attemptId !== immediateAttempt) {
      await Notification.updateOne(
        { eventId, attemptId: q.attemptId },
        { $setOnInsert: {
          userId: q.userId, promotedState: q.state,
          deadline: q.state === 'ADMITTED' ? q.admissionExpiresAt : q.holdExpiresAt,
          availableAt: now, emailState: 'PENDING', attempts: 0
        } },
        { upsert: true, session: s }
      );
    }
  }
}
export async function publish(eventId, userId) {
  return eventTransaction(eventId, async (e, s) => {
    owner(e, userId);
    if (e.lifecycle !== 'DRAFT') return e;
    const slots = Array.from({ length: e.capacity }, (_, i) => ({
      eventId: e._id,
      slotNumber: i + 1,
      ...(e.mode === 'SEATED'
        ? {
            row: Math.floor(i / e.seatsPerRow) + 1,
            column: (i % e.seatsPerRow) + 1,
            seatLabel:
              String.fromCharCode(65 + Math.floor(i / e.seatsPerRow)) + ((i % e.seatsPerRow) + 1)
          }
        : {})
    }));
    await Slot.insertMany(slots, { session: s });
    e.lifecycle = 'PUBLISHED';
    await e.save({ session: s });
    return e;
  });
}
export async function status(e, userId, now, s) {
  const q = await QueueEntry.findOne({ eventId: e._id, userId }).session(s);
  if (!q) return { state: 'NONE', serverNow: now };
  const state = effective(e, now) === 'CANCELLED' ? 'CLOSED' : q.state;
  const position =
    state === 'WAITING'
      ? 1 +
        (await QueueEntry.countDocuments({
          eventId: e._id,
          state: 'WAITING',
          seq: { $lt: q.seq }
        }).session(s))
      : null;
  return {
    state,
    position,
    attemptId: q.attemptId,
    slotId: q.slotId,
    bookingId: q.bookingId,
    expiresAt:
      state === 'ADMITTED' ? q.admissionExpiresAt : state === 'HELD' ? q.holdExpiresAt : null,
    serverNow: now
  };
}
export async function join(eventId, userId, previous) {
  return eventTransaction(eventId, async (e, s, now) => {
    await reconcile(e, s, now);
    let q = await QueueEntry.findOne({ eventId, userId }).session(s);
    if (q && (!previous || active.includes(q.state) || previous !== q.attemptId))
      return status(e, userId, now, s);
    if (previous && !q) fail(409, 'STALE', 'No previous attempt.');
    if (effective(e, now) !== 'OPEN') fail(409, 'NOT_OPEN', 'Registration is not open.');
    if ((await QueueEntry.countDocuments({ eventId, state: { $in: active } }).session(s)) >= 2000)
      fail(409, 'QUEUE_LIMIT', 'Event queue is full.');
    e.nextSequence++;
    await e.save({ session: s });
    if (!q) q = new QueueEntry({ eventId, userId });
    Object.assign(q, {
      seq: e.nextSequence,
      attemptId: randomUUID(),
      state: 'WAITING',
      joinedAt: now,
      slotId: undefined,
      bookingId: undefined,
      holdExpiresAt: undefined,
      admissionExpiresAt: undefined
    });
    await q.save({ session: s });
    await reconcile(e, s, now, q.attemptId);
    return status(e, userId, now, s);
  });
}
export async function refresh(eventId, userId) {
  const result = await readSnapshot(async (s, now) => {
    const e = await Event.findById(eventId).session(s);
    if (!e || (e.lifecycle === 'DRAFT' && !same(e.ownerUserId, userId)))
      fail(404, 'NOT_FOUND', 'Event not found.');
    const q = await QueueEntry.findOne({ eventId, userId }).session(s);
    if (!q && !same(e.ownerUserId, userId)) return { status: { state: 'NONE', serverNow: now } };
    const state = effective(e, now),
      c = await counts(e, now, s);
    const needs =
      (await Slot.exists({ eventId, state: 'HELD', holdExpiresAt: { $lte: now } }).session(s)) ||
      (await QueueEntry.exists({
        eventId,
        state: 'ADMITTED',
        admissionExpiresAt: { $lte: now }
      }).session(s)) ||
      (state === 'OPEN' && c.available > 0 && c.waiting > 0) ||
      (['CLOSED', 'CANCELLED'].includes(state) &&
        (await QueueEntry.exists({ eventId, state: { $in: pending } }).session(s)));
    return needs ? { needs: true } : { status: await status(e, userId, now, s) };
  });
  if (result.needs)
    return eventTransaction(eventId, async (ev, s, t) => {
      await reconcile(ev, s, t);
      return status(ev, userId, t, s);
    });
  return result.status;
}
async function current(e, userId, attemptId, s) {
  const q = await QueueEntry.findOne({ eventId: e._id, userId, attemptId }).session(s);
  if (!q) fail(409, 'STALE', 'This attempt is no longer current.');
  return q;
}
export async function claim(eventId, userId, attemptId, slotId) {
  return eventTransaction(eventId, async (e, s, now) => {
    await reconcile(e, s, now);
    const q = await current(e, userId, attemptId, s);
    if (q.state === 'HELD' && same(q.slotId, slotId)) return status(e, userId, now, s);
    if (
      e.mode !== 'SEATED' ||
      q.state !== 'ADMITTED' ||
      !['OPEN', 'PAUSED'].includes(effective(e, now))
    )
      fail(409, 'NOT_ADMITTED', 'You do not have an active selection window.');
    const expires = deadline(now, e.holdSeconds, e.startsAt);
    const slot = await Slot.findOneAndUpdate(
      { _id: slotId, eventId, state: 'AVAILABLE' },
      { $set: { state: 'HELD', assignedUserId: userId, attemptId, holdExpiresAt: expires } },
      { session: s, returnDocument: 'after' }
    );
    if (!slot) fail(409, 'SEAT_TAKEN', 'Seat unavailable. Choose another.');
    q.state = 'HELD';
    q.slotId = slot._id;
    q.holdExpiresAt = expires;
    await q.save({ session: s });
    return status(e, userId, now, s);
  });
}
export async function confirm(eventId, userId, attemptId) {
  return eventTransaction(eventId, async (e, s, now) => {
    if (e.lifecycle === 'CANCELLED') fail(409, 'CANCELLED', 'Event cancelled.');
    const existing = await Booking.findOne({ eventId, userId, attemptId }).session(s);
    if (existing) {
      if (existing.status !== 'CONFIRMED') fail(409, 'CANCELLED', 'Booking cancelled.');
      return existing;
    }
    await reconcile(e, s, now);
    const q = await current(e, userId, attemptId, s);
    if (q.state !== 'HELD' || now >= e.startsAt) fail(409, 'HOLD_EXPIRED', 'Your hold has ended.');
    const slot = await Slot.findOne({
      _id: q.slotId,
      eventId,
      assignedUserId: userId,
      attemptId,
      state: 'HELD',
      holdExpiresAt: { $gt: now }
    }).session(s);
    if (!slot) fail(409, 'HOLD_EXPIRED', 'Your hold has ended.');
    const user = await User.findById(userId).session(s);
    const [b] = await Booking.create(
      [
        {
          eventId,
          userId,
          slotId: slot._id,
          attemptId,
          participantName: user.name,
          participantEmail: user.email,
          seatLabel: slot.seatLabel,
          issuedAt: now,
          ticketToken: randomBytes(32).toString('base64url')
        }
      ],
      { session: s }
    );
    slot.state = 'CONFIRMED';
    slot.bookingId = b._id;
    slot.holdExpiresAt = undefined;
    await slot.save({ session: s });
    q.state = 'CONFIRMED';
    q.bookingId = b._id;
    await q.save({ session: s });
    return b;
  });
}
export async function leave(eventId, userId, attemptId) {
  return eventTransaction(eventId, async (e, s, now) => {
    await reconcile(e, s, now);
    const q = await current(e, userId, attemptId, s);
    if (q.state === 'CONFIRMED') fail(409, 'CONFIRMED', 'Cancel the booking instead.');
    if (q.state === 'HELD')
      await Slot.updateOne(
        { _id: q.slotId, eventId, attemptId, assignedUserId: userId, state: 'HELD' },
        clearSlot,
        { session: s }
      );
    if (active.includes(q.state)) {
      q.state = 'LEFT';
      await q.save({ session: s });
    }
    await reconcile(e, s, now);
    return status(e, userId, now, s);
  });
}
export async function cancelBooking(bookingId, userId) {
  const initial = await Booking.findById(bookingId);
  if (!initial) fail(404, 'NOT_FOUND', 'Booking not found.');
  return eventTransaction(initial.eventId, async (e, s, now) => {
    const b = await Booking.findById(bookingId).session(s);
    const isOwner = same(e.ownerUserId, userId);
    if (!isOwner && !same(b.userId, userId)) fail(403, 'FORBIDDEN', 'Not your booking.');
    if (b.status === 'CANCELLED') return { status: b.status };
    if (
      e.lifecycle === 'CANCELLED' ||
      now >= e.startsAt ||
      b.checkedInAt ||
      (!isOwner && !e.allowCancellation)
    )
      fail(409, 'CANNOT_CANCEL', 'Cancellation is not allowed.');
    b.status = 'CANCELLED';
    b.cancelledAt = now;
    b.cancellationActor = userId;
    await b.save({ session: s });
    await Slot.updateOne(
      { _id: b.slotId, eventId: e._id, bookingId: b._id, state: 'CONFIRMED' },
      clearSlot,
      { session: s }
    );
    await QueueEntry.updateOne(
      { eventId: e._id, userId: b.userId, attemptId: b.attemptId },
      { $set: { state: 'CANCELLED' } },
      { session: s }
    );
    await reconcile(e, s, now);
    return { status: b.status };
  });
}
export async function lifecycle(eventId, userId, action) {
  return eventTransaction(eventId, async (e, s, now) => {
    owner(e, userId);
    const state = effective(e, now);
    const transitions = {
      pause: state === 'OPEN' || state === 'UPCOMING' ? 'PAUSED' : null,
      resume: state === 'PAUSED' ? 'PUBLISHED' : null,
      close: ['OPEN', 'UPCOMING', 'PAUSED'].includes(state) ? 'CLOSED' : null,
      cancel: !['DRAFT', 'CANCELLED'].includes(e.lifecycle) ? 'CANCELLED' : null
    };
    if (!transitions[action]) fail(409, 'INVALID_STATE', 'Action unavailable.');
    e.lifecycle = transitions[action];
    await e.save({ session: s });
    await reconcile(e, s, now);
    return e;
  });
}
