import { Router } from 'express';
import { z } from 'zod';
import { Event, Slot, Booking, User } from '../models/index.js';
import { auth } from '../auth.js';
import { readSnapshot, owner, fail } from '../services/transaction.js';
import { createDraft, editEvent } from '../services/events.js';
import * as engine from '../services/booking.js';
import { checkIn, exportParticipants, ticketDetails } from '../services/tickets.js';
import { rateLimit } from 'express-rate-limit';
export const events = Router(),
  bookings = Router();
const id = z.string().regex(/^[a-f\d]{24}$/i);
const attempt = z.string().uuid();
const writeLimit = rateLimit({
  windowMs: 60000,
  limit: 100,
  keyGenerator: (req) => req.user.id,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { code: 'RATE_LIMIT', message: 'Too many requests. Try again shortly.' }
});
const write = [auth, writeLimit];
function eventView(e, now) {
  return {
    id: e.id,
    slug: e.slug,
    title: e.title,
    description: e.description,
    venue: e.venue,
    timeZone: e.timeZone,
    startsAt: e.startsAt,
    opensAt: e.opensAt,
    closesAt: e.closesAt,
    mode: e.mode,
    lifecycle: e.lifecycle,
    state: engine.effective(e, now),
    capacity: e.capacity,
    rows: e.rows,
    seatsPerRow: e.seatsPerRow,
    holdSeconds: e.holdSeconds,
    allowCancellation: e.allowCancellation
  };
}
async function eventById(key, s) {
  const e = await Event.findById(id.parse(key)).session(s);
  if (!e) fail(404, 'NOT_FOUND', 'Event not found.');
  return e;
}
const changed = (req, eventId) => req.app.locals.invalidate?.(String(eventId));
events.get('/mine', auth, async (req, res) => {
  const items = await Event.find({ ownerUserId: req.user.id }).sort({ createdAt: -1 });
  res.json(items.map((e) => eventView(e, new Date())));
});
events.post('/', ...write, async (req, res) =>
  res.status(201).json(eventView(await createDraft(req.user.id, req.body), new Date()))
);
events.patch('/:id', ...write, async (req, res) => {
  const e = await editEvent(id.parse(req.params.id), req.user.id, req.body);
  changed(req, e.id);
  res.json(eventView(e, new Date()));
});
events.post('/:id/publish', ...write, async (req, res) => {
  const e = await engine.publish(id.parse(req.params.id), req.user.id);
  changed(req, e.id);
  res.json(eventView(e, new Date()));
});
for (const action of ['pause', 'resume', 'close', 'cancel'])
  events.post('/:id/' + action, ...write, async (req, res) => {
    const e = await engine.lifecycle(id.parse(req.params.id), req.user.id, action);
    changed(req, e.id);
    res.json(eventView(e, new Date()));
  });
