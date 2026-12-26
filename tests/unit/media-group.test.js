import { describe, it, expect, vi } from 'vitest';
import { createMediaGroupModule } from '../../src/media-group.js';

function createModule(response) {
  const tgCall = vi.fn().mockResolvedValue(response);
  const confirm = vi.fn().mockResolvedValue({ status: 'delivered' });
  return { module: createMediaGroupModule({ tgCall, confirm }), tgCall, confirm };
}

const destination = {
  direction: 'user_to_admin',
  sourceChatId: 15,
  targetChatId: '-1001',
  topicId: 88,
  userId: 15,
};
const items = { 5: { id: 5 }, 1: { id: 1 } };

describe('相册投递', () => {
  it('按递增顺序批量复制，保留来源消息 ID，并逐项确认消息映射', async () => {
    const { module, tgCall, confirm } = createModule({
      ok: true, result: [{ message_id: 91 }, { message_id: 92 }],
    });
    expect(await module.deliver({}, { destination, items })).toEqual({ status: 'delivered' });
    expect(tgCall).toHaveBeenCalledWith({}, 'copyMessages', {
      chat_id: '-1001', from_chat_id: 15, message_thread_id: 88, message_ids: [1, 5],
    });
    expect(confirm.mock.calls.map(([, link]) => [link.message.message_id, link.targetMessageId]))
      .toEqual([[1, 91], [5, 92]]);
  });

  it('Telegram 跳过相册成员时记录未知交付，不猜测目标映射', async () => {
    const { module, confirm } = createModule({ ok: true, result: [{ message_id: 91 }] });
    expect(await module.deliver({}, { destination, items }))
      .toEqual({ status: 'unknown', code: 'album_partial_delivery' });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('相册明确限流时提供重试时间', async () => {
    const { module, confirm } = createModule({
      ok: false, error_code: 429, parameters: { retry_after: 12 },
    });
    expect(await module.deliver({}, { destination, items }))
      .toEqual({ status: 'retryable', code: 'rate_limited', retryAfter: 12 });
    expect(confirm).not.toHaveBeenCalled();
  });
});
