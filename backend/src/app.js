import express from 'express';
import mongoose from 'mongoose';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { ZodError } from 'zod';
import { notifications } from './routes/notifications.js';
import { authRoutes } from './auth.js';
import { events, bookings } from './routes/events.js';
export const app = express();
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        connectSrc: ["'self'", 'ws:', 'wss:'],
        mediaSrc: ["'self'", 'blob:']
      }
    }
  })
);
app.use(express.json({ limit: '32kb' }), cookieParser());
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.get('Origin');
    const allowed = process.env.APP_ORIGIN || 'http://localhost:5173';
    if (origin && origin !== allowed)
      return res.status(403).json({ code: 'ORIGIN', message: 'Request origin not allowed.' });
    if (req.get('Sec-Fetch-Site') === 'cross-site')
      return res.status(403).json({ code: 'ORIGIN', message: 'Cross-site request not allowed.' });
    if (!req.is('application/json'))
      return res.status(415).json({ code: 'CONTENT_TYPE', message: 'Expected JSON.' });
  }
  next();
});
app.get('/api/health', (_req, res) =>
  res
    .status(mongoose.connection.readyState === 1 ? 200 : 503)
    .json({ ready: mongoose.connection.readyState === 1 })
);
app.use('/api/auth', authRoutes);
app.use('/api/events', events);
app.use('/api/bookings', bookings);
app.use('/api/notifications', notifications);
app.use('/api', (_req, res) =>
  res.status(404).json({ code: 'NOT_FOUND', message: 'Endpoint not found.' })
);
const dist = fileURLToPath(new URL('../../frontend/dist/', import.meta.url));
if (existsSync(path.join(dist, 'index.html'))) {
  app.use(express.static(dist));
  app.get('/{*path}', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof ZodError)
    return res
      .status(422)
      .json({ code: 'INVALID_INPUT', message: err.issues[0]?.message || 'Invalid input.' });
  if (err.code === 11000)
    return res.status(409).json({ code: 'DUPLICATE', message: 'This record already exists.' });
  if (err.status && err.code)
    return res.status(err.status).json({ code: err.code, message: err.message });
  if (
    err.name?.includes('Timeout') ||
    err.hasErrorLabel?.('TransientTransactionError') ||
    err.hasErrorLabel?.('UnknownTransactionCommitResult')
  )
    return res.status(503).json({ code: 'RETRY', message: 'Temporary contention. Please retry.' });
  if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')
    return res
      .status(err.status || 400)
      .json({ code: 'INVALID_BODY', message: 'Invalid request body.' });
  console.error('Request failed:', err.name);
  res.status(500).json({ code: 'SERVER_ERROR', message: 'Something went wrong. Please retry.' });
});
