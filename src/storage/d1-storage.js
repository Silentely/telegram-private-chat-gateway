import { MESSAGE_LINK_RETENTION_MS } from '../maintenance-service.js';

const UPDATE_PROCESSING_TIMEOUT_MS = 5 * 60 * 1000;
const USER_UPDATE_COLUMNS = {
  username: 'username',
  firstName: 'first_name',
  lastName: 'last_name',
  status: 'status',
  trustLevel: 'trust_level',
  isMuted: 'is_muted',
  violationCount: 'violation_count',
  topicId: 'topic_id',
  topicState: 'topic_state',
  infoCardMessageId: 'info_card_message_id',
  profileSnapshot: 'profile_snapshot',
  lastMessageAt: 'last_message_at',
};

function storageValue(key, value) {
  if (key === 'isMuted') return value ? 1 : 0;
  if (key === 'violationCount') return Number(value || 0);
  if (key === 'topicId' || key === 'infoCardMessageId') {
    return value == null ? null : String(value);
  }
  return value ?? null;
}

// 两个方向只比较客服群内的消息 ID。延迟补发的旧回复不能结清后续问题，
// 编辑映射的 updated_at 也不改变等待时长。
const PENDING_REPLIES_SQL = `
  WITH replies AS (
    SELECT user_id, topic_id, MAX(CAST(source_message_id AS INTEGER)) AS last_reply
    FROM message_links
    WHERE direction = 'admin_to_user' AND source_chat_id = ?
      AND target_chat_id = user_id AND created_at >= ? AND CAST(target_message_id AS INTEGER) > 0
    GROUP BY user_id, topic_id
  ), pending AS (
    SELECT m.user_id, m.topic_id, MIN(m.created_at) AS waiting_since,
           MIN(CAST(m.target_message_id AS INTEGER)) AS first_message_id, COUNT(*) AS pending_count
    FROM message_links m
    JOIN users u ON u.user_id = m.user_id AND u.topic_id = m.topic_id
    LEFT JOIN replies r ON r.user_id = m.user_id AND r.topic_id = m.topic_id
    WHERE m.direction = 'user_to_admin' AND m.target_chat_id = ?
      AND m.source_chat_id = m.user_id AND m.created_at >= ?
      AND u.status NOT IN ('closed', 'banned') AND COALESCE(u.topic_state, 'open') = 'open'
      AND CAST(m.target_message_id AS INTEGER) > COALESCE(r.last_reply, 0)
    GROUP BY m.user_id, m.topic_id
  )
`;

function pendingBindings(groupId) {
  const since = Date.now() - MESSAGE_LINK_RETENTION_MS;
  return [String(groupId), since, String(groupId), since];
}

// 同一 db 绑定在实例生命周期内复用同一 storage 对象，避免每个请求多次闭包实例化
const d1StorageCache = new WeakMap();

export function createD1Storage(db) {
  if (db && (typeof db === 'object' || typeof db === 'function')) {
    const cached = d1StorageCache.get(db);
    if (cached) return cached;
  }
  const storage = buildD1Storage(db);
  if (db && (typeof db === 'object' || typeof db === 'function')) {
    d1StorageCache.set(db, storage);
  }
  return storage;
}

