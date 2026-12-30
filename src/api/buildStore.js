import { ResourceLimitError } from "../utils/resourcePolicy.js";
const prefix = "devforge:api:v1:";
const record = id => `${prefix}build:${id}`;
export const buildLeaseKey = id => `${record(id)}:lease`;
const events = id => `${record(id)}:events`;
const ownerKey = owner => `${prefix}owner:${encodeURIComponent(owner)}`;
const tokenKey = hash => `${prefix}token:${hash}`;

const globalActive = `${prefix}active`;
const userActive = owner => `${ownerKey(owner)}:active`;
const paused = `${prefix}paused`;
const sandboxRegistry = `${prefix}sandbox-cleanup`;
const redisTime = `
  local time = redis.call('TIME')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
`;

const admission = `
  ${redisTime}
  if ARGV[8] == 'false' or redis.call('EXISTS', KEYS[6]) == 1 then return -1 end
  if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
  redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
  redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', now)
  if redis.call('ZCARD', KEYS[3]) >= tonumber(ARGV[5]) then return -2 end
  if redis.call('ZCARD', KEYS[4]) >= tonumber(ARGV[6]) then return -3 end
  if ARGV[4] ~= '' then
    local day = math.floor(now / 86400000)
    local budget = tonumber(redis.call('GET', KEYS[7] .. day) or '0')
    if budget + tonumber(ARGV[9]) > tonumber(ARGV[10]) then return -4 end
    local dailyKey = KEYS[5] .. ':daily:' .. day
    if tonumber(redis.call('GET', dailyKey) or '0') >= tonumber(ARGV[7]) then
      return math.ceil(((day + 1) * 86400000 - now) / 1000) + 1
    end
    redis.call('INCR', dailyKey)
    redis.call('PEXPIREAT', dailyKey, (day + 1) * 86400000)
    redis.call('HSET', KEYS[1], 'data', ARGV[4])
    redis.call('ZADD', KEYS[5], now, ARGV[1])
    redis.call('ZREMRANGEBYRANK', KEYS[5], 0, -51)
  end
  local duration = tonumber(ARGV[3])
  redis.call('SET', KEYS[2], ARGV[2], 'PX', duration)
  redis.call('ZADD', KEYS[3], now + duration, ARGV[1])
  redis.call('ZADD', KEYS[4], now + duration, ARGV[1])
  redis.call('PEXPIRE', KEYS[4], duration * 2)
  return 1
`;

const append = `
  local event = cjson.decode(ARGV[3])
  local sequence = redis.call('HINCRBY', KEYS[1], 'sequence', 1)
  event.id = sequence
  redis.call('ZADD', KEYS[3], sequence, cjson.encode(event))
  redis.call('ZREMRANGEBYRANK', KEYS[3], 0, -201)
  redis.call('EXPIRE', KEYS[3], 86400)
`;

// Change lifecycle state and append its notification atomically under the lease.
const transition = `
  if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
  if ARGV[4] == 'reject_cancel' and redis.call('HGET', KEYS[1], 'cancel') == '1' then return -1 end
  if ARGV[2] ~= '' then
    local existing = redis.call('HGET', KEYS[1], 'data')
    if existing then
      local status = cjson.decode(existing).status
      if status == 'completed' or status == 'failed' or status == 'cancelled' then return 0 end
    end
    redis.call('HSET', KEYS[1], 'data', ARGV[2])
  end
  ${append}
  return 1
`;

const reconcile = `
  local data = redis.call('HGET', KEYS[1], 'data')
  if not data then return nil end
  local build = cjson.decode(data)
  if build.status ~= 'running' or redis.call('EXISTS', KEYS[2]) == 1 then return data end
  local cancelled = redis.call('HGET', KEYS[1], 'cancel') == '1'
  build.status = cancelled and 'cancelled' or 'interrupted'
  build.message = cancelled and 'Build cancelled' or 'Execution lease expired; resume this build to continue'
  build.updatedAt = ARGV[1]
  data = cjson.encode(build)
  redis.call('HSET', KEYS[1], 'data', data)
  local event = { buildId = build.id, type = 'build_' .. build.status, message = build.message }
  local sequence = redis.call('HINCRBY', KEYS[1], 'sequence', 1)
  event.id = sequence
  redis.call('ZADD', KEYS[3], sequence, cjson.encode(event))
  redis.call('ZREMRANGEBYRANK', KEYS[3], 0, -201)
  redis.call('EXPIRE', KEYS[3], 86400)
  return data
`;

