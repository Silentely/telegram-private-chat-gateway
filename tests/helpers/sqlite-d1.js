import { DatabaseSync } from 'node:sqlite';

export function createSQLiteBinding(db = new DatabaseSync(':memory:')) {
  function statement(sql, args = []) {
    return {
      bind: (...values) => statement(sql, values),
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      run: async () => {
        const { changes } = db.prepare(sql).run(...args);
        return { success: true, meta: { changes } };
      },
    };
  }

  return {
    prepare: statement,
    close: () => db.close(),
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
