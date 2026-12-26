import { describe, it, expect, vi } from 'vitest';
import {
  createTelegramClient,
  TelegramApiError,
  classifyTelegramError,
} from '../../src/telegram-client.js';
import { telegramResponse } from '../helpers/mock-telegram.js';

function createClient(fetchImpl, overrides = {}) {
  return createTelegramClient({
    botToken: '123:TEST',
    fetchImpl,
    sleep: vi.fn().mockResolvedValue(undefined),
    random: () => 0,
    timeoutMs: 100,
    ...overrides,
  });
}

describe('Telegram Client', () => {
  it('网络错误后最多重试两次并返回成功响应', async () => {
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new Error('network-1'))
      .mockRejectedValueOnce(new Error('network-2'))
      .mockResolvedValue(telegramResponse({ ok: true, result: { message_id: 1 } }));
    const client = createClient(fetchImpl);

    await expect(client.call('sendMessage', { chat_id: 1, text: 'x' }))
      .resolves.toEqual({ ok: true, result: { message_id: 1 } });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('网络错误重试超出总时限时立即放弃，不继续等待', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fetchImpl = vi.fn().mockRejectedValue(new Error('network-down'));
    // 首次失败即已超过总时限：不再睡眠重试，直接抛 network 分类
    const client = createClient(fetchImpl, { sleep, maxTotalMs: 1 });

    await expect(client.call('sendMessage', {})).rejects.toMatchObject({
      category: 'network',
      attempts: 1,
    });
    expect(sleep).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('Telegram 400 不重试并抛出分类错误', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(telegramResponse({
      ok: false,
      error_code: 400,
      description: 'Bad Request: chat not found',
    }, 400));
    const client = createClient(fetchImpl);

    await expect(client.call('sendMessage', {})).rejects.toMatchObject({
      category: 'chat_not_found',
      retryable: false,
      status: 400,
      method: 'sendMessage',
      attempts: 1,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('Telegram 429 按 retry_after 等待后最多重试一次', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(telegramResponse({
        ok: false,
        error_code: 429,
        description: 'Too Many Requests',
        parameters: { retry_after: 2 },
      }, 429))
      .mockResolvedValue(telegramResponse({ ok: true, result: true }));
    const client = createClient(fetchImpl, { sleep });

    await expect(client.call('sendMessage', {}))
      .resolves.toEqual({ ok: true, result: true });
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('Telegram 429 缺少 retry_after 时使用五秒默认值', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(telegramResponse({
        ok: false,
        error_code: 429,
        description: 'Too Many Requests',
      }, 429))
      .mockResolvedValue(telegramResponse({ ok: true, result: true }));
    const client = createClient(fetchImpl, { sleep });

    await client.call('sendMessage', {});

    expect(sleep).toHaveBeenCalledWith(5000);
  });

  it('429 连续两次失败后以 rate_limited 终止（attempts=2）', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    // 每次返回独立 Response（同一 Response body 只能消费一次）
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(telegramResponse({
        ok: false,
        error_code: 429,
        description: 'Too Many Requests',
        parameters: { retry_after: 1 },
      }, 429))
      .mockResolvedValueOnce(telegramResponse({
        ok: false,
        error_code: 429,
        description: 'Too Many Requests',
        parameters: { retry_after: 1 },
      }, 429));
    const client = createClient(fetchImpl, { sleep });

    await expect(client.call('sendMessage', {})).rejects.toMatchObject({
      category: 'rate_limited',
      attempts: 2,
    });
    expect(sleep).toHaveBeenCalledTimes(1); // 只等一次，第二次 429 直接终止
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('429 的 retry_after 超出总时限时不等待也不继续重试', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fetchImpl = vi.fn().mockResolvedValue(telegramResponse({
      ok: false,
      error_code: 429,
      description: 'Too Many Requests',
      parameters: { retry_after: 60 },
    }, 429));
    const client = createClient(fetchImpl, { sleep, maxTotalMs: 5000 });

    await expect(client.call('sendMessage', {})).rejects.toMatchObject({
      category: 'rate_limited',
      attempts: 1,
    });
    expect(sleep).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('AbortError 分类为 timeout，并遵守网络重试上限', async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const timeout = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const fetchImpl = vi.fn().mockRejectedValue(timeout);
    const client = createClient(fetchImpl, { sleep });

    await expect(client.call('sendMessage', {})).rejects.toMatchObject({
      category: 'timeout',
      retryable: true,
      attempts: 3,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('Telegram 5xx 最多重试两次', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => telegramResponse({
      ok: false,
      error_code: 500,
      description: 'Internal Server Error',
    }, 500));
    const client = createClient(fetchImpl);

    await expect(client.call('sendMessage', {})).rejects.toBeInstanceOf(TelegramApiError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('识别 Topic 不存在错误但不进行网络重试', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(telegramResponse({
      ok: false,
      error_code: 400,
      description: 'Bad Request: message thread not found',
    }, 400));
    const client = createClient(fetchImpl);

    await expect(client.call('sendMessage', {})).rejects.toMatchObject({
      category: 'topic_missing',
      retryable: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('非法 JSON 响应分类为 parse_error 且最多重试一次', async () => {
    const invalidResponse = () => new Response('not-json', { status: 502 });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(invalidResponse())
      .mockResolvedValueOnce(invalidResponse());
    const client = createClient(fetchImpl);

    await expect(client.call('sendMessage', {})).rejects.toMatchObject({
      category: 'parse_error',
      attempts: 2,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('classifyTelegramError（错误分类）', () => {
  it('可操作错误分类不重试：chat/user/message 与超长', () => {
    expect(classifyTelegramError({ status: 400, description: 'Bad Request: chat not found' }))
      .toEqual({ category: 'chat_not_found', retryable: false });
    expect(classifyTelegramError({ status: 400, description: 'Bad Request: user not found' }))
      .toEqual({ category: 'user_not_found', retryable: false });
    expect(classifyTelegramError({ status: 400, description: 'Bad Request: message to forward not found' }))
      .toEqual({ category: 'message_missing', retryable: false });
    expect(classifyTelegramError({ status: 400, description: 'Bad Request: message is too long' }))
      .toEqual({ category: 'message_too_long', retryable: false });
  });

  it('既有分类保持稳定：限流/服务端/Topic/403', () => {
    expect(classifyTelegramError({ status: 429, description: 'Too Many Requests', retryAfter: 3 }))
      .toMatchObject({ category: 'rate_limited', retryable: true });
    expect(classifyTelegramError({ status: 500, description: 'Internal' }))
      .toMatchObject({ category: 'server_error', retryable: true });
    expect(classifyTelegramError({ status: 400, description: 'topic deleted' }))
      .toMatchObject({ category: 'topic_missing', retryable: false });
    expect(classifyTelegramError({ status: 403, description: 'bot was blocked by the user' }))
      .toMatchObject({ category: 'user_unreachable', retryable: false });
    expect(classifyTelegramError({ status: 400, description: 'weird error' }))
      .toMatchObject({ category: 'invalid_request', retryable: false });
  });
});

it('有副作用的发送遇到网络异常时只尝试一次', async () => {
  const fetchImpl = vi.fn().mockRejectedValue(new Error('connection closed'));
  const client = createTelegramClient({ botToken: 'test', fetchImpl, sleep: async () => {} });
  await expect(client.call('copyMessage', {}, { retryAmbiguous: false }))
    .rejects.toMatchObject({ category: 'network', attempts: 1 });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
