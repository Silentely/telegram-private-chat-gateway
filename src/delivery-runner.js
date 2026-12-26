import { createDeliveryStore } from './storage/delivery-store.js';

export function createDeliveryRunner({ deliver, onOutcome, logger }) {
  async function run(env, key, { reportOutcome = true } = {}) {
    const store = createDeliveryStore(env.TG_BOT_DB);
    const job = await store.claim(key, Date.now());
    if (!job) return;
    let result;
    try {
      result = await deliver(env, job);
    } catch (error) {
      logger.error('delivery_job_interrupted', error, { kind: job.kind });
      result = { status: 'unknown', code: 'delivery_interrupted' };
    }
    const state = await store.settle(job, result, Date.now());
    if (state === 'skipped') return { status: 'skipped' };
    if (state === 'failed') {
      if (result.status === 'retryable') result = { status: 'failed', code: result.code };
      logger.warn('delivery_job_failed', { kind: job.kind, code: result.code, attempts: job.attempts });
    }
    if (reportOutcome && state !== 'retry') {
      try {
        await onOutcome(env, job, result);
      } catch (error) {
        logger.warn('delivery_receipt_failed', { kind: job.kind, error: error?.message });
      }
    }
    return state === 'retry' ? { status: 'queued' } : result;
  }

  async function drain(env) {
    const store = createDeliveryStore(env.TG_BOT_DB);
    await store.recoverInterrupted(Date.now());
    const keys = await store.due(Date.now());
    // 限制同一 Cron 中的并发请求，避免一次恢复压满 Telegram 限流窗口。
    for (const key of keys) {
      try {
        await run(env, key);
      } catch (error) {
        logger.error('delivery_job_processing_failed', error);
      }
    }
  }

  return { run, drain };
}
