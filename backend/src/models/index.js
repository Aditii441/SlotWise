import mongoose from 'mongoose';
const { Schema, model } = mongoose;
const id = Schema.Types.ObjectId;
const ref = { type: id, required: true };
const opts = { timestamps: true };
const UserSchema = new Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    passwordHash: { type: String, required: true, select: false }
  },
  opts
);
const EventSchema = new Schema(
  {
    ownerUserId: ref,
    slug: { type: String, unique: true, required: true },
    title: { type: String, required: true },
    description: String,
    venue: String,
    timeZone: String,
    startsAt: Date,
    opensAt: Date,
    closesAt: Date,
    mode: { type: String, enum: ['GENERAL', 'SEATED'], required: true },
    lifecycle: {
      type: String,
      enum: ['DRAFT', 'PUBLISHED', 'PAUSED', 'CLOSED', 'CANCELLED'],
      default: 'DRAFT'
    },
    capacity: Number,
    rows: Number,
    seatsPerRow: Number,
    holdSeconds: Number,
    admissionSeconds: { type: Number, default: 180 },
    allowCancellation: Boolean,
    nextSequence: { type: Number, default: 0 },
    allocationVersion: { type: Number, default: 0 }
  },
  opts
);
EventSchema.index({ ownerUserId: 1, createdAt: -1 });
const SlotSchema = new Schema(
  {
    eventId: ref,
    slotNumber: Number,
    row: Number,
    column: Number,
    seatLabel: String,
    state: { type: String, enum: ['AVAILABLE', 'HELD', 'CONFIRMED'], default: 'AVAILABLE' },
    assignedUserId: id,
    attemptId: String,
    holdExpiresAt: Date,
    bookingId: id
  },
  opts
);
SlotSchema.index({ eventId: 1, slotNumber: 1 }, { unique: true });
SlotSchema.index({ eventId: 1, state: 1, holdExpiresAt: 1 });
SlotSchema.index(
  { eventId: 1, assignedUserId: 1 },
  { unique: true, partialFilterExpression: { assignedUserId: { $exists: true } } }
);
const QueueSchema = new Schema(
  {
    eventId: ref,
    userId: ref,
    seq: Number,
    attemptId: { type: String, required: true },
    state: {
      type: String,
      enum: ['WAITING', 'ADMITTED', 'HELD', 'CONFIRMED', 'EXPIRED', 'LEFT', 'CANCELLED', 'CLOSED'],
      required: true
    },
    joinedAt: Date,
    admissionExpiresAt: Date,
    holdExpiresAt: Date,
    slotId: id,
    bookingId: id
  },
  opts
);
QueueSchema.index({ eventId: 1, userId: 1 }, { unique: true });
QueueSchema.index({ eventId: 1, seq: 1 }, { unique: true });
QueueSchema.index({ eventId: 1, state: 1, seq: 1 });
QueueSchema.index({ eventId: 1, state: 1, admissionExpiresAt: 1 });
const BookingSchema = new Schema(
  {
    eventId: { ...ref, ref: 'Event' },
    userId: ref,
    slotId: ref,
    attemptId: String,
    participantName: String,
    participantEmail: String,
    seatLabel: String,
    status: { type: String, enum: ['CONFIRMED', 'CANCELLED'], default: 'CONFIRMED' },
    issuedAt: Date,
    cancelledAt: Date,
    cancellationActor: id,
    ticketToken: { type: String, unique: true, required: true },
    checkedInAt: Date,
    checkedInBy: id
  },
  opts
);
BookingSchema.index({ eventId: 1, attemptId: 1 }, { unique: true });
BookingSchema.index(
  { eventId: 1, userId: 1 },
  { unique: true, partialFilterExpression: { status: 'CONFIRMED' } }
);
BookingSchema.index({ eventId: 1, status: 1, checkedInAt: 1 });
BookingSchema.index({ userId: 1, issuedAt: -1 });
const NotificationSchema = new Schema({
  eventId: ref,
  userId: ref,
  attemptId: { type: String, required: true },
  promotedState: { type: String, enum: ['HELD', 'ADMITTED'], required: true },
  deadline: { type: Date, required: true },
  readAt: Date,
  emailState: { type: String, enum: ['PENDING', 'SENDING', 'RETRY', 'SENT', 'FAILED', 'SKIPPED'], default: 'PENDING' },
  attempts: { type: Number, default: 0 },
  availableAt: { type: Date, required: true },
  leaseId: String,
  leaseUntil: Date,
  sentAt: Date
}, opts);
NotificationSchema.index({ eventId: 1, attemptId: 1 }, { unique: true });
NotificationSchema.index({ userId: 1, createdAt: -1 });
NotificationSchema.index({ emailState: 1, availableAt: 1 });
NotificationSchema.index({ emailState: 1, leaseUntil: 1 });
export const User = model('User', UserSchema),
  Event = model('Event', EventSchema),
  Slot = model('Slot', SlotSchema),
  QueueEntry = model('QueueEntry', QueueSchema),
  Booking = model('Booking', BookingSchema),
  Notification = model('Notification', NotificationSchema);
export async function connect(uri, options = {}) {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000, ...options });
  await Promise.all([User, Event, Slot, QueueEntry, Booking, Notification].map((m) => m.init()));
}
