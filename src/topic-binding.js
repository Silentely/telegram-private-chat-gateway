import { createD1Storage } from './storage/d1-storage.js';

const LEGACY_SCAN_LIMIT = 200;
const LEGACY_MISS_TTL_MS = 5 * 60 * 1000;
const LEGACY_MISS_LIMIT = 1000;

/**
 * 合并 D1 话题状态与旧 KV 记录：D1 已绑定时以 D1 为准，仅在 D1 尚无话题状态时回退旧 KV。
 * @returns {{thread_id:number, title:string|null, closed:boolean}|null}
 */
export function resolveTopicRecord(user, legacy) {
  const legacyFallback = !user || (!user.topicId && !user.topicState);
  const topicId = user?.topicId ?? (legacyFallback ? legacy?.thread_id : null);
  if (!topicId) return null;
  const matchesLegacy = String(legacy?.thread_id) === String(topicId);
  return {
    thread_id: Number(topicId),
    title: matchesLegacy ? (legacy?.title ?? null) : null,
    closed: user?.topicState === 'closed' || (user?.topicState == null && (
      user?.status === 'closed' || (matchesLegacy && Boolean(legacy?.closed))
    )),
  };
}

export function createTopicBinding({ safeGetJSON, logger }) {
  const legacyMisses = new WeakMap();
  async function read(env, userId) {
    const storage = createD1Storage(env.TG_BOT_DB);
    let [user, legacy] = await Promise.all([
      storage.getUser(userId),
      safeGetJSON(env, `user:${userId}`, null),
    ]);
    if (!user?.topicId && !user?.topicState && legacy?.thread_id) {
      if (!user) await storage.ensureUser({ userId });
      user = await storage.adoptLegacyTopic(userId, legacy.thread_id, Boolean(legacy.closed));
      if (!user?.topicId) return null;
    }
    return resolveTopicRecord(user, legacy);
  }

  async function resolveUser(env, topicId) {
    const storage = createD1Storage(env.TG_BOT_DB);
    const user = await storage.findUserByTopic(topicId);
    if (user) return Number(user.userId);

    const mapped = await env.TOPIC_MAP.get(`thread:${topicId}`);
    if (mapped && Number((await read(env, mapped))?.thread_id) === Number(topicId)) return Number(mapped);

    // 只缓存旧 KV 扫描的未命中，D1 和反向键始终优先查询。
    let misses = legacyMisses.get(env.TOPIC_MAP);
    if (!misses) {
      misses = new Map();
      legacyMisses.set(env.TOPIC_MAP, misses);
    }
    const key = String(topicId);
    const now = Date.now();
    if ((misses.get(key) ?? 0) > now) return null;

    const { keys = [] } = await env.TOPIC_MAP.list({ prefix: 'user:', limit: LEGACY_SCAN_LIMIT });
    for (let index = 0; index < keys.length; index += 20) {
      const candidates = await Promise.all(keys.slice(index, index + 20).map(async ({ name }) => {
        const legacy = await safeGetJSON(env, name, null);
        return Number(legacy?.thread_id) === Number(topicId) ? name.slice(5) : null;
      }));
      for (const userId of candidates.filter(Boolean)) {
        if (Number((await read(env, userId))?.thread_id) === Number(topicId)) return Number(userId);
      }
    }
    misses.delete(key);
    misses.set(key, now + LEGACY_MISS_TTL_MS);
    if (misses.size > LEGACY_MISS_LIMIT) misses.delete(misses.keys().next().value);
    return null;
  }

  async function cache(env, userId, record) {
    try {
      await env.TOPIC_MAP.put(`user:${userId}`, JSON.stringify(record));
      await env.TOPIC_MAP.put(`thread:${record.thread_id}`, String(userId));
    } catch (error) {
      logger.warn('topic_cache_update_failed', { userId, topicId: record.thread_id, error: error?.message });
    }
  }

  async function setClosed(env, userId, topicId, closed) {
    const record = await read(env, userId);
    if (record?.thread_id !== Number(topicId)) return false;
    const updated = await createD1Storage(env.TG_BOT_DB).setTopicClosed(userId, topicId, closed);
    if (updated) await cache(env, userId, { ...record, closed });
    return updated;
  }

  async function* listForCleanup(env, limit) {
    const storage = createD1Storage(env.TG_BOT_DB);
    let after = '';
    while (true) {
      const ids = await storage.listBoundTopicUsers(after, limit);
      if (!ids.length) break;
      yield ids;
      after = ids.at(-1);
      if (ids.length < limit) break;
    }
    let cursor;
    do {
      const page = await env.TOPIC_MAP.list({ prefix: 'user:', limit: Math.min(limit, 30), cursor });
      const ids = (page.keys || []).map(({ name }) => name.slice(5));
      const users = await storage.getUsersByIds(ids);
      const legacyIds = ids.filter(userId => {
        const user = users.get(userId);
        return !user?.topicId && !user?.topicState;
      });
      if (legacyIds.length) yield legacyIds;
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }

  return { read, resolveUser, cache, setClosed, listForCleanup };
}
