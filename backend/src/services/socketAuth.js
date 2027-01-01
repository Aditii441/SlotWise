import { activeSession } from '../auth.js';

export function socketToken(socket) {
  return socket.handshake.headers.cookie
    ?.split(';').map(x => x.trim()).find(x => x.startsWith('slotwise='))?.slice(9);
}
export async function authenticateSocket(socket, next) {
  try {
    const raw = socketToken(socket);
    const claims = raw ? await activeSession(raw) : null;
    if (raw && !claims) return next(new Error('Authentication required'));
    socket.data.session = claims;
    next();
  } catch {
    next(new Error('Authentication temporarily unavailable'));
  }
}
export async function checkSocket(socket) {
  const raw = socketToken(socket);
  if (!raw) return null;
  try {
    const claims = await activeSession(raw);
    if (claims) return claims.sub;
  } catch { /* Fail closed. */ }
  socket.disconnect(true);
  return null;
}
