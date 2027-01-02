import { randomUUID } from 'node:crypto';
import { revocations } from './services/revocations.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { User } from './models/index.js';
import { fail } from './services/transaction.js';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
const credentials = z.object({
  email: z
    .string()
    .trim()
    .email()
    .max(254)
    .transform((s) => s.toLowerCase()),
  password: z.string().min(8).max(72)
});
const registration = credentials.extend({ name: z.string().trim().min(2).max(100) });
export const profile = (u) => ({ id: u.id, name: u.name, email: u.email });
export const secret = () => process.env.JWT_SECRET;
export function tokenSession(token) {
  try {
    const claims = jwt.verify(token, secret(), { algorithms: ['HS256'] });
    if (typeof claims.sub !== 'string' || !/^[a-f\d]{24}$/i.test(claims.sub) ||
        typeof claims.jti !== 'string' || !/^[a-f\d-]{36}$/i.test(claims.jti) ||
        !Number.isInteger(claims.exp)) return null;
    return claims;
  } catch {
    return null;
  }
}
export async function activeSession(token) {
  const claims = tokenSession(token);
  if (!claims || await revocations().isRevoked(claims.jti)) return null;
  return claims.exp > Math.floor(Date.now() / 1000) ? claims : null;
}
export async function auth(req, res, next) {
  const session = await activeSession(req.cookies.slotwise);
  if (!session) fail(401, 'AUTH_REQUIRED', 'Sign in to continue.');
  const user = await User.findById(session.sub);
  if (!user) fail(401, 'AUTH_REQUIRED', 'Sign in to continue.');
  req.user = user;
  next();
}
const cookieOptions = () => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
  path: '/'
});
function sign(res, user) {
  const token = jwt.sign({}, secret(), {
    subject: user.id,
    jwtid: randomUUID(),
    expiresIn: '24h',
    algorithm: 'HS256'
  });
  res.cookie('slotwise', token, { ...cookieOptions(), maxAge: 86400000 });
  return res.json(profile(user));
}
export const authRoutes = Router();
const limiter = rateLimit({
  windowMs: 60000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { code: 'RATE_LIMIT', message: 'Too many authentication attempts. Try again shortly.' }
});
authRoutes.post('/register', limiter, async (req, res) => {
  const data = registration.parse(req.body);
  if (Buffer.byteLength(data.password) > 72)
    fail(422, 'INVALID_PASSWORD', 'Password must be at most 72 bytes.');
  await revocations().ready();
  const user = await User.create({
    name: data.name,
    email: data.email,
    passwordHash: await bcrypt.hash(data.password, 10)
  });
  return sign(res, user);
});
authRoutes.post('/login', limiter, async (req, res) => {
  const data = credentials.parse(req.body);
  if (Buffer.byteLength(data.password) > 72)
    fail(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  const user = await User.findOne({ email: data.email }).select('+passwordHash');
  if (!user || !(await bcrypt.compare(data.password, user.passwordHash)))
    fail(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  await revocations().ready();
  return sign(res, user);
});
authRoutes.post('/logout', async (req, res) => {
  const claims = tokenSession(req.cookies.slotwise);
  if (claims) {
    await revocations().revoke(claims.jti, claims.exp - Math.floor(Date.now() / 1000));
    req.app.locals.disconnectSession?.(claims.jti);
  }
  res.clearCookie('slotwise', cookieOptions());
  res.json({ ok: true });
});
authRoutes.get('/me', auth, (req, res) => res.json(profile(req.user)));
