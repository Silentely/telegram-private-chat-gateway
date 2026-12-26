import { DatabaseSync } from 'node:sqlite';
import { createSQLiteBinding } from '../helpers/sqlite-d1.js';
import { describe, expect, it } from 'vitest';
import { createD1Storage } from '../../src/storage/d1-storage.js';
import { ensureMigrations, VERSION_1_STATEMENTS, VERSION_2_STATEMENTS } from '../../src/storage/migrations.js';

describe('实际 SQLite migration SQL', () => {
  it('旧版本升级保留既有用户，并增加 Topic 状态和投递任务索引', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
      db.exec(VERSION_1_STATEMENTS.join(';'));
      db.prepare(`INSERT INTO users (user_id, created_at, updated_at, topic_id) VALUES (?, ?, ?, ?)`)
        .run('7', 1, 1, '900');
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(1, 'initial_schema', 1);

      await ensureMigrations(createSQLiteBinding(db), 2);
      await ensureMigrations(createSQLiteBinding(db), 3);

      expect(db.prepare('SELECT topic_id, topic_state FROM users WHERE user_id = ?').get('7'))
        .toEqual({ topic_id: '900', topic_state: null });
      expect(db.prepare('SELECT version, applied_at FROM schema_migrations ORDER BY version').all())
        .toEqual([{ version: 1, applied_at: 1 }, { version: 2, applied_at: 2 }, { version: 3, applied_at: 2 }]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_delivery_jobs_due'").get())
        .toEqual({ name: 'idx_delivery_jobs_due' });
    } finally {
      db.close();
    }
  });

  it('从 v2 升级 v3 失败可回滚重试，历史映射与排队任务逐行保留', async () => {
    const db = new DatabaseSync(':memory:');
    const binding = createSQLiteBinding(db);
    try {
      db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
      db.exec([...VERSION_1_STATEMENTS, ...VERSION_2_STATEMENTS].join(';'));
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?), (?, ?, ?)').run(
        1, 'initial_schema', 1, 2, 'topic_state_and_delivery_jobs', 2,
      );
      const storage = createD1Storage(binding);
      const group = '-1001234567890';
      await storage.upsertUser({ userId: 211, topicId: 900 });
      await storage.saveMessageLink({
        direction: 'user_to_admin', sourceChatId: 211, sourceMessageId: 17,
        targetChatId: group, targetMessageId: 105, topicId: 900, userId: 211,
      });
      db.prepare(`INSERT INTO delivery_jobs
        (job_key, kind, destination, pending, due_at, pending_due_at, updated_at, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'reference:preserved', 'reference', '{}', '{"30":{"id":30}}', 100, 100, 40, 'ready',
      );
      const existing = await storage.getMessageLink('user_to_admin', 211, 17);
      const queued = db.prepare('SELECT * FROM delivery_jobs WHERE job_key = ?').get('reference:preserved');
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_message_links_target'").get()).toBeUndefined();

      // 模拟索引刚创建后 D1 无法记录版本，验证整批回滚且同一绑定可重试。
      db.exec(`CREATE TRIGGER reject_v3 BEFORE INSERT ON schema_migrations WHEN NEW.version = 3
        BEGIN SELECT RAISE(ABORT, 'simulated migration failure'); END`);
      await expect(ensureMigrations(binding, 3)).rejects.toThrow('simulated migration failure');
      expect(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version).toBe(2);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_message_links_target'").get()).toBeUndefined();
      db.exec('DROP TRIGGER reject_v3');

      await ensureMigrations(binding, 4);
      await ensureMigrations(createSQLiteBinding(db), 5);

      expect(db.prepare('SELECT version, applied_at FROM schema_migrations ORDER BY version').all()).toEqual([
        { version: 1, applied_at: 1 }, { version: 2, applied_at: 2 }, { version: 3, applied_at: 4 },
      ]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_message_links_target'").get())
        .toEqual({ name: 'idx_message_links_target' });
      expect(await storage.getMessageLink('user_to_admin', 211, 17)).toEqual(existing);
      expect(db.prepare('SELECT * FROM delivery_jobs WHERE job_key = ?').get('reference:preserved')).toEqual(queued);
      expect(await storage.countPendingReplies(group)).toBe(1);
      expect(await storage.resolveReplyTarget({
        direction: 'admin_to_user', sourceChatId: group, targetChatId: 211, topicId: 900, userId: 211, replyId: 105,
      })).toBe(17);
    } finally {
      binding.close();
    }
  });

});

describe('待回复会话（实际 SQLite）', () => {
  it('已有映射按话题内消息顺序结算；补发旧回复不能清掉更新的访客消息', async () => {
    const db = new DatabaseSync(':memory:');
    const binding = createSQLiteBinding(db);
    try {
      await ensureMigrations(binding);
      const store = createD1Storage(binding);
      const chat = '-1001234567890';
      const link = (userId, topicId, groupId, incoming, time = Date.now(), group = chat) => store.saveMessageLink({
        direction: incoming ? 'user_to_admin' : 'admin_to_user',
        sourceChatId: incoming ? userId : group,
        targetChatId: incoming ? group : userId,
        sourceMessageId: incoming ? groupId + 1000 : groupId,
        targetMessageId: incoming ? groupId : groupId + 1000,
        userId, topicId, createdAt: time, updatedAt: time,
      });
      const now = Date.now();
      for (const id of [7, 8, 9, 10]) {
        await store.ensureUser({ userId: id, firstName: '访客' + id });
        await store.updateUserState(id, { topicId: 100 + id });
      }
      expect(await store.listPendingReplies(chat, 0, 8)).toEqual({ total: 0, users: [] });
      await link(7, 107, 99, true, now - 20000);
      await link(8, 108, 100, true, now - 10000);
      await link(7, 107, 102, true, now - 8000);
      await link(9, 109, 12, true, now - 31 * 86400000);
      await link(10, 110, 13, true, now, '-1009999999');
      await link(9, 108, 14, true);
      expect(await store.countPendingReplies(chat)).toBe(2);
      const first = await store.listPendingReplies(chat, 0, 1);
      expect(first.total).toBe(2);
      expect(first.users).toMatchObject([{
        userId: '7', topicId: '107', firstMessageId: '99', waitingSince: now - 20000, pendingCount: 2,
      }]);
      expect((await store.listPendingReplies(chat, 1, 1)).users[0].userId).toBe('8');
      await link(7, 107, 101, false); // 客服发出时，第 102 条尚未进入话题。
      expect((await store.listPendingReplies(chat, 0, 8)).users).toMatchObject([
        { userId: '8' }, { userId: '7', firstMessageId: '102', pendingCount: 1 },
      ]);
      await link(7, 107, 103, false);
      await link(7, 107, 102, true); // 编辑映射，不能把已回复的会话重新打开。
      expect(await store.countPendingReplies(chat)).toBe(1);
      await store.setTopicClosed(8, 108, true);
      expect(await store.countPendingReplies(chat)).toBe(0);
      await store.setTopicClosed(8, 108, false);
      expect(await store.countPendingReplies(chat)).toBe(1);
      await store.updateUserState(8, { status: 'banned' });
      expect(await store.countPendingReplies(chat)).toBe(0);
      await store.updateUserState(8, { status: 'active', topicId: 888 });
      expect(await store.listPendingReplies(chat, 8, 8)).toEqual({ total: 0, users: [] });
    } finally {
      db.close();
    }
  });
});

it('历史占位映射不结清待回复，不参与引用，重绑后不沿用旧话题的映射', async () => {
  const binding = createSQLiteBinding();
  try {
    await ensureMigrations(binding);
    const store = createD1Storage(binding);
    const group = '-1001234567890';
    const user = '271';
    const topic = '31';
    await store.upsertUser({ userId: user, topicId: topic });
    const mapping = { userId: user, topicId: topic };
    await store.saveMessageLink({
      ...mapping, direction: 'user_to_admin', sourceChatId: user,
      sourceMessageId: 7, targetChatId: group, targetMessageId: 101,
    });
    await store.saveMessageLink({
      ...mapping, direction: 'admin_to_user', sourceChatId: group,
      sourceMessageId: 200, targetChatId: user, targetMessageId: 0,
    });
    const quote = { ...mapping, direction: 'admin_to_user', sourceChatId: group, targetChatId: user };
    expect(await store.countPendingReplies(group)).toBe(1);
    expect(await store.resolveReplyTarget({ ...quote, replyId: 200 })).toBeNull();
    expect(await store.resolveReplyTarget({ ...quote, replyId: 101 })).toBe(7);
    await store.updateUserState(user, { topicId: '41' });
    expect(await store.resolveReplyTarget({ ...quote, replyId: 101 })).toBeNull();
  } finally {
    binding.close();
  }
});
