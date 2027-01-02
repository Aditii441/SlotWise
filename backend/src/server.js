import 'dotenv/config';
import { createServer } from 'node:http';
import dns from 'node:dns';
import { Server } from 'socket.io';
import { app } from './app.js';
import { connect, Event } from './models/index.js';
import { authenticateSocket, checkSocket, socketToken } from './services/socketAuth.js';
import { startRedis } from './services/revocations.js';
import { startEmailDispatch } from './services/notifications.js';
const port = process.env.PORT || 5000;
if (
  !process.env.REDIS_URL ||
  !process.env.MONGODB_URI ||
  !process.env.JWT_SECRET ||
  process.env.JWT_SECRET.length < 32 ||
  process.env.JWT_SECRET === 'replace_with_random_secret_at_least_32_characters'
) {
  console.error('MONGODB_URI, JWT_SECRET (32+ characters), REDIS_URL are required.');
  process.exit(1);
}
try {
  if (process.env.NODE_ENV === 'production') {
    // Use the exact public frontend origin; never allow arbitrary origins.
    const origin = new URL(process.env.APP_ORIGIN);
    if (origin.protocol !== 'https:' || origin.origin !== process.env.APP_ORIGIN) {
      throw Error('APP_ORIGIN must be the exact HTTPS origin in production.');
    }
  }
  // Optional workaround for networks that refuse Atlas SRV lookups.
  // Leave unset to use the OS/hosting provider's normal DNS settings.
  const dnsServers = process.env.MONGODB_DNS_SERVERS?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (dnsServers?.length) dns.setServers(dnsServers);
  await connect(process.env.MONGODB_URI);
  startRedis(process.env.REDIS_URL);
  const server = createServer(app);
  const io = new Server(server, {
    allowRequest: (req, cb) =>
      cb(
        null,
        !req.headers.origin ||
          req.headers.origin === (process.env.APP_ORIGIN || 'http://localhost:5173')
      )
  });
  io.use(authenticateSocket);
  app.locals.disconnectSession = (jti) => {
    for (const socket of io.sockets.sockets.values())
      if (socket.data.session?.jti === jti) socket.disconnect(true);
  };
  io.on('connection', (socket) => {
    const claims = socket.data.session;
    const expiry = claims && setTimeout(() => socket.disconnect(true),
      Math.max(0, claims.exp * 1000 - Date.now()));
    const recheck = claims && setInterval(() => void checkSocket(socket), 60000);
    socket.on('disconnect', () => {
      clearTimeout(expiry);
      clearInterval(recheck);
    });
    socket.on('watch', async (payload, ack) => {
      try {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
        const { eventId, privateRoom = false } = payload;
        if (typeof privateRoom !== 'boolean') return;
        if (typeof eventId !== 'string' || !/^[a-f\d]{24}$/i.test(eventId)) return;
        const event = await Event.findById(eventId);
        if (!event) return;
        // Rooms contain invalidations only, not participant details.
        const uid = await checkSocket(socket);
        if (socketToken(socket) && !uid) return;
        if (privateRoom ? String(event.ownerUserId) !== uid : event.lifecycle === 'DRAFT') return;
        for (const room of socket.rooms) if (room !== socket.id) await socket.leave(room);
        await socket.join((privateRoom ? 'owner:' : 'public:') + eventId);
        if (typeof ack === 'function') ack({ ok: true });
      } catch {
        /* Polling remains authoritative. */
      }
    });
  });
  app.locals.invalidate = (eventId) => {
    io.to('public:' + eventId)
      .to('owner:' + eventId)
      .emit('invalidate', { eventId });
  };
  startEmailDispatch();
  server.listen(port, '0.0.0.0', () => console.log('SlotWise listening on port ' + port));
} catch (error) {
  // Do not print the URI, credentials or full database error.
  console.error(
    'Startup failed. Check APP_ORIGIN, MongoDB URI, REDIS_URL, network access and DNS settings.',
    error.name,
    error.code || error.cause?.code || ''
  );
  if (error.code === 'ECONNREFUSED' && error.syscall === 'querySrv') {
    console.error(
      'Atlas DNS lookup refused. Set MONGODB_DNS_SERVERS=8.8.8.8,8.8.4.4 in backend/.env.'
    );
  }
  process.exit(1);
}
