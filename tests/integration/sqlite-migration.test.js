import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ensureMigrations, VERSION_1_STATEMENTS } from '../../src/storage/migrations.js';

function createSQLiteBinding(db) {
  function statement(sql, args = []) {
    return {
      bind: (...values) => statement(sql, values),
      first: async () => db.prepare(sql).get(...args) ?? null,
      run: async () => db.prepare(sql).run(...args),
    };
  }

  return {
    prepare: statement,
    async batch(statements) {
      db.exec('BEGIN');
      try {
        for (const prepared of statements) await prepared.run();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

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
        .toEqual([{ version: 1, applied_at: 1 }, { version: 2, applied_at: 2 }]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_delivery_jobs_due'").get())
        .toEqual({ name: 'idx_delivery_jobs_due' });
    } finally {
      db.close();
    }
  });
});
