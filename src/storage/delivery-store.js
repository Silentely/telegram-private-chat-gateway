const CLAIM_MAX_AGE_MS = 5 * 60 * 1000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;

export function createDeliveryStore(db) {
  return {
    async enqueue(key, kind, destination, itemId, item, dueAt, now) {
      return db.prepare(`
        INSERT INTO delivery_jobs
          (job_key, kind, destination, pending, seen, due_at, pending_due_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (job_key) DO UPDATE SET
          pending = json_patch(delivery_jobs.pending, excluded.pending),
          seen = json_patch(delivery_jobs.seen, excluded.seen),
          pending_due_at = MAX(delivery_jobs.pending_due_at, excluded.pending_due_at),
          due_at = CASE WHEN delivery_jobs.inflight IS NULL
            THEN MAX(delivery_jobs.pending_due_at, excluded.pending_due_at)
            ELSE delivery_jobs.due_at END,
          state = CASE WHEN delivery_jobs.state IN ('done', 'failed') THEN 'ready' ELSE delivery_jobs.state END,
          updated_at = excluded.updated_at
        WHERE NOT EXISTS (SELECT 1 FROM json_each(delivery_jobs.seen) WHERE key = ?)
        RETURNING state
      `).bind(
        key, kind, JSON.stringify(destination), JSON.stringify({ [itemId]: item }),
        JSON.stringify({ [itemId]: true }), dueAt, dueAt, now, String(itemId),
      ).first();
    },

    async recordFailure(key, destination, item, code, now) {
      const items = JSON.stringify({ [item.id]: item });
      await db.prepare(`
        INSERT OR IGNORE INTO delivery_jobs
          (job_key, kind, destination, pending, state, due_at, pending_due_at, updated_at, error_code, last_failed, seen)
        VALUES (?, 'reference', ?, '{}', 'failed', ?, ?, ?, ?, ?, ?)
      `).bind(key, JSON.stringify(destination), now, now, now, code, items, JSON.stringify({ [item.id]: true })).run();
    },

    async get(key) {
      return db.prepare('SELECT * FROM delivery_jobs WHERE job_key = ?').bind(key).first();
    },

    async setReceiptMessage(key, messageId) {
      return db.prepare(`
        UPDATE delivery_jobs
        SET destination = json_set(destination, '$.receiptMessageId', ?)
        WHERE job_key = ? AND kind = 'reference'
        RETURNING state, error_code, json_extract(destination, '$.deliveryStatus') AS delivery_status
      `).bind(messageId, key).first();
    },

    async due(now, limit = 10) {
      const { results } = await db.prepare(`
        SELECT job_key FROM delivery_jobs
        WHERE state = 'ready' AND due_at <= ?
        ORDER BY due_at, job_key LIMIT ?
      `).bind(now, limit).all();
      return results.map(row => row.job_key);
    },

    async claim(key, now) {
      const row = await db.prepare(`
        UPDATE delivery_jobs
        SET inflight = COALESCE(inflight, pending),
            pending = CASE WHEN inflight IS NULL THEN '{}' ELSE pending END,
            pending_due_at = CASE WHEN inflight IS NULL THEN 0 ELSE pending_due_at END,
            state = 'running', claimed_at = ?, updated_at = ?, attempts = attempts + 1
        WHERE job_key = ? AND state = 'ready' AND due_at <= ?
        RETURNING job_key, kind, destination, inflight, claimed_at, attempts
      `).bind(now, now, key, now).first();
      if (!row) return null;
      return {
        key: row.job_key,
        kind: row.kind,
        destination: JSON.parse(row.destination),
        items: JSON.parse(row.inflight),
        claimedAt: row.claimed_at,
        attempts: row.attempts,
      };
    },

    async settle(job, result, now) {
      if (result.status === 'retryable' && job.attempts < MAX_ATTEMPTS) {
        const retryAfter = Math.max(1, Number(result.retryAfter) || 5);
        const update = await db.prepare(`
          UPDATE delivery_jobs SET state = 'ready', error_code = ?, due_at = ?, updated_at = ?
          WHERE job_key = ? AND state = 'running' AND claimed_at = ?
        `).bind(result.code, now + retryAfter * 1000, now, job.key, job.claimedAt).run();
        return update.meta?.changes ? 'retry' : 'skipped';
      }

      const terminal = result.status === 'delivered' ? 'done' : 'failed';
      const update = await db.prepare(`
        UPDATE delivery_jobs
        SET destination = CASE WHEN kind = 'reference' THEN json_set(destination, '$.deliveryStatus', ?)
              ELSE destination END,
            last_failed = CASE WHEN ? = 'failed' THEN inflight ELSE last_failed END,
            error_code = CASE WHEN ? = 'failed' THEN ? WHEN last_failed IS NOT NULL THEN error_code END,
            inflight = NULL, claimed_at = NULL, updated_at = ?, attempts = 0,
            due_at = pending_due_at, state = CASE WHEN pending = '{}' THEN ? ELSE 'ready' END
        WHERE job_key = ? AND state = 'running' AND claimed_at = ?
      `).bind(
        result.status === 'retryable' ? 'failed' : result.status, terminal, terminal, result.code ?? null,
        now, terminal, job.key, job.claimedAt,
      ).run();
      return update.meta?.changes ? terminal : 'skipped';
    },

    async recoverInterrupted(now) {
      await db.prepare(`
        UPDATE delivery_jobs SET
          last_failed = inflight, inflight = NULL, claimed_at = NULL, attempts = 0,
          state = CASE WHEN pending = '{}' THEN 'failed' ELSE 'ready' END,
          due_at = pending_due_at, error_code = 'delivery_interrupted', updated_at = ?
        WHERE state = 'running' AND claimed_at < ?
      `).bind(now, now - CLAIM_MAX_AGE_MS).run();
    },

    async cleanup(now) {
      await db.prepare(`DELETE FROM delivery_jobs WHERE updated_at < ? AND state != 'running'`)
        .bind(now - RETENTION_MS).run();
    },
  };
}
