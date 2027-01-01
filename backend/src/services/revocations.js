import { createClient } from 'redis';
import { fail } from './transaction.js';

const prefix = 'slotwise:revoked:';
function unavailable() {
  fail(503, 'AUTH_UNAVAILABLE', 'Authentication is temporarily unavailable. Please retry.');
}

// One reusable Redis connection. Commands fail closed during a disconnect;
// no offline queue can delay an authentication decision until reconnection.
export function createRedisStore(client) {
  async function command(args) {
    try {
      if (!client.isReady) return unavailable();
      return await client.sendCommand(args, { timeout: 4000, rejectInFlight: true });
    } catch {
      unavailable();
    }
  }
  return {
    async ready() {
      if (await command(['PING']) !== 'PONG') unavailable();
    },
    async isRevoked(jti) {
      const value = await command(['GET', prefix + jti]);
      if (value !== null && value !== '1') unavailable();
      return value !== null;
    },
    async revoke(jti, ttl) {
      if (ttl > 0 && await command(['SET', prefix + jti, '1', 'EX', String(ttl)]) !== 'OK')
        unavailable();
    }
  };
}

let store, override;
export function startRedis(url) {
  let endpoint;
  try {
    endpoint = new URL(url);
    if (!['redis:', 'rediss:'].includes(endpoint.protocol) || !endpoint.hostname)
      throw Error('Invalid Redis URL');
  } catch {
    throw Error('REDIS_URL must be a valid redis:// or rediss:// connection URL.');
  }

  const client = createClient({
    url,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: 4000,
      reconnectStrategy: retries => Math.min(250 * 2 ** Math.min(retries, 5), 5000)
    }
  });
  // Never log connection URLs, credentials or provider error details.
  let warned = false;
  client.on('error', () => {
    if (!warned) console.error('Redis unavailable; authentication will fail closed.');
    warned = true;
  });
  client.on('ready', () => {
    warned = false;
    console.log('Redis connected.');
  });
  store = createRedisStore(client);
  // The public application can start during an outage; auth requires Redis.
  void client.connect().catch(() => {
    if (!warned) console.error('Redis connection failed; authentication is unavailable.');
  });
  return client;
}

export function setRevocationStoreForTests(testStore) {
  override = testStore;
}
export function revocations() {
  if (!override && !store) unavailable();
  return override || store;
}