export function createBuildStore(redis, leaseMs = 45000, policy = {}) {
  const { enabled = true, global = 2, perUser = 1, daily = 2, api = 120,
    sandboxBudgetMs = 7200000, sandboxReservationMs = 1200000, llmTokens = 120000, orphanGraceMs = 120000 } = policy;
  async function admit(build, token, fresh = false) {
    const result = await redis.eval(admission, {
      keys: [record(build.id), buildLeaseKey(build.id), globalActive, userActive(build.owner), ownerKey(build.owner), paused, `${prefix}sandbox-ms:`],
      arguments: [build.id, token, String(leaseMs), fresh ? JSON.stringify(build) : "", String(global), String(perUser), String(daily), String(enabled), String(sandboxReservationMs), String(sandboxBudgetMs)],
    });
    if (result === -1) throw new ResourceLimitError("Builds are temporarily paused", 60, 503);
    if (result === -2) throw new ResourceLimitError("All build slots are currently in use");
    if (result === -4) throw new ResourceLimitError("The daily sandbox budget is exhausted");
    if (result === -3) throw new ResourceLimitError("You already have the maximum number of active builds");
    if (result > 1) throw new ResourceLimitError("Your daily build limit has been reached", result - 1);
    return result === 1;
  }
  const keys = id => [record(id), buildLeaseKey(id), events(id)];
  return {
    admit,
    async allowRequest(owner) {
      return redis.eval(`
        local requests = redis.call('INCR', KEYS[1])
        if requests == 1 then redis.call('EXPIRE', KEYS[1], 60) end
        if requests <= tonumber(ARGV[1]) then return 0 end
        return math.max(1, redis.call('TTL', KEYS[1]))
      `, { keys: [`${ownerKey(owner)}:requests`], arguments: [String(api)] });
    },
    async reserveSandbox(id, token, duration) {
      const result = await redis.eval(`
        ${redisTime}
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
        if ARGV[4] == 'false' or redis.call('EXISTS', KEYS[2]) == 1 then return -1 end
        local day = math.floor(now / 86400000)
        local key = KEYS[3] .. day
        if tonumber(redis.call('GET', key) or '0') + tonumber(ARGV[2]) > tonumber(ARGV[3]) then return -2 end
        redis.call('INCRBY', key, ARGV[2])
        redis.call('PEXPIREAT', key, (day + 1) * 86400000)
        return 1
      `, { keys: [buildLeaseKey(id), paused, `${prefix}sandbox-ms:`], arguments: [token, String(duration), String(sandboxBudgetMs), String(enabled)] });
      if (result === -1) throw new ResourceLimitError("Builds are temporarily paused", 60, 503);
      if (result === -2) throw new ResourceLimitError("The daily sandbox budget is exhausted");
      if (!result) throw new Error("Execution lease lost before sandbox allocation");
    },
    async reserveTokens(id, token, input, output) {
      const remaining = await redis.eval(`
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return -1 end
        local used = tonumber(redis.call('GET', KEYS[2]) or '0')
        local input = tonumber(ARGV[2])
        local output = math.min(tonumber(ARGV[3]), math.floor((tonumber(ARGV[4]) - used - input) / 2))
        if output < 128 then return 0 end
        redis.call('INCRBY', KEYS[2], input + output * 2)
        return output
      `, { keys: [buildLeaseKey(id), `${record(id)}:tokens`], arguments: [token, String(input), String(output), String(llmTokens)] });
      if (remaining < 0) throw new Error("Execution lease lost before model invocation");
      if (!remaining) throw new Error("LLM_TOKEN_LIMIT: The build exceeded its model token budget");
      return remaining;
    },
    async settleTokens(id, token, unused) {
      if (!unused) return;
      await redis.eval(`
        if redis.call('GET', KEYS[1]) == ARGV[1] then
          redis.call('DECRBY', KEYS[2], ARGV[2])
        end
        return 1
      `, { keys: [buildLeaseKey(id), `${record(id)}:tokens`], arguments: [token, String(unused)] });
    },
    async trackSandbox(id, sandboxId) {
      await redis.zAdd(sandboxRegistry, [{ score: Date.now() + orphanGraceMs, value: JSON.stringify([id, sandboxId]) }]);
    },
    async forgetSandbox(id, sandboxId) {
      await redis.zRem(sandboxRegistry, JSON.stringify([id, sandboxId]));
    },
    async orphanCandidates() {
      const members = await redis.zRangeByScore(sandboxRegistry, "-inf", Date.now(), { LIMIT: { offset: 0, count: 10 } });
      return members.map(member => JSON.parse(member));
    },
    async deferSandbox(id, sandboxId, until = Date.now() + 60000) {
      await redis.zAdd(sandboxRegistry, [{ score: until, value: JSON.stringify([id, sandboxId]) }]);
    },
    async setPaused(value) {
      if (value) await redis.set(paused, "1");
      else await redis.del(paused);
    },
    async get(id) {
      const data = await redis.hGet(record(id), "data");
      return data ? JSON.parse(data) : null;
    },
    async reconcile(id) {
      const data = await redis.eval(reconcile, { keys: keys(id), arguments: [new Date().toISOString()] });
      return data ? JSON.parse(data) : null;
    },
    async poll(id, cursor) {
      const [data, entries] = await redis.eval(`
        local function state()
          ${reconcile}
        end
        return {state(), redis.call('ZRANGEBYSCORE', KEYS[3], '(' .. ARGV[2], '+inf')}
      `, { keys: keys(id), arguments: [new Date().toISOString(), String(cursor)] });
      return { build: data ? JSON.parse(data) : null, events: entries.map(entry => JSON.parse(entry)) };
    },
    async history(owner) {
      const ids = await redis.zRange(ownerKey(owner), 0, 49, { REV: true });
      return Promise.all(ids.map(id => this.reconcile(id)));
    },
    async acquire(id, token) {
      return (await redis.set(buildLeaseKey(id), token, { NX: true, PX: leaseMs })) === "OK";
    },
    async renew(id, token, owner, sandboxId) {
      if (!owner) return redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end return 0", {
        keys: [buildLeaseKey(id)], arguments: [token, String(leaseMs)],
      });
      return redis.eval(`
        ${redisTime}
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
        local duration = tonumber(ARGV[2])
        redis.call('PEXPIRE', KEYS[1], duration)
        redis.call('ZADD', KEYS[2], now + duration, ARGV[3])
        redis.call('ZADD', KEYS[3], now + duration, ARGV[3])
        redis.call('PEXPIRE', KEYS[3], duration * 2)
        if ARGV[4] ~= '' then redis.call('ZADD', KEYS[4], now + tonumber(ARGV[5]), ARGV[4]) end
        return 1
      `, {
        keys: [buildLeaseKey(id), globalActive, userActive(owner), sandboxRegistry],
        arguments: [token, String(leaseMs), id, sandboxId ? JSON.stringify([id, sandboxId]) : "", String(orphanGraceMs)],
      });
    },
    async release(id, token, owner) {
      const keys = owner ? [buildLeaseKey(id), globalActive, userActive(owner)] : [buildLeaseKey(id)];
      return redis.eval(`
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
        if #KEYS == 3 then
          redis.call('ZREM', KEYS[2], ARGV[2])
          redis.call('ZREM', KEYS[3], ARGV[2])
        end
        return redis.call('DEL', KEYS[1])
      `, { keys, arguments: [token, id] });
    },
    async save(id, token, build, event, rejectCancel = false) {
      return redis.eval(transition, {
        keys: keys(id),
        arguments: [token, build ? JSON.stringify(build) : "", JSON.stringify({ ...event, buildId: id }), rejectCancel ? "reject_cancel" : ""],
      });
    },
    async requestCancel(id) {
      return redis.eval(`
        local data = redis.call('HGET', KEYS[1], 'data')
        if not data then return 0 end
        local status = cjson.decode(data).status
        if status == 'completed' or status == 'failed' or status == 'cancelled' then return 0 end
        redis.call('HSET', KEYS[1], 'cancel', '1')
        return 1
      `, { keys: [record(id)], arguments: [] });
    },
    async cancelRequested(id) {
      return await redis.hGet(record(id), "cancel") === "1";
    },
    async eventsAfter(id, cursor) {
      const entries = await redis.zRangeByScore(events(id), `(${cursor}`, "+inf");
      return entries.map(entry => JSON.parse(entry));
    },
    ownerForToken: hash => redis.get(tokenKey(hash)),
    issueToken: (hash, owner) => redis.set(tokenKey(hash), owner, { NX: true }),
    revokeToken: hash => redis.del(tokenKey(hash)),
  };
}