function buildD1Storage(db) {
  function mapUser(row) {
    if (!row) return null;
    return {
      userId: String(row.user_id),
      username: row.username ?? null,
      firstName: row.first_name ?? null,
      lastName: row.last_name ?? null,
      status: row.status,
      trustLevel: row.trust_level,
      isMuted: Boolean(row.is_muted),
      violationCount: Number(row.violation_count || 0),
      topicId: row.topic_id == null ? null : String(row.topic_id),
      topicState: row.topic_state ?? null,
      infoCardMessageId: row.info_card_message_id == null
        ? null
        : String(row.info_card_message_id),
      profileSnapshot: row.profile_snapshot ?? null,
      topicLockToken: row.topic_lock_token ?? null,
      topicLockUntil: row.topic_lock_until ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastMessageAt: row.last_message_at ?? null,
    };
  }

  function mapRule(row) {
    if (!row) return null;
    let metadata = {};
    try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch { metadata = {}; }
    return {
      ruleId: row.rule_id,
      ruleType: row.rule_type,
      matchType: metadata.matchType || 'contains',
      pattern: row.pattern,
      responseText: row.response_text,
      action: row.action,
      priority: Number(row.priority ?? 100),
      enabled: Boolean(row.enabled),
      createdBy: row.created_by,
    };
  }

  const storage = {
    async getUser(userId) {
      const row = await db.prepare(`
        SELECT * FROM users WHERE user_id = ?
      `).bind(String(userId)).first();
      return mapUser(row);
    },

    async ensureUser(user) {
      const now = Date.now();
      await db.prepare(`
        INSERT OR IGNORE INTO users (
          user_id, username, first_name, last_name, status, trust_level,
          is_muted, violation_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'active', 'normal', 0, 0, ?, ?)
      `).bind(
        String(user.userId),
        user.username ?? null,
        user.firstName ?? null,
        user.lastName ?? null,
        user.createdAt ?? now,
        user.updatedAt ?? now,
      ).run();
      return storage.getUser(user.userId);
    },

    async upsertUser(user) {
      const now = Date.now();
      await db.prepare(`
        INSERT INTO users (
          user_id, username, first_name, last_name, status, trust_level,
          is_muted, violation_count, topic_id, info_card_message_id,
          profile_snapshot, created_at, updated_at, last_message_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          username = excluded.username,
          first_name = excluded.first_name,
          last_name = excluded.last_name,
          status = excluded.status,
          trust_level = excluded.trust_level,
          is_muted = excluded.is_muted,
          violation_count = excluded.violation_count,
          topic_id = excluded.topic_id,
          info_card_message_id = excluded.info_card_message_id,
          profile_snapshot = excluded.profile_snapshot,
          updated_at = excluded.updated_at,
          last_message_at = excluded.last_message_at
      `).bind(
        String(user.userId),
        user.username ?? null,
        user.firstName ?? null,
        user.lastName ?? null,
        user.status ?? 'active',
        user.trustLevel ?? 'normal',
        user.isMuted ? 1 : 0,
        Number(user.violationCount || 0),
        user.topicId == null ? null : String(user.topicId),
        user.infoCardMessageId == null ? null : String(user.infoCardMessageId),
        user.profileSnapshot ?? null,
        user.createdAt ?? now,
        user.updatedAt ?? now,
        user.lastMessageAt ?? null,
      ).run();
    },

    async findUserByTopic(topicId) {
      const row = await db.prepare(`
        SELECT * FROM users WHERE topic_id = ?
      `).bind(String(topicId)).first();
      return mapUser(row);
    },

    async countPendingReplies(groupId) {
      const row = await db.prepare(`${PENDING_REPLIES_SQL} SELECT COUNT(*) AS total FROM pending`)
        .bind(...pendingBindings(groupId)).first();
      return Number(row.total);
    },

    async listPendingReplies(groupId, offset, limit) {
      // 页码因其他客服刚刚回复而失效时，仍从同一次查询取得真实总数。
      const { results } = await db.prepare(`${PENDING_REPLIES_SQL},
        page AS (
          SELECT * FROM pending ORDER BY waiting_since, user_id LIMIT ? OFFSET ?
        )
        SELECT totals.total, p.*, u.first_name, u.last_name, u.username
        FROM (SELECT COUNT(*) AS total FROM pending) totals
        LEFT JOIN page p ON 1 = 1
        LEFT JOIN users u ON u.user_id = p.user_id
        ORDER BY p.waiting_since, p.user_id
      `).bind(...pendingBindings(groupId), limit, offset).all();
      return {
        total: Number(results[0]?.total ?? 0),
        users: results.filter(row => row.user_id != null).map(row => ({
          userId: row.user_id,
          topicId: row.topic_id,
          firstName: row.first_name,
          lastName: row.last_name,
          username: row.username,
          waitingSince: Number(row.waiting_since),
          firstMessageId: String(row.first_message_id),
          pendingCount: Number(row.pending_count),
        })),
      };
    },

    async listBoundTopicUsers(after, limit) {
      const { results } = await db.prepare(`
        SELECT user_id FROM users
        WHERE topic_id IS NOT NULL AND user_id > ?
        ORDER BY user_id LIMIT ?
      `).bind(after, limit).all();
      return results.map(row => String(row.user_id));
    },

    async updateUserState(userId, changes) {
      const entries = Object.entries(changes)
        .filter(([key]) => USER_UPDATE_COLUMNS[key]);
      if (entries.length === 0) return storage.getUser(userId);
      const assignments = entries.map(([key]) => `${USER_UPDATE_COLUMNS[key]} = ?`);
      const values = entries.map(([key, value]) => storageValue(key, value));
      await db.prepare(`
        UPDATE users
        SET ${assignments.join(', ')}, updated_at = ?
        WHERE user_id = ?
      `).bind(...values, Date.now(), String(userId)).run();
      return storage.getUser(userId);
    },

    async adoptLegacyTopic(userId, topicId, closed, now = Date.now()) {
      await db.prepare(`
        UPDATE OR IGNORE users
        SET topic_id = ?, topic_state = CASE WHEN status = 'closed' THEN 'closed' ELSE ? END,
            updated_at = ?
        WHERE user_id = ? AND topic_id IS NULL AND topic_state IS NULL
          AND (topic_lock_until IS NULL OR topic_lock_until < ?)
      `).bind(String(topicId), closed ? 'closed' : 'open', now, String(userId), now).run();
      return storage.getUser(userId);
    },

    async setTopicClosed(userId, topicId, closed, now = Date.now()) {
      const result = await db.prepare(`
        UPDATE users
        SET topic_state = ?, status = CASE WHEN status = 'banned' THEN status ELSE ? END,
            updated_at = ?
        WHERE user_id = ? AND topic_id = ?
      `).bind(closed ? 'closed' : 'open', closed ? 'closed' : 'active', now, String(userId), String(topicId)).run();
      return result.meta?.changes === 1;
    },

    async acquireTopicLock(userId, token, now, ttlMs = 30000) {
      const result = await db.prepare(`
        UPDATE users
        SET topic_lock_token = ?, topic_lock_until = ?, updated_at = ?
        WHERE user_id = ?
          AND topic_id IS NULL
          AND (
            topic_lock_token IS NULL
            OR topic_lock_until < ?
            OR topic_lock_token = ?
          )
      `).bind(token, now + ttlMs, now, String(userId), now, token).run();
      return result.meta?.changes === 1;
    },

    async releaseTopicLock(userId, token, now = Date.now()) {
      await db.prepare(`
        UPDATE users
        SET topic_lock_token = NULL, topic_lock_until = NULL, updated_at = ?
        WHERE user_id = ? AND topic_lock_token = ?
      `).bind(now, String(userId), token).run();
    },

    async setTopic(userId, topicId, token, now = Date.now()) {
      const result = await db.prepare(`
        UPDATE users
        SET topic_id = ?, topic_state = 'open', topic_lock_token = NULL, topic_lock_until = NULL,
            updated_at = ?
        WHERE user_id = ? AND topic_lock_token = ?
      `).bind(String(topicId), now, String(userId), token).run();
      return result.meta?.changes === 1;
    },

    async clearTopic(userId, topicId, now = Date.now()) {
      const result = await db.prepare(`
        UPDATE users
        SET topic_id = NULL, topic_state = 'detached',
            status = CASE WHEN status = 'closed' THEN 'active' ELSE status END, topic_lock_token = NULL, topic_lock_until = NULL,
            updated_at = ?
        WHERE user_id = ? AND topic_id = ?
      `).bind(now, String(userId), String(topicId)).run();
      return result.meta?.changes === 1;
    },

    async saveMessageLink(link) {
      const now = link.updatedAt ?? Date.now();
      await db.prepare(`
        INSERT INTO message_links (
          direction, source_chat_id, source_message_id, target_chat_id,
          target_message_id, topic_id, user_id, content_snapshot,
          content_hash, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(direction, source_chat_id, source_message_id) DO UPDATE SET
          target_chat_id = excluded.target_chat_id,
          target_message_id = excluded.target_message_id,
          topic_id = excluded.topic_id,
          user_id = excluded.user_id,
          content_snapshot = excluded.content_snapshot,
          content_hash = excluded.content_hash,
          updated_at = excluded.updated_at
      `).bind(
        link.direction,
        String(link.sourceChatId),
        String(link.sourceMessageId),
        String(link.targetChatId),
        String(link.targetMessageId),
        link.topicId == null ? null : String(link.topicId),
        String(link.userId),
        link.contentSnapshot ?? null,
        link.contentHash ?? null,
        link.createdAt ?? now,
        now,
      ).run();
    },

    // 引用既可能指向本端发出的原消息，也可能指向另一端投递过来的副本。
    // 只取另一端的消息 ID，禁止以相同消息号匹配到其他用户或已解绑的话题。
    async resolveReplyTarget({ direction, sourceChatId, targetChatId, topicId, userId, replyId }) {
      if (direction !== 'user_to_admin' && direction !== 'admin_to_user') return null;
      if (!Number.isSafeInteger(replyId) || replyId <= 0) return null;
      const reverse = direction === 'user_to_admin' ? 'admin_to_user' : 'user_to_admin';
      const since = Date.now() - MESSAGE_LINK_RETENTION_MS;
      const { results } = await db.prepare(`
        WITH candidates AS (
          SELECT target_message_id AS reply_id FROM message_links
          WHERE direction = ? AND source_chat_id = ? AND source_message_id = ?
            AND target_chat_id = ? AND topic_id = ? AND user_id = ? AND created_at >= ?
          UNION ALL
          SELECT source_message_id AS reply_id FROM message_links
          WHERE direction = ? AND target_chat_id = ? AND target_message_id = ?
            AND source_chat_id = ? AND topic_id = ? AND user_id = ? AND created_at >= ?
        )
        SELECT reply_id FROM candidates
        WHERE CAST(reply_id AS INTEGER) > 0
          AND EXISTS (SELECT 1 FROM users WHERE user_id = ? AND topic_id = ?)
        LIMIT 2
      `).bind(
        direction, String(sourceChatId), String(replyId), String(targetChatId), String(topicId), String(userId), since,
        reverse, String(sourceChatId), String(replyId), String(targetChatId), String(topicId), String(userId), since,
        String(userId), String(topicId),
      ).all();
      if (results.length !== 1) return null;
      const targetId = Number(results[0].reply_id);
      return Number.isSafeInteger(targetId) && targetId > 0 ? targetId : null;
    },

    async getMessageLink(direction, sourceChatId, sourceMessageId) {
      const row = await db.prepare(`
        SELECT * FROM message_links
        WHERE direction = ? AND source_chat_id = ? AND source_message_id = ?
      `).bind(direction, String(sourceChatId), String(sourceMessageId)).first();
      if (!row) return null;
      return {
        direction: row.direction,
        sourceChatId: row.source_chat_id,
        sourceMessageId: row.source_message_id,
        targetChatId: row.target_chat_id,
        targetMessageId: row.target_message_id,
        topicId: row.topic_id,
        userId: row.user_id,
        contentSnapshot: row.content_snapshot,
        contentHash: row.content_hash,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    },

    async getAdminUser(userId) {
      const row = await db.prepare(`
        SELECT * FROM admin_users WHERE user_id = ?
      `).bind(String(userId)).first();
      return row ? {
        userId: row.user_id,
        role: row.role,
        enabled: Boolean(row.enabled),
        grantedBy: row.granted_by,
      } : null;
    },

    async upsertAdminUser(admin) {
      const now = admin.updatedAt ?? Date.now();
      await db.prepare(`
        INSERT INTO admin_users (user_id, role, enabled, granted_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          role = excluded.role, enabled = excluded.enabled,
          granted_by = excluded.granted_by, updated_at = excluded.updated_at
      `).bind(
        String(admin.userId), admin.role, admin.enabled === false ? 0 : 1,
        String(admin.grantedBy), admin.createdAt ?? now, now,
      ).run();
    },

    async appendAudit(entry) {
      await db.prepare(`
        INSERT INTO admin_audit_log (
          id, admin_id, action, resource_type, resource_id,
          before_state, after_state, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        entry.id, String(entry.adminId), entry.action, entry.resourceType,
        entry.resourceId == null ? null : String(entry.resourceId),
        entry.beforeState == null ? null : JSON.stringify(entry.beforeState),
        entry.afterState == null ? null : JSON.stringify(entry.afterState),
        entry.createdAt ?? Date.now(),
      ).run();
    },

    async getRule(ruleId) {
      const row = await db.prepare('SELECT * FROM rules WHERE rule_id = ?')
        .bind(String(ruleId)).first();
      return mapRule(row);
    },

    async upsertRule(rule) {
      await db.prepare(`INSERT INTO rules (
        rule_id, rule_type, pattern, response_text, action, priority,
        enabled, metadata, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rule_id) DO UPDATE SET rule_type=excluded.rule_type,
        pattern=excluded.pattern, response_text=excluded.response_text,
        action=excluded.action, priority=excluded.priority, enabled=excluded.enabled,
        metadata=excluded.metadata, updated_at=excluded.updated_at`)
        .bind(rule.ruleId, rule.ruleType, rule.pattern ?? null, rule.responseText ?? null,
          rule.action, Number(rule.priority ?? 100), rule.enabled === false ? 0 : 1,
          JSON.stringify({ matchType: rule.matchType || 'contains' }), rule.createdBy ?? null,
          rule.createdAt ?? Date.now(), rule.updatedAt ?? Date.now()).run();
    },

    async listRules(offset = 0, limit = 20) {
      const [result, count] = await Promise.all([
        db.prepare('SELECT * FROM rules ORDER BY priority, rule_id LIMIT ? OFFSET ?')
          .bind(limit, offset).all(),
        db.prepare('SELECT COUNT(*) AS total FROM rules').first(),
      ]);
      const items = (result.results || []).map(mapRule);
      return { items, total: Number(count?.total || 0), offset, limit };
    },

    async listEnabledRules() {
      const result = await db.prepare(`
        SELECT * FROM rules
        WHERE enabled = 1
        ORDER BY priority, rule_id
      `).all();
      return (result.results || []).map(mapRule);
    },

    async deleteRule(ruleId) {
      const result = await db.prepare('DELETE FROM rules WHERE rule_id = ?').bind(String(ruleId)).run();
      return result.meta?.changes === 1;
    },

    async setRuleEnabled(ruleId, enabled, updatedAt = Date.now()) {
      const result = await db.prepare('UPDATE rules SET enabled = ?, updated_at = ? WHERE rule_id = ?')
        .bind(enabled ? 1 : 0, updatedAt, String(ruleId)).run();
      return result.meta?.changes === 1;
    },

    async cleanupRetention({ updatesBefore, linksBefore, auditsBefore }) {
      const [updates, links, audits] = await db.batch([
        db.prepare('DELETE FROM processed_updates WHERE claimed_at < ?').bind(updatesBefore),
        db.prepare('DELETE FROM message_links WHERE created_at < ?').bind(linksBefore),
        db.prepare('DELETE FROM admin_audit_log WHERE created_at < ?').bind(auditsBefore),
      ]);
      return {
        updates: Number(updates.meta?.changes || 0),
        links: Number(links.meta?.changes || 0),
        audits: Number(audits.meta?.changes || 0),
      };
    },

    async getProcessedUpdate(updateId) {
      return db.prepare(`
        SELECT update_id, update_type, claimed_at, completed_at, status, error_code
        FROM processed_updates
        WHERE update_id = ?
      `).bind(String(updateId)).first();
    },

    async claimUpdate(updateId, updateType, now) {
      const id = String(updateId);
      const inserted = await db.prepare(`
        INSERT OR IGNORE INTO processed_updates (
          update_id, update_type, claimed_at, status
        ) VALUES (?, ?, ?, 'processing')
      `).bind(id, updateType, now).run();
      if (inserted.meta?.changes === 1) return 'claimed';

      const existing = await this.getProcessedUpdate(id);
      if (!existing || existing.status === 'completed') return 'duplicate';

      const reclaimed = await db.prepare(`
        UPDATE processed_updates
        SET status = 'processing', claimed_at = ?, update_type = ?,
            completed_at = NULL, error_code = NULL
        WHERE update_id = ?
          AND (
            status = 'retryable'
            OR (status = 'processing' AND claimed_at < ?)
          )
      `).bind(
        now,
        updateType,
        id,
        now - UPDATE_PROCESSING_TIMEOUT_MS,
      ).run();

      return reclaimed.meta?.changes === 1 ? 'reclaimed' : 'duplicate';
    },

    async completeUpdate(updateId, now) {
      await db.prepare(`
        UPDATE processed_updates
        SET status = 'completed', completed_at = ?, error_code = NULL
        WHERE update_id = ?
      `).bind(now, String(updateId)).run();
    },

    async failUpdate(updateId, errorCode, now) {
      await db.prepare(`
        UPDATE processed_updates
        SET status = 'failed', completed_at = ?, error_code = ?
        WHERE update_id = ?
      `).bind(now, errorCode, String(updateId)).run();
    },

    async markUpdateRetryable(updateId, errorCode) {
      await db.prepare(`
        UPDATE processed_updates
        SET status = 'retryable', error_code = ?
        WHERE update_id = ?
      `).bind(String(errorCode || 'temporary'), String(updateId)).run();
    },

    /**
     * 系统信息统计（管理员 /sysinfo）
     */
    async getSystemStats() {
      const [
        users,
        withTopic,
        banned,
        closed,
        processing,
        retryable,
        links,
        rules,
        lastActive,
        recentActive,
      ] = await Promise.all([
        db.prepare('SELECT COUNT(*) AS total FROM users').first(),
        db.prepare('SELECT COUNT(*) AS total FROM users WHERE topic_id IS NOT NULL').first(),
        db.prepare("SELECT COUNT(*) AS total FROM users WHERE status = 'banned'").first(),
        db.prepare("SELECT COUNT(*) AS total FROM users WHERE status = 'closed'").first(),
        db.prepare("SELECT COUNT(*) AS total FROM processed_updates WHERE status = 'processing'").first(),
        db.prepare("SELECT COUNT(*) AS total FROM processed_updates WHERE status = 'retryable'").first(),
        db.prepare('SELECT COUNT(*) AS total FROM message_links').first(),
        db.prepare('SELECT COUNT(*) AS total FROM rules').first(),
        db.prepare(`
          SELECT user_id, username, first_name, last_name, last_message_at, topic_id, status
          FROM users
          ORDER BY COALESCE(last_message_at, 0) DESC
          LIMIT 1
        `).first(),
        db.prepare(`
          SELECT user_id, username, first_name, last_name, last_message_at, topic_id, status
          FROM users
          ORDER BY COALESCE(last_message_at, 0) DESC
          LIMIT 5
        `).all(),
      ]);

      return {
        usersTotal: Number(users?.total || 0),
        usersWithTopic: Number(withTopic?.total || 0),
        usersBanned: Number(banned?.total || 0),
        usersClosed: Number(closed?.total || 0),
        updatesProcessing: Number(processing?.total || 0),
        updatesRetryable: Number(retryable?.total || 0),
        messageLinks: Number(links?.total || 0),
        rulesTotal: Number(rules?.total || 0),
        lastActiveUser: lastActive ? mapUser(lastActive) : null,
        recentActiveUsers: (recentActive?.results || []).map(mapUser),
      };
    },

    /**
     * 按 UID 精确或用户名/姓名模糊查找（管理员 /find）
     */
    async searchUsers(query, limit = 10) {
      const q = String(query || '').trim();
      if (!q) return [];
      const lim = Math.min(Math.max(Number(limit) || 10, 1), 20);
      // 纯数字优先按 user_id 精确查
      if (/^\d{1,20}$/.test(q)) {
        const one = await this.getUser(q);
        return one ? [one] : [];
      }
      // LIKE 通配符转义：% 与 _ 均为元字符，输入中的同名符号应视为字面量
      const escaped = q.replace(/[%_\\]/g, (match) => `\\${match}`);
      const like = `%${escaped}%`;
      const result = await db.prepare(`
        SELECT user_id, username, first_name, last_name, last_message_at, topic_id, status, trust_level
        FROM users
        WHERE username LIKE ? ESCAPE '\\' OR first_name LIKE ? ESCAPE '\\' OR last_name LIKE ? ESCAPE '\\'
        ORDER BY COALESCE(last_message_at, 0) DESC
        LIMIT ?
      `).bind(like, like, like, lim).all();
      return (result.results || []).map(mapUser);
    },

    /**
     * 指定时间之后有 last_message_at 的用户（今日活跃兜底）
     */
    async getUsersActiveSince(sinceMs, limit = 10) {
      const since = Number(sinceMs) || 0;
      const lim = Math.min(Math.max(Number(limit) || 10, 1), 30);
      const result = await db.prepare(`
        SELECT user_id, username, first_name, last_name, last_message_at, topic_id, status, trust_level
        FROM users
        WHERE COALESCE(last_message_at, 0) >= ?
        ORDER BY COALESCE(last_message_at, 0) DESC
        LIMIT ?
      `).bind(since, lim).all();
      return (result.results || []).map(mapUser);
    },

    /**
     * 拉取入站（user_to_admin）消息行，供 JS 侧汇总热力与排行
     */
    async getInboundMessageRows(sinceMs, maxRows = 2000) {
      const since = Number(sinceMs) || 0;
      const lim = Math.min(Math.max(Number(maxRows) || 2000, 1), 5000);
      const result = await db.prepare(`
        SELECT user_id, created_at
        FROM message_links
        WHERE created_at >= ? AND direction = ?
        ORDER BY created_at DESC
        LIMIT ?
      `).bind(since, 'user_to_admin', lim).all();
      return (result.results || []).map(row => ({
        userId: String(row.user_id),
        createdAt: Number(row.created_at || 0),
      }));
    },

    /**
     * 批量取用户资料（排行展示姓名）
     * 单条 IN 查询替代 N+1 逐条 getUser
     */
    async getUsersByIds(userIds) {
      const ids = [...new Set((userIds || []).map(String).filter(Boolean))].slice(0, 30);
      if (!ids.length) return new Map();
      const placeholders = ids.map(() => '?').join(', ');
      const result = await db.prepare(`
        SELECT user_id, username, first_name, last_name, last_message_at, topic_id, topic_state, status, trust_level
        FROM users
        WHERE user_id IN (${placeholders})
      `).bind(...ids).all();
      const map = new Map();
      for (const row of result.results || []) {
        const user = mapUser(row);
        if (user) map.set(user.userId, user);
      }
      return map;
    },
  };

  return storage;
}