events.get('/:id/dashboard', auth, async (req, res) => {
  const eventId = id.parse(req.params.id);
  const data = await readSnapshot(async (s, now) => {
    const e = await eventById(eventId, s);
    owner(e, req.user.id);
    const page = z.coerce.number().int().min(1).max(100).default(1).parse(req.query.page);
    const filter = { eventId, status: 'CONFIRMED' };
    const participants = await Booking.find(filter)
      .sort({ issuedAt: 1, _id: 1 })
      .skip((page - 1) * 50)
      .limit(50)
      .select('participantName participantEmail seatLabel checkedInAt issuedAt')
      .session(s);
    const total = await Booking.countDocuments(filter).session(s);
    return {
      event: eventView(e, now),
      counts: await engine.counts(e, now, s),
      participants: participants.map((b) => ({
        id: b.id,
        name: b.participantName,
        email: b.participantEmail,
        seatLabel: b.seatLabel,
        checkedInAt: b.checkedInAt
      })),
      page,
      total,
      serverNow: now
    };
  });
  res.json(data);
});
events.get('/:id/seats', async (req, res) => {
  const data = await readSnapshot(async (s, now) => {
    const e = await eventById(req.params.id, s);
    if (e.lifecycle === 'DRAFT') fail(404, 'NOT_FOUND', 'Event not found.');
    const seats = await Slot.find({ eventId: e.id })
      .sort({ slotNumber: 1 })
      .select('row column seatLabel state holdExpiresAt')
      .session(s);
    return {
      seats: seats.map((x) => ({
        id: x.id,
        row: x.row,
        column: x.column,
        label: x.seatLabel,
        state:
          e.lifecycle === 'CANCELLED'
            ? 'UNAVAILABLE'
            : x.state === 'HELD' && x.holdExpiresAt <= now
              ? 'AVAILABLE'
              : x.state
      })),
      serverNow: now
    };
  });
  res.json(data);
});
events.get('/:slug', async (req, res) => {
  const data = await readSnapshot(async (s, now) => {
    const e = await Event.findOne({ slug: req.params.slug, lifecycle: { $ne: 'DRAFT' } }).session(
      s
    );
    if (!e) fail(404, 'NOT_FOUND', 'Event not found.');
    const host = await User.findById(e.ownerUserId).select('name').session(s);
    const c = await engine.counts(e, now, s);
    return { ...eventView(e, now), host: host?.name, available: c.available, serverNow: now };
  });
  res.json(data);
});
events.post('/:id/queue/join', ...write, async (req, res) => {
  const key = id.parse(req.params.id),
    r = await engine.join(key, req.user.id);
  changed(req, key);
  res.json(r);
});
events.post('/:id/queue/rejoin', ...write, async (req, res) => {
  const key = id.parse(req.params.id),
    r = await engine.join(key, req.user.id, attempt.parse(req.body.attemptId));
  changed(req, key);
  res.json(r);
});
events.post('/:id/status/refresh', auth, async (req, res) => {
  const key = id.parse(req.params.id),
    before = await Event.findById(key).select('allocationVersion');
  const r = await engine.refresh(key, req.user.id);
  const after = await Event.findById(key).select('allocationVersion');
  if (before?.allocationVersion !== after?.allocationVersion) changed(req, key);
  res.json(r);
});
events.post('/:id/claim', ...write, async (req, res) => {
  const key = id.parse(req.params.id),
    r = await engine.claim(
      key,
      req.user.id,
      attempt.parse(req.body.attemptId),
      id.parse(req.body.slotId)
    );
  changed(req, key);
  res.json(r);
});
events.post('/:id/confirm', ...write, async (req, res) => {
  const key = id.parse(req.params.id),
    r = await engine.confirm(key, req.user.id, attempt.parse(req.body.attemptId));
  changed(req, key);
  res.json({ id: r.id });
});
events.post('/:id/leave', ...write, async (req, res) => {
  const key = id.parse(req.params.id),
    r = await engine.leave(key, req.user.id, attempt.parse(req.body.attemptId));
  changed(req, key);
  res.json(r);
});
events.post('/:id/check-in', ...write, async (req, res) => {
  const key = id.parse(req.params.id),
    r = await checkIn(key, req.user.id, z.string().min(20).max(100).parse(req.body.token));
  changed(req, key);
  res.json(r);
});
events.get('/:id/export.xlsx', auth, async (req, res) => {
  const bytes = await exportParticipants(id.parse(req.params.id), req.user.id);
  res
    .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    .attachment('slotwise-participants.xlsx')
    .send(Buffer.from(bytes));
});
bookings.get('/me', auth, async (req, res) => {
  const list = await Booking.find({ userId: req.user.id })
    .sort({ issuedAt: -1 })
    .populate('eventId');
  res.json(
    list
      .filter((b) => b.eventId)
      .map((b) => ({
        id: b.id,
        title: b.eventId.title,
        slug: b.eventId.slug,
        startsAt: b.eventId.startsAt,
        timeZone: b.eventId.timeZone,
        venue: b.eventId.venue,
        seatLabel: b.seatLabel,
        status: b.eventId.lifecycle === 'CANCELLED' ? 'CANCELLED' : b.status,
        checkedInAt: b.checkedInAt
      }))
  );
});
bookings.get('/:id', auth, async (req, res) => {
  const b = await Booking.findOne({ _id: id.parse(req.params.id), userId: req.user.id });
  if (!b) fail(404, 'NOT_FOUND', 'Booking not found.');
  const e = await Event.findById(b.eventId);
  if (!e) fail(404, 'NOT_FOUND', 'Event not found.');
  res.json(await ticketDetails(b, e));
});
bookings.post('/:id/cancel', ...write, async (req, res) => {
  const key = id.parse(req.params.id),
    b = await Booking.findById(key).select('eventId');
  const r = await engine.cancelBooking(key, req.user.id);
  if (b) changed(req, b.eventId);
  res.json(r);
});
