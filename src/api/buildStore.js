import { ResourceLimitError, resourcePolicy } from "../utils/resourcePolicy.js";
import { accountKey, createAuthStore } from "./authStore.js";
const prefix = "devforge:api:v1:";
const record = id => `${prefix}build:${id}`;
export const buildLeaseKey = id => `${record(id)}:lease`;
const events = id => `${record(id)}:events`;
const ownerKey = owner => `${prefix}owner:${encodeURIComponent(owner)}`;
const statsKey = owner => `${ownerKey(owner)}:usage`;
const dailyBuilds = `${prefix}daily-builds:`;
const dailySandbox = `${prefix}sandbox-ms:`;
const dailyTokens = `${prefix}daily-tokens:`;
const minimumModelOutputTokens = 128;

const globalActive = `${prefix}active`;
const userActive = owner => `${ownerKey(owner)}:active`;
const paused = `${prefix}paused`;
const sandboxRegistry = `${prefix}sandbox-cleanup`;
const redisTime = `
  local time = redis.call('TIME')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
`;
const utcDay = `
  ${redisTime}
  local day = math.floor(now / 86400000)
  local dayEnd = (day + 1) * 86400000
  local retryAfter = math.ceil((dayEnd - now) / 1000)
`;

const admission = `
  ${utcDay}
  if ARGV[8] == 'false' or redis.call('EXISTS', KEYS[6]) == 1 then return -1 end
  if redis.call('HGET', KEYS[11], 'status') == 'suspended' then return -5 end
  if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
  redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
  redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', now)
  if redis.call('ZCARD', KEYS[3]) >= tonumber(ARGV[5]) then return -2 end
  if redis.call('ZCARD', KEYS[4]) >= tonumber(ARGV[6]) then return -3 end
  if ARGV[13] == 'true' and tonumber(redis.call('GET', KEYS[9] .. day) or '0') + ${minimumModelOutputTokens * 2} > tonumber(ARGV[12]) then
    return {-7, retryAfter}
  end
  if ARGV[4] ~= '' then
    local budget = tonumber(redis.call('GET', KEYS[7] .. day) or '0')
    if budget + tonumber(ARGV[9]) > tonumber(ARGV[10]) then return {-4, retryAfter} end
    local dailyKey = KEYS[5] .. ':daily:' .. day
    local globalDailyKey = KEYS[8] .. day
    if ARGV[14] == 'true' then
      if tonumber(redis.call('GET', dailyKey) or '0') >= tonumber(ARGV[7]) then
        return {-8, retryAfter}
      end
      if tonumber(redis.call('GET', globalDailyKey) or '0') >= tonumber(ARGV[11]) then
        return {-6, retryAfter}
      end
    end
    redis.call('INCR', globalDailyKey)
    redis.call('PEXPIREAT', globalDailyKey, dayEnd)
    redis.call('INCR', dailyKey)
    redis.call('PEXPIREAT', dailyKey, dayEnd)
    redis.call('HINCRBY', KEYS[10], 'builds', 1)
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
  const { enabled, global, perUser, dailyBuildLimitsEnabled, daily, globalDaily, api, sandboxBudgetMs, sandboxPerBuildMs,
    sandboxReservationMs = 1200000, llmTokenLimitsEnabled, llmTokens, globalLlmTokens, orphanGraceMs } = { ...resourcePolicy(), ...policy };
  async function admit(build, token, fresh = false) {
    const outcome = await redis.eval(admission, {
      keys: [
        record(build.id), buildLeaseKey(build.id), globalActive, userActive(build.owner), ownerKey(build.owner),
        paused, dailySandbox, dailyBuilds, dailyTokens, statsKey(build.owner), accountKey(build.owner),
      ],
      arguments: [
        build.id, token, String(leaseMs), fresh ? JSON.stringify(build) : "", String(global), String(perUser),
        String(daily), String(enabled), String(sandboxReservationMs), String(sandboxBudgetMs), String(globalDaily),
        String(globalLlmTokens), String(llmTokenLimitsEnabled), String(dailyBuildLimitsEnabled),
      ],
    });
    const [result, retryAfter] = Array.isArray(outcome) ? outcome : [outcome];
    if (result === -1) throw new ResourceLimitError("Builds are temporarily paused", 60, 503);
    if (result === -2) throw new ResourceLimitError("All build slots are currently in use");
    if (result === -4) throw new ResourceLimitError("The daily sandbox budget is exhausted", retryAfter);
    if (result === -3) throw new ResourceLimitError("You already have the maximum number of active builds");
    if (result === -5) throw new ResourceLimitError("Account suspended", 60, 403);
    if (result === -6) throw new ResourceLimitError("The global daily build limit has been reached", retryAfter);
    if (result === -7) throw new ResourceLimitError("The global daily model token budget is exhausted", retryAfter);
    if (result === -8) throw new ResourceLimitError("Your daily build limit has been reached", retryAfter);
    return result === 1;
  }
  const keys = id => [record(id), buildLeaseKey(id), events(id)];
  return {
    ...createAuthStore(redis),
    admit,
    async usage(owner) {
      const [buildsUsedToday, activeBuilds, totalBuilds, llmTokens, sandboxReservedMs] = await redis.eval(`
        ${utcDay}
        redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
        local stats = redis.call('HMGET', KEYS[3], 'builds', 'llmTokens', 'sandboxReservedMs')
        return {tonumber(redis.call('GET', KEYS[1] .. day) or '0'), redis.call('ZCARD', KEYS[2]),
          tonumber(stats[1] or '0'), tonumber(stats[2] or '0'), tonumber(stats[3] or '0')}
      `, { keys: [`${ownerKey(owner)}:daily:`, userActive(owner), statsKey(owner)], arguments: [] });
      return {
        buildsUsedToday,
        dailyBuildLimit: dailyBuildLimitsEnabled ? daily : null,
        remainingBuilds: dailyBuildLimitsEnabled ? Math.max(0, daily - buildsUsedToday) : null,
        activeBuilds, totalBuilds, llmTokens, sandboxReservedMs,
      };
    },
    async allowRequest(owner) {
      return redis.eval(`
        local requests = redis.call('INCR', KEYS[1])
        if requests == 1 then redis.call('EXPIRE', KEYS[1], 60) end
        if requests <= tonumber(ARGV[1]) then return 0 end
        return math.max(1, redis.call('TTL', KEYS[1]))
      `, { keys: [`${ownerKey(owner)}:requests`], arguments: [String(api)] });
    },
    async reserveSandbox(id, token, duration, owner) {
      const result = await redis.eval(`
        ${utcDay}
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
        if ARGV[4] == 'false' or redis.call('EXISTS', KEYS[2]) == 1 then return -1 end
        local key = KEYS[3] .. day
        if tonumber(redis.call('GET', key) or '0') + tonumber(ARGV[2]) > tonumber(ARGV[3]) then return -2 end
        if tonumber(redis.call('GET', KEYS[4]) or '0') + tonumber(ARGV[2]) > tonumber(ARGV[5]) then return -3 end
        redis.call('INCRBY', key, ARGV[2])
        redis.call('PEXPIREAT', key, dayEnd)
        redis.call('INCRBY', KEYS[4], ARGV[2])
        redis.call('HINCRBY', KEYS[5], 'sandboxReservedMs', ARGV[2])
        return 1
      `, {
        keys: [buildLeaseKey(id), paused, dailySandbox, `${record(id)}:sandbox-ms`, statsKey(owner)],
        arguments: [token, String(duration), String(sandboxBudgetMs), String(enabled), String(sandboxPerBuildMs)],
      });
      if (result === -1) throw new ResourceLimitError("Builds are temporarily paused", 60, 503);
      if (result === -2) throw new ResourceLimitError("The daily sandbox budget is exhausted");
      if (result === -3) throw new ResourceLimitError("The build's sandbox runtime budget is exhausted");
      if (!result) throw new Error("Execution lease lost before sandbox allocation");
    },
    async reserveTokens(id, token, input, output, owner) {
      const [remaining, day] = await redis.eval(`
        ${utcDay}
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return {-1, day} end
        local globalKey = KEYS[3] .. day
        local input = tonumber(ARGV[2])
        local output = tonumber(ARGV[3])
        if ARGV[6] == 'true' then
          local used = tonumber(redis.call('GET', KEYS[2]) or '0')
          local globalUsed = tonumber(redis.call('GET', globalKey) or '0')
          local available = math.min(tonumber(ARGV[4]) - used, tonumber(ARGV[5]) - globalUsed)
          output = math.min(output, math.floor((available - input) / 2))
        end
        if output < ${minimumModelOutputTokens} then return {0, day} end
        local reserved = input + output * 2
        redis.call('INCRBY', KEYS[2], reserved)
        redis.call('INCRBY', globalKey, reserved)
        redis.call('PEXPIREAT', globalKey, dayEnd)
        redis.call('HINCRBY', KEYS[4], 'llmTokens', reserved)
        return {output, day}
      `, {
        keys: [buildLeaseKey(id), `${record(id)}:tokens`, dailyTokens, statsKey(owner)],
        arguments: [token, String(input), String(output), String(llmTokens), String(globalLlmTokens), String(llmTokenLimitsEnabled)],
      });
      if (remaining === -1) throw new Error("Execution lease lost before model invocation");
      if (!remaining) throw new Error("LLM_TOKEN_LIMIT: The build exceeded its model token budget");
      return { maxOutputTokens: remaining, day };
    },
    async settleTokens(id, token, unused, day, owner) {
      if (!unused) return;
      await redis.eval(`
        if redis.call('GET', KEYS[1]) == ARGV[1] then
          redis.call('DECRBY', KEYS[2], ARGV[2])
          if redis.call('EXISTS', KEYS[3]) == 1 then redis.call('DECRBY', KEYS[3], ARGV[2]) end
          redis.call('HINCRBY', KEYS[4], 'llmTokens', -tonumber(ARGV[2]))
        end
        return 1
      `, {
        keys: [buildLeaseKey(id), `${record(id)}:tokens`, dailyTokens + day, statsKey(owner)],
        arguments: [token, String(unused)],
      });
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
  };
}
