import { describe, it, expect, vi } from 'vitest';
import { createMockD1 } from '../helpers/mock-d1.js';
import { ensureMigrations } from '../../src/storage/migrations.js';
import { createD1Storage } from '../../src/storage/d1-storage.js';
import { createUpdateHandler, routeUpdate } from '../../src/update-router.js';

async function createStorage() {
  const db = createMockD1();
  await ensureMigrations(db, 1000);
  return { db, storage: createD1Storage(db) };
}

describe('Update idempotency', () => {
  it('同一 update_id 并发请求只执行一次副作用', async () => {
    const { storage } = await createStorage();
    const handleUpdate = vi.fn().mockResolvedValue(new Response('OK'));
    const update = { update_id: 42, message: { chat: { type: 'private' } } };

    const responses = await Promise.all([
      routeUpdate(update, { storage, handleUpdate, now: () => 2000 }),
      routeUpdate(update, { storage, handleUpdate, now: () => 2000 }),
    ]);

    expect(handleUpdate).toHaveBeenCalledTimes(1);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
  });

  it('已完成 Update 再次到达时直接返回成功', async () => {
    const { storage } = await createStorage();
    await storage.claimUpdate('42', 'message', 1000);
    await storage.completeUpdate('42', 1100);

    await expect(storage.claimUpdate('42', 'message', 1200)).resolves.toBe('duplicate');
  });

  it('处理状态超过五分钟后允许原子接管', async () => {
    const { storage } = await createStorage();
    await storage.claimUpdate('42', 'message', 1000);

    await expect(storage.claimUpdate('42', 'message', 301001))
      .resolves.toBe('reclaimed');
  });

  it('处理中且未超时的 Update 重复投递返回 duplicate', async () => {
    const { storage } = await createStorage();
    await storage.claimUpdate('42', 'message', 1000);

    // 5 分钟窗口内再次到达：不可重复处理，也不触发接管
    await expect(storage.claimUpdate('42', 'message', 1000 + 4 * 60 * 1000))
      .resolves.toBe('duplicate');
  });

  it('临时失败标记 retryable 并返回 500', async () => {
    const { storage } = await createStorage();
    const handleUpdate = vi.fn().mockRejectedValue(new Error('BOT_TOKEN=secret'));

    const response = await routeUpdate(
      { update_id: 42, message: { chat: { type: 'private' } } },
      { storage, handleUpdate, now: () => 2000 },
    );

    expect(response.status).toBe(500);
    expect(await storage.getProcessedUpdate('42')).toMatchObject({
      status: 'retryable',
      error_code: 'temporary',
    });
  });

  it('未知投递结果写入失败时仍确认 Update 而不请求 Telegram 重放', async () => {
    const { storage } = await createStorage();
    const writeError = new Error('local D1 write test');
    vi.spyOn(storage, 'failUpdate').mockRejectedValue(writeError);
    const retry = vi.spyOn(storage, 'markUpdateRetryable');
    const onPersistenceError = vi.fn();
    const response = await routeUpdate({ update_id: 43 }, {
      storage,
      handleUpdate: async () => ({ deliveryError: 'timeout' }),
      onPersistenceError,
    });
    expect(response.status).toBe(200);
    expect(retry).not.toHaveBeenCalled();
    expect(onPersistenceError).toHaveBeenCalledWith(writeError, { updateId: 43 });
  });

  it('retryable 记录重新投递时原子认领重试', async () => {
    const { storage } = await createStorage();
    await storage.claimUpdate('42', 'message', 1000);
    await storage.markUpdateRetryable('42', 'temporary');

    // Telegram 重投同一条 update：从 retryable 状态原子接管
    await expect(storage.claimUpdate('42', 'message', 2000)).resolves.toBe('reclaimed');
    await expect(storage.getProcessedUpdate('42')).resolves.toMatchObject({
      status: 'processing',
      error_code: null,
    });
  });
});

describe('Update 业务分发', () => {
  it('编辑消息按私聊和管理员群组分别路由', async () => {
    const conversation = {
      handleEditedPrivateMessage: vi.fn(),
      handleEditedAdminMessage: vi.fn(),
    };
    const handleUpdate = createUpdateHandler({
      conversation,
      supergroupId: '-100123',
    });

    await handleUpdate({
      edited_message: { chat: { id: 1, type: 'private' } },
    });
    await handleUpdate({
      edited_message: { chat: { id: -100123, type: 'supergroup' } },
    });

    expect(conversation.handleEditedPrivateMessage).toHaveBeenCalledTimes(1);
    expect(conversation.handleEditedAdminMessage).toHaveBeenCalledTimes(1);
  });
});
