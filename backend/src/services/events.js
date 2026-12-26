import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { emailEnabled } from './notifications.js';
import { Event } from '../models/index.js';
import { eventTransaction, owner, fail } from './transaction.js';

const fields = z
  .object({
    title: z.string().trim().min(3).max(120),
    description: z.string().trim().max(2000),
    venue: z.string().trim().min(1).max(200),
    timeZone: z
      .string()
      .min(1)
      .max(100)
      .refine((zone) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: zone });
          return true;
        } catch {
          return false;
        }
      }, 'Invalid IANA time zone'),
    startsAt: z.coerce.date(),
    opensAt: z.coerce.date(),
    closesAt: z.coerce.date(),
    mode: z.enum(['GENERAL', 'SEATED']),
    capacity: z.number().int().min(1).max(500).optional(),
    rows: z.number().int().min(1).max(25).optional(),
    seatsPerRow: z.number().int().min(1).max(30).optional(),
    holdSeconds: z.number().int().min(60).max(600).default(180),
    allowCancellation: z.boolean().default(true)
  })
  .strict();
export function validateEvent(input) {
  const result = fields.safeParse(input);
  if (!result.success) fail(422, 'INVALID_EVENT', result.error.issues[0].message);
  const e = result.data;
  if (!(e.opensAt < e.closesAt && e.closesAt <= e.startsAt))
    fail(
      422,
      'INVALID_DATES',
      'Opening must precede closing, and closing cannot follow the event start.'
    );
  if (e.mode === 'SEATED') {
    if (!e.rows || !e.seatsPerRow || e.rows * e.seatsPerRow > 500)
      fail(422, 'INVALID_GRID', 'A seating grid must contain 1–500 seats.');
    e.capacity = e.rows * e.seatsPerRow;
  } else {
    if (!e.capacity) fail(422, 'INVALID_CAPACITY', 'Capacity is required.');
    delete e.rows;
    delete e.seatsPerRow;
  }
  return e;
}
export function createDraft(userId, input) {
  return Event.create({ ...validateEvent(input), ownerUserId: userId, slug: randomUUID(),
    ...(emailEnabled() ? { admissionSeconds: 600 } : {}) });
}
export function editEvent(eventId, userId, input) {
  return eventTransaction(eventId, async (e, s) => {
    owner(e, userId);
    if (e.lifecycle === 'DRAFT') {
      const values = validateEvent(input);
      Object.assign(e, values);
      if (values.mode === 'GENERAL') {
        e.rows = undefined;
        e.seatsPerRow = undefined;
      }
    } else {
      const result = fields
        .pick({ title: true, description: true, venue: true, timeZone: true })
        .partial()
        .safeParse(input);
      if (!result.success)
        fail(422, 'IMMUTABLE_EVENT', 'Only descriptive fields can be changed after publication.');
      Object.assign(e, result.data);
    }
    await e.save({ session: s });
    return e;
  });
}
