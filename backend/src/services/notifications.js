import { randomUUID } from 'node:crypto';
import { Notification, QueueEntry, Event, Slot, User } from '../models/index.js';

const MAX_ATTEMPTS = 3;
const LEASE_MS = 60000;
export const emailEnabled = () => Boolean(process.env.BREVO_API_KEY && process.env.BREVO_SENDER_EMAIL);

// Read current state, not just the historical notification. A user who has
// already claimed, confirmed, left, or expired no longer needs this email.
export async function eligibleEvent(job, now = new Date()) {
  if (job.deadline <= now) return null;
  const [event, queue] = await Promise.all([
    Event.findById(job.eventId),
    QueueEntry.findOne({ eventId: job.eventId, userId: job.userId, attemptId: job.attemptId })
  ]);
  if (!event || event.lifecycle === 'CANCELLED' || event.startsAt <= now ||
      !queue || queue.state !== job.promotedState) return null;
  if (queue.state === 'ADMITTED') {
    return queue.admissionExpiresAt > now && event.closesAt > now &&
      ['PUBLISHED', 'PAUSED'].includes(event.lifecycle) ? event : null;
  }
  const slot = await Slot.exists({
    _id: queue.slotId, eventId: job.eventId, assignedUserId: job.userId,
    attemptId: job.attemptId, state: 'HELD', holdExpiresAt: { $gt: now }
  });
  return slot ? event : null;
}
export async function sendBrevo({ to, event, deadline }, fetcher = fetch) {
  const link = new URL('/e/' + event.slug, process.env.APP_ORIGIN || 'http://localhost:5173').href;
  const response = await fetcher('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      sender: { name: 'SlotWise', email: process.env.BREVO_SENDER_EMAIL },
      to: [{ email: to }],
      subject: 'Your booking opportunity: ' + event.title.replace(/[\r\n]/g, ' '),
      textContent: 'A place is available for ' + event.title + '.\n' +
        'Complete your booking before ' + deadline.toISOString() + ' (UTC).\n' +
        'Open SlotWise: ' + link + '\nAvailability is subject to your active reservation.'
    })
  });
  if (!response.ok) {
    const error = Error('Email provider rejected request');
    error.permanent = response.status >= 400 && response.status < 500 &&
      ![408, 429].includes(response.status);
    throw error;
  }
}
async function finish(job, state, extra = {}) {
  await Notification.updateOne(
    { _id: job._id, emailState: 'SENDING', leaseId: job.leaseId },
    { $set: { emailState: state, ...extra }, $unset: { leaseId: 1, leaseUntil: 1 } }
  );
}
export async function dispatchOne(send = sendBrevo, now = new Date()) {
  // Recover abandoned claims and skip expired jobs without contacting Brevo.
  await Notification.updateMany({
    deadline: { $lte: now },
    $or: [{ emailState: { $in: ['PENDING', 'RETRY'] } },
      { emailState: 'SENDING', leaseUntil: { $lte: now } }]
  }, { $set: { emailState: 'SKIPPED' }, $unset: { leaseId: 1, leaseUntil: 1 } });
  await Notification.updateMany({
    emailState: 'SENDING', leaseUntil: { $lte: now }, attempts: { $gte: MAX_ATTEMPTS }
  }, { $set: { emailState: 'FAILED' }, $unset: { leaseId: 1, leaseUntil: 1 } });
  const job = await Notification.findOneAndUpdate({
    deadline: { $gt: now }, attempts: { $lt: MAX_ATTEMPTS },
    $or: [{ emailState: { $in: ['PENDING', 'RETRY'] }, availableAt: { $lte: now } },
      { emailState: 'SENDING', leaseUntil: { $lte: now } }]
  }, {
    $set: { emailState: 'SENDING', leaseId: randomUUID(), leaseUntil: new Date(+now + LEASE_MS) },
    $inc: { attempts: 1 }
  }, { sort: { availableAt: 1, _id: 1 }, returnDocument: 'after' });
  if (!job) return false;
  try {
    const user = await User.findById(job.userId).select('email');
    const event = await eligibleEvent(job, new Date());
    if (!event || !user || job.deadline <= new Date() || job.leaseUntil <= new Date()) await finish(job, 'SKIPPED');
    else {
      await send({ to: user.email, event, deadline: job.deadline });
      await finish(job, 'SENT', { sentAt: new Date() });
    }
  } catch (err) {
    const retryAt = new Date(Date.now() + 10000 * 2 ** (job.attempts - 1));
    if (job.deadline <= new Date()) await finish(job, 'SKIPPED');
    else if (err.permanent || job.attempts >= MAX_ATTEMPTS || retryAt >= job.deadline)
      await finish(job, 'FAILED');
    else await finish(job, 'RETRY', { availableAt: retryAt });
  }
  return true;
}

export function startEmailDispatch() {
  if (!emailEnabled()) return;
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      for (let i = 0; i < 5; i++) if (!(await dispatchOne())) break;
    } catch {
      console.error('Notification dispatch temporarily unavailable.');
    } finally { running = false; }
  }, 5000);
  timer.unref();
  return () => clearInterval(timer);
}
