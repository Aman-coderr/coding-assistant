import { agentContext } from "./agentLog.js";
import { BaseCheckpointSaver, WRITES_IDX_MAP, compareWritesSortKeys, copyCheckpoint, writesSortKey } from "@langchain/langgraph-checkpoint";
import { createClient } from "redis";

const key = threadId => `devforge:checkpoints:v1:${encodeURIComponent(threadId)}`;
const writesKey = (thread, ns, id) => `${key(thread)}:writes:${JSON.stringify([ns, id])}`;
const field = (...parts) => JSON.stringify(parts);

export class RedisCheckpointer extends BaseCheckpointSaver {
  constructor(client) {
    super();
    this.client = client;
  }

  async encode(value) {
    const [type, bytes] = await this.serde.dumpsTyped(value);
    return [type, Buffer.from(bytes).toString("base64")];
  }

  decode([type, data]) {
    return this.serde.loadsTyped(type, Buffer.from(data, "base64"));
  }

  async put(config, checkpoint, metadata) {
    const { thread_id, checkpoint_ns = "", checkpoint_id } = config.configurable;
    const [saved, meta] = await Promise.all([
      this.encode(copyCheckpoint(checkpoint)),
      this.encode(metadata),
    ]);
    const fields = {
      [field("latest", checkpoint_ns)]: checkpoint.id,
      [field("checkpoint", checkpoint_ns, checkpoint.id)]: JSON.stringify([saved, meta, checkpoint_id]),
    };
    const lease = agentContext()?.lease;
    if (lease) {
      const savedWithLease = await this.client.eval(`
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
        redis.call('HSET', KEYS[2], ARGV[2], ARGV[3], ARGV[4], ARGV[5])
        return 1
      `, {
        keys: [lease.key, key(thread_id)],
        arguments: [lease.token, ...Object.entries(fields).flat()],
      });
      if (!savedWithLease) throw new Error("Execution lease lost before checkpoint save");
    } else {
      await this.client.hSet(key(thread_id), fields);
    }
    return { configurable: { thread_id, checkpoint_ns, checkpoint_id: checkpoint.id } };
  }

  async putWrites(config, writes, taskId, taskPath = "") {
    const { thread_id, checkpoint_ns = "", checkpoint_id } = config.configurable;
    const hash = writesKey(thread_id, checkpoint_ns, checkpoint_id);
    const entries = await Promise.all(writes.map(async ([channel, value], index) => {
      const position = WRITES_IDX_MAP[channel] ?? index;
      return [position, channel, await this.encode(value)];
    }));
    if (!entries.length) return;
    const index = `${key(thread_id)}:write-keys`;
    const lease = agentContext()?.lease;
    const fields = entries.map(([position, channel, value]) => [
      position < 0 ? "HSET" : "HSETNX",
      field("write", checkpoint_ns, checkpoint_id, taskId, position),
      JSON.stringify([taskPath, channel, value]),
    ]);
    if (lease) {
      const saved = await this.client.eval(`
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
        redis.call('SADD', KEYS[3], KEYS[2])
        for i = 2, #ARGV, 3 do redis.call(ARGV[i], KEYS[2], ARGV[i + 1], ARGV[i + 2]) end
        return 1
      `, { keys: [lease.key, hash, index], arguments: [lease.token, ...fields.flat()] });
      if (!saved) throw new Error("Execution lease lost before recording pending writes");
      return;
    }
    const transaction = this.client.multi();
    transaction.sAdd(index, hash);
    for (const [command, name, data] of fields) {
      if (command === "HSET") transaction.hSet(hash, name, data);
      else transaction.hSetNX(hash, name, data);
    }
    await transaction.exec();
  }

  async getTuple(config) {
    const { thread_id, checkpoint_ns = "", checkpoint_id } = config.configurable ?? {};
    if (!thread_id) return undefined;
    const hash = key(thread_id);
    const id = checkpoint_id ?? await this.client.hGet(hash, field("latest", checkpoint_ns));
    if (!id) return undefined;
    const [record, writes] = await Promise.all([
      this.client.hGet(hash, field("checkpoint", checkpoint_ns, id)),
      this.client.hGetAll(writesKey(thread_id, checkpoint_ns, id)),
    ]);
    if (!record) return undefined;
    return this.tuple(thread_id, checkpoint_ns, id, record, Object.entries(writes));
  }

  async tuple(thread_id, checkpoint_ns, checkpoint_id, record, writes) {
    const [saved, meta, parent] = JSON.parse(record);
    const ordered = writes.map(([name, data]) => {
      const [, , , task, index] = JSON.parse(name);
      const [path, channel, value] = JSON.parse(data);
      return { task, channel, value, order: writesSortKey(path, task, index) };
    }).sort((a, b) => compareWritesSortKeys(a.order, b.order));
    const [checkpoint, metadata, pendingWrites] = await Promise.all([
      this.decode(saved),
      this.decode(meta),
      Promise.all(ordered.map(async ({ task, channel, value }) => [task, channel, await this.decode(value)])),
    ]);
    return {
      config: { configurable: { thread_id, checkpoint_ns, checkpoint_id } },
      checkpoint,
      metadata,
      pendingWrites,
      parentConfig: parent ? { configurable: { thread_id, checkpoint_ns, checkpoint_id: parent } } : undefined,
    };
  }

  async *list(config, { before, filter, limit = Infinity } = {}) {
    const { thread_id, checkpoint_ns, checkpoint_id } = config.configurable ?? {};
    if (!thread_id || limit <= 0) return;
    const records = Object.entries(await this.client.hGetAll(key(thread_id)))
      .filter(([name]) => name.startsWith('["checkpoint",'))
      .map(([name, value]) => [JSON.parse(name), value])
      .filter(([[, ns, id]]) => (checkpoint_ns === undefined || ns === checkpoint_ns)
        && (!checkpoint_id || id === checkpoint_id)
        && (!before?.configurable?.checkpoint_id || id < before.configurable.checkpoint_id))
      .sort(([[, , a]], [[, , b]]) => b.localeCompare(a));
    for (const [[, ns, id], record] of records) {
      const writes = await this.client.hGetAll(writesKey(thread_id, ns, id));
      const tuple = await this.tuple(thread_id, ns, id, record, Object.entries(writes));
      if (filter && !Object.entries(filter).every(([name, value]) => tuple.metadata[name] === value)) continue;
      yield tuple;
      if (--limit === 0) return;
    }
  }

  async deleteThread(threadId) {
    const hash = key(threadId);
    const writeKeys = await this.client.sMembers(`${hash}:write-keys`);
    await this.client.del([hash, `${hash}:write-keys`, ...writeKeys]);
  }

  async end() {
    if (this.client.isOpen) await this.client.quit();
  }
}

export async function connectCheckpointer(url) {
  if (!["redis:", "rediss:"].includes(new URL(url).protocol)) {
    throw new Error("REDIS_URL must be a Redis TCP URL (redis:// or rediss://)");
  }
  const client = createClient({
    url,
    disableOfflineQueue: true,
    socket: { connectTimeout: 5000, reconnectStrategy: retries => retries < 2 ? 200 * (retries + 1) : false },
  });
  client.on("error", error => {
    const code = /^[A-Z0-9_]+$/.test(error.code ?? "") ? ` (${error.code})` : "";
    console.error(`Redis connection error${code}`);
  });
  try {
    await client.connect();
    return new RedisCheckpointer(client);
  } catch {
    if (client.isOpen) await client.disconnect();
    throw new Error("Could not connect to Redis. Check REDIS_URL, TLS, and network access.");
  }
}
