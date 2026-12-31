import { createHash, randomBytes, randomUUID } from "node:crypto";

const prefix = "devforge:api:v1:";
const accountPrefix = `${prefix}account:`;
export const accountKey = owner => accountPrefix + owner;
const emailKey = email => `${prefix}email:${hashToken(email)}`;
const tokenKey = hash => `${prefix}token:${hash}`;

export const hashToken = value => createHash("sha256").update(value).digest("hex");
export const newToken = () => randomBytes(32).toString("base64url");

export function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  const [local, domain, extra] = email.split("@");
  if (email.length > 254 || !local || local.length > 64 || !domain || extra !== undefined) return null;
  if (!/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(local)) return null;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain)) return null;
  return email;
}

export function createAuthStore(redis) {
  return {
    async register(email, passwordHash, sessionSeconds) {
      const owner = `usr_${randomUUID()}`;
      const token = newToken();
      const createdAt = new Date().toISOString();
      const result = await redis.eval(`
        if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
        if redis.call('EXISTS', KEYS[2], KEYS[3]) ~= 0 then return -1 end
        redis.call('HSET', KEYS[2], 'email', ARGV[2], 'passwordHash', ARGV[3],
          'createdAt', ARGV[4], 'lastActivity', ARGV[4], 'status', 'active', 'sessionVersion', '0')
        redis.call('SET', KEYS[1], ARGV[1])
        redis.call('SET', KEYS[3], ARGV[1] .. ':0', 'EX', ARGV[5])
        return 1
      `, {
        keys: [emailKey(email), accountKey(owner), tokenKey(hashToken(token))],
        arguments: [owner, email, passwordHash, createdAt, String(sessionSeconds)],
      });
      if (result === -1) throw new Error("Account or token identifier collision");
      return result === 1 ? { owner, token } : null;
    },
    async accountForEmail(email) {
      const owner = await redis.get(emailKey(email));
      if (!owner) return null;
      const account = await redis.hGetAll(accountKey(owner));
      return account.email ? { ...account, owner } : null;
    },
    async issueSession({ owner, sessionVersion }, sessionSeconds) {
      const token = newToken();
      const result = await redis.eval(`
        if redis.call('HGET', KEYS[1], 'status') ~= 'active'
            or redis.call('HGET', KEYS[1], 'sessionVersion') ~= ARGV[2] then return 0 end
        if not redis.call('SET', KEYS[2], ARGV[1] .. ':' .. ARGV[2], 'EX', ARGV[3], 'NX') then return -1 end
        return 1
      `, {
        keys: [accountKey(owner), tokenKey(hashToken(token))],
        arguments: [owner, sessionVersion, String(sessionSeconds)],
      });
      if (result === -1) throw new Error("Token identifier collision");
      return result === 1 ? { owner, token } : null;
    },
    async tokenIdentity(hash) {
      const identity = await redis.eval(`
        local value = redis.call('GET', KEYS[1])
        if not value then return nil end
        local owner, version = string.match(value, '^([^:]+):(%d+)$')
        local account = ARGV[1] .. (owner or value)
        local status = redis.call('HGET', account, 'status')
        if status and status ~= 'active' then return nil end
        if version and (not status or redis.call('HGET', account, 'sessionVersion') ~= version) then return nil end
        local email = redis.call('HGET', account, 'email')
        if email then
          local previous = redis.call('HGET', account, 'lastActivity')
          if not previous or previous < ARGV[2] then redis.call('HSET', account, 'lastActivity', ARGV[3]) end
        end
        return {owner or value, email or '', version and '1' or '0'}
      `, {
        keys: [tokenKey(hash)],
        arguments: [accountPrefix, new Date(Date.now() - 60000).toISOString(), new Date().toISOString()],
      });
      if (!identity) return null;
      const [owner, email, session] = identity;
      return { owner, email: email || null, session: session === "1" };
    },
    issueToken: (hash, owner) => redis.set(tokenKey(hash), owner, { NX: true }),
    revokeToken: hash => redis.del(tokenKey(hash)),
    async manageAccount(email, action) {
      const owner = await redis.get(emailKey(email));
      if (!owner) return false;
      return Boolean(await redis.eval(`
        if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
        if ARGV[1] ~= 'revoke-sessions' then
          redis.call('HSET', KEYS[1], 'status', ARGV[1] == 'suspend' and 'suspended' or 'active')
        end
        redis.call('HINCRBY', KEYS[1], 'sessionVersion', 1)
        return 1
      `, { keys: [accountKey(owner)], arguments: [action] }));
    },
    async reserveAttempt(kind, ip, limit, windowSeconds) {
      const key = `${prefix}auth-rate:${kind}:${hashToken(ip)}`;
      const ticket = randomUUID();
      const wait = await redis.eval(`
        local time = redis.call('TIME')
        local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
        local window = tonumber(ARGV[2]) * 1000
        redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
        if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then
          local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
          return math.ceil((tonumber(oldest[2]) + window - now) / 1000)
        end
        redis.call('ZADD', KEYS[1], now, ARGV[3])
        redis.call('PEXPIRE', KEYS[1], window)
        return 0
      `, {
        keys: [key], arguments: [String(limit), String(windowSeconds), ticket],
      });
      return { wait, release: () => redis.zRem(key, ticket) };
    },
  };
}
