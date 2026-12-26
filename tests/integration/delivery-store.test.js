import { describe, expect, it, vi } from 'vitest';
import { createMockD1 } from '../helpers/mock-d1.js';
import { ensureMigrations } from '../../src/storage/migrations.js';
import { createDeliveryRunner } from '../../src/delivery-runner.js';
import { createDeliveryStore } from '../../src/storage/delivery-store.js';

describe('D1 投递任务', () => {
  it('并发添加相册、认领、补发及迟到成员使用独立快照', async () => {
    const db = createMockD1();
    await ensureMigrations(db);
    const store = createDeliveryStore(db);
    const destination = { targetChat: '-1001', threadId: 9 };
    const add = (id, dueAt, now) => store.enqueue('album', 'album', destination, id, { id }, dueAt, now);
    await Promise.all([add(1, 3000, 0), add(2, 3000, 0)]);
    expect(await store.claim('album', 2999)).toBeNull();
    const claims = await Promise.all([store.claim('album', 3000), store.claim('album', 3000)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const job = claims.find(Boolean);
    expect(Object.keys(job.items)).toEqual(['1', '2']);
    await add(3, 6500, 3500);
    await add(1, 6800, 3800);
    await store.settle(job, { status: 'retryable', code: 'rate_limited', retryAfter: 4 }, 4000);
    expect(await store.claim('album', 7999)).toBeNull();
    const retry = await store.claim('album', 8000);
    expect(Object.keys(retry.items)).toEqual(['1', '2']);
    await store.settle(retry, { status: 'delivered' }, 9000);
    const next = await store.claim('album', 9000);
    expect(Object.keys(next.items)).toEqual(['3']);
    await store.settle(next, { status: 'unknown', code: 'timeout' }, 10000);
    expect(await store.claim('album', 20000)).toBeNull();
    expect(await store.get('album')).toMatchObject({ state: 'failed', error_code: 'timeout' });
  });

  it('排队提示与任务结束先后互换时，仍能读出正确终态和回执 ID', async () => {
    const db = createMockD1();
    await ensureMigrations(db);
    const store = createDeliveryStore(db);
    await store.enqueue('receipt', 'reference', { userId: 100 }, 5, { id: 5 }, 10, 0);
    const job = await store.claim('receipt', 10);
    await store.settle(job, { status: 'unknown', code: 'network' }, 30);
    await expect(store.setReceiptMessage('receipt', 91)).resolves.toMatchObject({
      state: 'failed', delivery_status: 'unknown', error_code: 'network',
    });
    expect(JSON.parse((await store.get('receipt')).destination)).toMatchObject({ receiptMessageId: 91, userId: 100 });
  });

  it('永久失败后收到迟到成员时开始一个独立的新批次', async () => {
    const db = createMockD1();
    await ensureMigrations(db);
    const store = createDeliveryStore(db);
    await store.enqueue('album', 'album', {}, 1, { id: 1 }, 1000, 0);
    const first = await store.claim('album', 1000);
    await store.settle(first, { status: 'failed', code: 'invalid_request' }, 1200);
    await store.enqueue('album', 'album', {}, 2, { id: 2 }, 2000, 1500);
    const late = await store.claim('album', 2000);
    expect(late.items).toEqual({ 2: { id: 2 } });
    expect(await store.get('album')).toMatchObject({ state: 'running', inflight: '{"2":{"id":2}}', last_failed: '{"1":{"id":1}}' });
  });

  it('重复任务保留未知终态，不能借明确限流重新打开', async () => {
    const db = createMockD1();
    await ensureMigrations(db);
    const store = createDeliveryStore(db);
    await store.recordFailure('source', {}, { id: 7 }, 'network', 0);
    expect(await store.enqueue('source', 'verification', {}, 7, { id: 7 }, 1, 1)).toBeNull();
    expect(await store.claim('source', 1000)).toBeNull();
    expect(await store.get('source')).toMatchObject({ state: 'failed', error_code: 'network' });
  });

  it('重试耗尽时运行器报告失败', async () => {
    const db = createMockD1();
    await ensureMigrations(db);
    const store = createDeliveryStore(db);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      await store.enqueue('reference', 'reference', {}, 1, { id: 1 }, 1000, 1000);
      const onOutcome = vi.fn();
      const runner = createDeliveryRunner({
        deliver: async () => ({ status: 'retryable', code: 'rate_limited', retryAfter: 1 }),
        onOutcome,
        logger: { warn() {} },
      });
      const env = { TG_BOT_DB: db };
      expect(await runner.run(env, 'reference')).toEqual({ status: 'queued' });
      vi.setSystemTime(2000);
      expect(await runner.run(env, 'reference')).toEqual({ status: 'queued' });
      vi.setSystemTime(3000);
      const result = await runner.run(env, 'reference');
      expect(result).toEqual({ status: 'failed', code: 'rate_limited' });
      expect(onOutcome).toHaveBeenCalledWith(env, expect.objectContaining({ attempts: 3 }), result);
    } finally {
      vi.useRealTimers();
    }
  });

  it('认领后中断的任务保留待查结果且不再次发送', async () => {
    const db = createMockD1();
    await ensureMigrations(db);
    const store = createDeliveryStore(db);
    await store.enqueue('reference', 'reference', {}, 1, { id: 1 }, 1000, 0);
    await store.claim('reference', 1000);
    await store.recoverInterrupted(6 * 60 * 1000);
    expect(await store.get('reference')).toMatchObject({ state: 'failed', error_code: 'delivery_interrupted' });
    expect(await store.due(6 * 60 * 1000)).toHaveLength(0);
  });

  it('投递过程抛错时按结果未知结算并回调终态', async () => {
    const db = createMockD1();
    await ensureMigrations(db);
    const store = createDeliveryStore(db);
    await store.enqueue('reference', 'reference', {}, 1, { id: 1 }, 0, 0);
    const onOutcome = vi.fn();
    const logger = { warn: vi.fn(), error: vi.fn() };
    const runner = createDeliveryRunner({
      deliver: async () => { throw new Error('failed after send'); },
      onOutcome,
      logger,
    });
    const env = { TG_BOT_DB: db };
    const result = await runner.run(env, 'reference');
    expect(result).toEqual({ status: 'unknown', code: 'delivery_interrupted' });
    await expect(store.get('reference')).resolves.toMatchObject({
      state: 'failed', error_code: 'delivery_interrupted',
    });
    expect(onOutcome).toHaveBeenCalledWith(env, expect.objectContaining({ key: 'reference' }), result);
    expect(logger.error).toHaveBeenCalledWith('delivery_job_interrupted', expect.any(Error), { kind: 'reference' });
  });
});
