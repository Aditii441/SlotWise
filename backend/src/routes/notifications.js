import { Router } from 'express';
import { z } from 'zod';
import { auth } from '../auth.js';
import { Notification } from '../models/index.js';
import { eligibleEvent } from '../services/notifications.js';
import { fail } from '../services/transaction.js';
export const notifications = Router();
notifications.get('/', auth, async (req, res) => {
  const jobs = await Notification.find({
    userId: req.user.id, deadline: { $gt: new Date() }
  }).sort({ createdAt: -1 }).limit(30);
  const items = await Promise.all(jobs.map(async job => {
    const e = await eligibleEvent(job);
    return e && { id: job.id, title: e.title, slug: e.slug,
      deadline: job.deadline, read: Boolean(job.readAt), state: job.promotedState };
  }));
  res.json(items.filter(Boolean));
});
notifications.post('/:id/read', auth, async (req, res) => {
  const id = z.string().regex(/^[a-f\d]{24}$/i).parse(req.params.id);
  const result = await Notification.updateOne({ _id: id, userId: req.user.id },
    { $set: { readAt: new Date() } });
  if (!result.matchedCount) fail(404, 'NOT_FOUND', 'Notification not found.');
  res.json({ ok: true });
});
