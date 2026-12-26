/**
 * 主消息链路集成测试（走 worker.fetch 全链路）
 * 覆盖：验证→建话题→转发、媒体组、管理员回复、编辑通知、封禁拦截、屏蔽词、重复消息
 * 这是重构的安全网：任何行为回归都会在此暴露
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker.js';
import { createMockEnv } from '../helpers/mock-env.js';
import { createDeliveryStore } from '../../src/storage/delivery-store.js';
import { ensureMigrations } from '../../src/storage/migrations.js';
import { createD1Storage } from '../../src/storage/d1-storage.js';

const SUPERGROUP_ID = '-1001234567890';
const ADMIN_ID = 123456789;

function createWebhookRequest(update) {
  return new Request('https://worker.test/', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': 'test-webhook-secret-at-least-32-bytes',
    },
    body: JSON.stringify(update),
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * 可编程 Telegram mock：calls 记录全部调用；handler 可按 method 定制返回
 */
function createTelegramMock(handlers = {}) {
  const calls = [];
  async function fetchImpl(url, init) {
    if (String(url).includes('challenges.cloudflare.com/turnstile/v0/siteverify')) {
      return jsonResponse({ success: true });
    }
    const method = String(url).split('/').pop();
    const body = init?.body ? JSON.parse(init.body) : {};
    calls.push({ method, body });
    if (handlers[method]) {
      return jsonResponse(await handlers[method](body, calls));
    }
    if (method === 'sendMessage') {
      return jsonResponse({
        ok: true,
        result: {
          message_id: 1000 + calls.length,
          ...(body.message_thread_id != null ? { message_thread_id: body.message_thread_id } : {}),
        },
      });
    }
    if (method === 'forwardMessage' || method === 'copyMessage') {
      return jsonResponse({
        ok: true,
        result: {
          message_id: 2000 + calls.length,
          ...(body.message_thread_id != null ? { message_thread_id: body.message_thread_id } : {}),
        },
      });
    }
    if (method === 'createForumTopic') {
      return jsonResponse({ ok: true, result: { message_thread_id: 88 } });
    }
    if (method === 'copyMessages') {
      return jsonResponse({ ok: true, result: body.message_ids.map(id => ({ message_id: 3000 + id })) });
    }
    return jsonResponse({ ok: true, result: true });
  }
  return { calls, fetchImpl };
}

/** ctx.waitUntil 捕获执行队列，测试中可显式 flush（真正等待每个 promise） */
function createTestCtx() {
  const pending = [];
  return {
    ctx: { waitUntil: (promise) => { pending.push(Promise.resolve(promise)); } },
    async flush() {
      await Promise.all(pending);
      pending.length = 0;
    },
  };
}

async function send(update, env, telegram) {
  const { ctx, flush } = createTestCtx();
  const response = await worker.fetch(createWebhookRequest(update), env, ctx);
  // 不自动 flush：媒体组等场景需要先推进假定时器再 flush
  return { response, flush };
}

/** 预置 KV 验证状态（等价于已验证用户） */
async function preVerify(env, userId) {
  await env.TOPIC_MAP.put(`verified:${userId}`, '1', { expirationTtl: 3600 });
  await env.TOPIC_MAP.put(`verified_ts:${userId}`, String(Date.now()), { expirationTtl: 3600 });
}

/** 预置 KV 话题映射 */
async function seedTopic(env, userId, threadId) {
  await env.TOPIC_MAP.put(`user:${userId}`, JSON.stringify({
    thread_id: threadId,
    title: `用户${userId}`,
    closed: false,
  }));
  await env.TOPIC_MAP.put(`thread:${threadId}`, String(userId));
}

function privateMessage(userId, messageId, overrides = {}) {
  return {
    message_id: messageId,
    text: `消息-${messageId}`,
    chat: { id: userId, type: 'private' },
    from: { id: userId, first_name: `用户${userId}` },
    ...overrides,
  };
}

/** 包装为完整 update 信封（含 update_id） */
function messageUpdate(message, updateId) {
  return { update_id: updateId, message };
}

describe('主消息链路（worker.fetch 全链路）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('同资料连续消息不重复写 profile 快照（写去重）', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 222;
    await preVerify(env, userId);
    await seedTopic(env, userId, 99);

    // 统计 profile: 前缀的 KV 写入次数（其余键不受影响）
    const profilePuts = [];
    const origPut = env.TOPIC_MAP.put.bind(env.TOPIC_MAP);
    env.TOPIC_MAP.put = (key, value, opts) => {
      if (String(key).startsWith('profile:')) profilePuts.push(String(key));
      return origPut(key, value, opts);
    };

    // 相同资料连发两条消息：第二条不应重复写快照
    await send(messageUpdate(privateMessage(userId, 201), 8200), env, telegram);
    await send(messageUpdate(privateMessage(userId, 202), 8201), env, telegram);
    expect(profilePuts.length).toBe(1);

    // 资料变化后应再次写入，保证 KV 快照及时更新
    await send(messageUpdate(
      privateMessage(userId, 203, { from: { id: userId, first_name: '新名字' } }),
      8202,
    ), env, telegram);
    expect(profilePuts.length).toBe(2);
  });

  it('新用户消息 → 本地题库验证 → 答对后自动建话题并转发', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 111;

    // 1) 发消息 → 触发验证
    await send(messageUpdate(privateMessage(userId, 101, { text: '你好，管理员' }), 8100), env, telegram);
    const quiz = telegram.calls.find(c => c.method === 'sendMessage' && c.body.reply_markup);
    expect(quiz).toBeTruthy();
    expect(quiz.body.text).toContain('人机验证');
    const button = quiz.body.reply_markup.inline_keyboard.flat().find(b => b.callback_data?.startsWith('verify:'));
    expect(button).toBeTruthy();
    const [, verifyId] = button.callback_data.split(':');

    // 从 KV 读取服务端保存的正确答案索引（点击任意第一个按钮不保证正确）
    const chalRaw = await env.TOPIC_MAP.get(`chal:${verifyId}`);
    expect(chalRaw).toBeTruthy();
    const correctIdx = JSON.parse(chalRaw).answerIndex;

    // 验证状态未写入，消息未转发
    expect(telegram.calls.some(c => c.method === 'forwardMessage')).toBe(false);

    // 2) 答对 → 转发待发消息 + 建话题 + 落映射
    const callback = {
      update_id: 8101,
      callback_query: {
        id: 'cb-8101',
        from: { id: userId, first_name: '用户111' },
        data: `verify:${verifyId}:${correctIdx}`,
        message: { message_id: 101, chat: { id: userId }, text: quiz.body.text },
      },
    };
    const { flush } = await send(callback, env, telegram);
    await flush();

    const fwd = telegram.calls.find(c => c.method === 'forwardMessage');
    expect(fwd).toBeTruthy();
    expect(fwd.body).toMatchObject({
      chat_id: SUPERGROUP_ID,
      from_chat_id: userId,
      message_id: 101,
      message_thread_id: 88,
    });
    // 验证成功后题目消息应清空答题按钮，避免残留可点击选项
    const successEdit = telegram.calls.find(c => c.method === 'editMessageText');
    expect(successEdit).toBeTruthy();
    expect(successEdit.body.reply_markup).toEqual({ inline_keyboard: [] });
    expect(telegram.calls.some(c => c.method === 'createForumTopic')).toBe(true);
    expect(await env.TOPIC_MAP.get(`thread:88`)).toBe(String(userId));

    const storage = createD1Storage(env.TG_BOT_DB);
    const user = await storage.getUser(String(userId));
    expect(user).toMatchObject({ userId: String(userId), topicId: '88' });
    const link = await storage.getMessageLink('user_to_admin', String(userId), '101');
    expect(link).toMatchObject({ topicId: '88', userId: String(userId) });

    // 3) 已通过验证的用户再次发消息 → 直接转发不再弹题
    telegram.calls.length = 0;
    await send(messageUpdate(privateMessage(userId, 102, { text: '第二条消息' }), 8102), env, telegram);
    expect(telegram.calls.some(c => c.method === 'forwardMessage' && c.body.message_id === 102)).toBe(true);
  });

  it('验证回放结果未知时不告知已送达，两个有效挑战的并发回调仅尝试一次', async () => {
    const telegram = createTelegramMock({
      forwardMessage: async () => { throw new Error('local mock network failure'); },
    });
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 340;
    await seedTopic(env, userId, 541);
    await send(messageUpdate(privateMessage(userId, 117), 8110), env, telegram);
    const quiz = telegram.calls.find(call => call.method === 'sendMessage' && call.body.reply_markup);
    const button = quiz.body.reply_markup.inline_keyboard.flat().find(item => item.callback_data?.startsWith('verify:'));
    const [, verifyId] = button.callback_data.split(':');
    const challenge = await env.TOPIC_MAP.get(`chal:${verifyId}`);
    await env.TOPIC_MAP.put('chal:parallel-challenge', challenge);
    const { answerIndex } = JSON.parse(challenge);
    const callback = {
      from: { id: userId, first_name: '验证用户' },
      data: `verify:${verifyId}:${answerIndex}`,
      message: { message_id: 102, chat: { id: userId }, text: quiz.body.text },
    };

    const results = await Promise.all([verifyId, 'parallel-challenge'].map((challengeId, index) => send({
      update_id: 8111 + index,
      callback_query: { ...callback, id: String(index), data: `verify:${challengeId}:${answerIndex}` },
    }, env, telegram)));
    await Promise.all(results.map(result => result.flush()));
    const store = createDeliveryStore(env.TG_BOT_DB);
    await expect(store.get('reference:user_to_admin:340:117')).resolves.toMatchObject({
      state: 'failed', error_code: 'network',
    });

    expect(telegram.calls.filter(call => call.method === 'forwardMessage')).toHaveLength(1);
    expect(telegram.calls.filter(call => call.method === 'copyMessage')).toHaveLength(0);
    expect(telegram.calls.some(call => call.method === 'sendMessage' && call.body.text.includes('无法确认消息是否送达'))).toBe(true);
    await expect(createD1Storage(env.TG_BOT_DB).getMessageLink('user_to_admin', userId, 117)).resolves.toBeNull();
  });

  it('答题错误时提示只追加一次（幂等）', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 333;

    await send(messageUpdate(privateMessage(userId, 301, { text: '验证我' }), 8300), env, telegram);
    const quiz = telegram.calls.find(c => c.method === 'sendMessage' && c.body.reply_markup);
    const button = quiz.body.reply_markup.inline_keyboard.flat().find(b => b.callback_data?.startsWith('verify:'));
    const [, verifyId] = button.callback_data.split(':');
    const chalRaw = await env.TOPIC_MAP.get(`chal:${verifyId}`);
    const correctIdx = JSON.parse(chalRaw).answerIndex;
    const wrongIdx = correctIdx === 0 ? 1 : 0;

    // 第一次答错 → toast 提示 + 题目消息追加 hint
    await send({
      update_id: 8301,
      callback_query: {
        id: 'cb-w1',
        from: { id: userId, first_name: '用户333' },
        data: `verify:${verifyId}:${wrongIdx}`,
        message: { message_id: 301, chat: { id: userId }, text: quiz.body.text },
      },
    }, env, telegram);

    const edited = telegram.calls.filter(c => c.method === 'editMessageText');
    expect(edited).toHaveLength(1);
    expect(edited[0].body.text).toContain('回答不正确');

    // 第二次答错 → message.text 已含 hint，不应再次追加
    telegram.calls.length = 0;
    await send({
      update_id: 8302,
      callback_query: {
        id: 'cb-w2',
        from: { id: userId, first_name: '用户333' },
        data: `verify:${verifyId}:${correctIdx === 0 ? 1 : 0}`,
        message: { message_id: 301, chat: { id: userId }, text: edited[0].body.text },
      },
    }, env, telegram);

    expect(telegram.calls.filter(c => c.method === 'editMessageText')).toHaveLength(0);
  });

  it('并发发现话题丢失时，未交接到验证的消息记录失败', async () => {
    let release;
    const concurrent = new Promise(resolve => { release = resolve; });
    let reached = 0;
    const telegram = createTelegramMock({
      forwardMessage: async () => {
        reached++;
        if (reached === 2) release();
        await concurrent;
        return { ok: false, error_code: 400, description: 'Bad Request: message thread not found' };
      },
    });
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 642;
    await preVerify(env, userId);
    await seedTopic(env, userId, 1542);

    const results = await Promise.all([621, 622].map((id, index) => send(
      messageUpdate(privateMessage(userId, id), 9250 + index), env, telegram,
    )));
    await Promise.all(results.map(result => result.flush()));
    const storage = createD1Storage(env.TG_BOT_DB);
    const updates = await Promise.all([9250, 9251].map(id => storage.getProcessedUpdate(id)));
    expect(updates.map(update => update.status).sort()).toEqual(['completed', 'failed']);
    expect(updates.find(update => update.status === 'failed').error_code).toBe('topic_binding_changed');
    expect(telegram.calls.filter(call => call.body?.reply_markup && call.body.chat_id === userId)).toHaveLength(1);
  });

  it('每日保留期清理在投递配置缺失时仍执行', async () => {
    const env = createMockEnv({ BOT_TOKEN: undefined });
    const db = env.TG_BOT_DB;
    await ensureMigrations(db);
    const storage = createD1Storage(db);
    await storage.claimUpdate(9800, 'message', 1);
    const { ctx, flush } = createTestCtx();
    worker.scheduled({ cron: '0 3 * * *' }, env, ctx);
    await flush();
    expect(await storage.getProcessedUpdate(9800)).toBeNull();
  });

  it('媒体组在延迟窗口后复制原消息到话题并保存映射', async () => {
    vi.useFakeTimers();
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 222;
    await preVerify(env, userId);
    await seedTopic(env, userId, 88);

    const photo = privateMessage(userId, 201, {
      text: undefined,
      media_group_id: 'mg-201',
      photo: [{ file_id: 'photo-f1', width: 100, height: 100 }],
    });
    const { flush } = await send(messageUpdate(photo, 8201), env, telegram);
    await vi.advanceTimersByTimeAsync(3000);
    await flush();

    const mediaCall = telegram.calls.find(c => c.method === 'copyMessages');
    expect(mediaCall).toBeTruthy();
    expect(mediaCall.body).toMatchObject({
      chat_id: SUPERGROUP_ID,
      message_thread_id: 88,
    });
    expect(mediaCall.body.message_ids).toEqual([201]);
    await expect(createD1Storage(env.TG_BOT_DB).getMessageLink('user_to_admin', userId, 201))
      .resolves.toMatchObject({ targetMessageId: '3201' });
  });

  it('媒体组新消息更新时间戳，旧 timer 不会提前发送', async () => {
    vi.useFakeTimers();
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 223;
    await preVerify(env, userId);
    await seedTopic(env, userId, 89);

    const first = await send(messageUpdate(privateMessage(userId, 211, {
      text: undefined,
      media_group_id: 'mg-timestamp',
      photo: [{ file_id: 'photo-first', width: 100, height: 100 }],
    }), 8211), env, telegram);
    await vi.advanceTimersByTimeAsync(2000);
    const second = await send(messageUpdate(privateMessage(userId, 212, {
      text: undefined,
      media_group_id: 'mg-timestamp',
      photo: [{ file_id: 'photo-second', width: 100, height: 100 }],
    }), 8212), env, telegram);

    await vi.advanceTimersByTimeAsync(1000);
    expect(telegram.calls.some(call => call.method === 'copyMessages')).toBe(false);

    await vi.advanceTimersByTimeAsync(2000);
    await first.flush();
    await second.flush();

    const mediaCalls = telegram.calls.filter(call => call.method === 'copyMessages');
    expect(mediaCalls).toHaveLength(1);
    expect(mediaCalls[0].body.message_ids).toEqual([211, 212]);
  });

  it('媒体组发送失败持久保留且定时任务不重发永久失败', async () => {
    vi.useFakeTimers();
    const telegram = createTelegramMock({
      copyMessages: async () => ({ ok: false, error_code: 400, description: 'media group rejected' }),
    });
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 224;
    await preVerify(env, userId);
    await seedTopic(env, userId, 90);

    const failed = await send(messageUpdate(privateMessage(userId, 222, {
      text: undefined,
      media_group_id: 'mg-failed',
      photo: [{ file_id: 'photo-failed' }],
    }), 8222), env, telegram);
    await vi.advanceTimersByTimeAsync(3000);
    await failed.flush();
    const store = createDeliveryStore(env.TG_BOT_DB);
    await expect(store.get('album:user_to_admin:224:mg-failed:90')).resolves.toMatchObject({
      state: 'failed', error_code: 'invalid_request',
    });
    const { ctx, flush } = createTestCtx();
    worker.scheduled({ cron: '* * * * *' }, env, ctx);
    await flush();
    expect(telegram.calls.filter(call => call.method === 'copyMessages')).toHaveLength(1);
  });

  it('Telegram 限流时确认入队，Cron 到期只重试投递环节', async () => {
    vi.useFakeTimers();
    let rateLimited = true;
    const telegram = createTelegramMock({
      forwardMessage: async body => rateLimited
        ? { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 30 } }
        : { ok: true, result: { message_id: 7221, message_thread_id: body.message_thread_id } },
    });
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 284;
    await preVerify(env, userId);
    await seedTopic(env, userId, 328);
    const { response, flush } = await send(messageUpdate(privateMessage(userId, 621), 9121), env, telegram);
    await flush();
    expect(response.status).toBe(200);
    const store = createDeliveryStore(env.TG_BOT_DB);
    const key = 'reference:user_to_admin:284:621';
    await expect(store.get(key)).resolves.toMatchObject({ state: 'ready' });

    const scheduled = async () => {
      const task = createTestCtx();
      worker.scheduled({ cron: '* * * * *' }, env, task.ctx);
      await task.flush();
    };
    await scheduled();
    expect(telegram.calls.filter(call => call.method === 'forwardMessage')).toHaveLength(1);
    rateLimited = false;
    await vi.advanceTimersByTimeAsync(30000);
    await scheduled();
    expect(telegram.calls.filter(call => call.method === 'forwardMessage')).toHaveLength(2);
    await expect(store.get(key)).resolves.toMatchObject({ state: 'done' });
    await expect(createD1Storage(env.TG_BOT_DB).getMessageLink('user_to_admin', userId, 621))
      .resolves.toMatchObject({ targetMessageId: '7221' });
  });

  it('管理员补发实时核对角色，权限查询限流后仍会核对撤权', async () => {
    vi.useFakeTimers();
    let membership = 'administrator';
    const retryAfter = { ok: false, error_code: 429, parameters: { retry_after: 30 } };
    const telegram = createTelegramMock({
      copyMessage: async () => retryAfter,
      getChatMember: async () => membership === 'unavailable'
        ? retryAfter : { ok: true, result: { status: membership } },
    });
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    await seedTopic(env, 390, 944);
    const { flush } = await send(messageUpdate({
      chat: { id: Number(SUPERGROUP_ID), type: 'supergroup' },
      from: { id: 89439 }, message_thread_id: 944, message_id: 516, text: '客服回复',
    }, 9701), env, telegram);
    await flush();

    const scheduled = async () => {
      await vi.advanceTimersByTimeAsync(30000);
      const task = createTestCtx();
      worker.scheduled({ cron: '* * * * *' }, env, task.ctx);
      await task.flush();
    };
    const store = createDeliveryStore(env.TG_BOT_DB);
    const key = `reference:admin_to_user:${SUPERGROUP_ID}:516`;
    membership = 'unavailable';
    await scheduled();
    await expect(store.get(key)).resolves.toMatchObject({ state: 'ready', error_code: 'admin_check_unavailable' });
    membership = 'member';
    await scheduled();
    await expect(store.get(key)).resolves.toMatchObject({ state: 'failed', error_code: 'sender_unauthorized' });
    expect(telegram.calls.filter(call => call.method === 'getChatMember')).toHaveLength(3);
    expect(telegram.calls.filter(call => call.method === 'copyMessage')).toHaveLength(1);
  });

  it('相册排队后撤销验证时停止投递', async () => {
    vi.useFakeTimers();
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 302;
    await preVerify(env, userId);
    await seedTopic(env, userId, 1302);
    const { flush } = await send(messageUpdate(privateMessage(userId, 710, {
      text: undefined, media_group_id: 'reset-album', photo: [{ file_id: 'demo' }],
    }), 9710), env, telegram);
    await env.TOPIC_MAP.delete(`verified:${userId}`);
    await vi.advanceTimersByTimeAsync(3000);
    await flush();
    expect(telegram.calls.filter(call => call.method === 'copyMessages')).toHaveLength(0);
    await expect(createDeliveryStore(env.TG_BOT_DB).get('album:user_to_admin:302:reset-album:1302'))
      .resolves.toMatchObject({ state: 'failed', error_code: 'conversation_unavailable' });
  });

  it('动态管理员撤权后不能通过编辑已经转发的相册通知用户', async () => {
    vi.useFakeTimers();
    let role = 'administrator';
    const telegram = createTelegramMock({ getChatMember: async () => ({ ok: true, result: { status: role } }) });
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    await seedTopic(env, 491, 763);
    const message = {
      chat: { id: Number(SUPERGROUP_ID), type: 'supergroup' }, from: { id: 67831 },
      message_thread_id: 763, message_id: 909, media_group_id: 'staff-album',
    };
    const { flush } = await send(messageUpdate(message, 9730), env, telegram);
    await vi.advanceTimersByTimeAsync(3000);
    await flush();
    expect(telegram.calls.filter(call => call.method === 'copyMessages')).toHaveLength(1);
    role = 'member';
    await send({ update_id: 9731, edited_message: { ...message, caption: '编辑' } }, env, telegram);
    expect(telegram.calls.filter(call => call.method === 'getChatMember')).toHaveLength(3);
    expect(telegram.calls.some(call => call.method === 'sendMessage' && call.body.chat_id === 491)).toBe(false);
  });

  it('过期 Update 被重新认领时复用已确认的投递映射', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    await ensureMigrations(env.TG_BOT_DB);
    const storage = createD1Storage(env.TG_BOT_DB);
    await storage.claimUpdate(9741, 'message', 1);
    await storage.saveMessageLink({
      direction: 'user_to_admin', sourceChatId: 491, sourceMessageId: 910,
      targetChatId: SUPERGROUP_ID, targetMessageId: 721, userId: 491, topicId: 763,
    });
    const { response, flush } = await send(messageUpdate(privateMessage(491, 910), 9741), env, telegram);
    await flush();
    expect(response.status).toBe(200);
    expect(telegram.calls).toEqual([]);
    await expect(storage.getProcessedUpdate(9741)).resolves.toMatchObject({ status: 'completed' });
  });

  it('回复失败会引用原客服消息并记录 Update 的失败类别', async () => {
    const telegram = createTelegramMock({
      copyMessage: async () => ({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }),
    });
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    await seedTopic(env, 339, 943);
    await send(messageUpdate({
      chat: { id: Number(SUPERGROUP_ID), type: 'supergroup' },
      from: { id: ADMIN_ID }, message_thread_id: 943, message_id: 515, text: '客服回复',
    }, 9700), env, telegram);
    expect(telegram.calls.find(call => call.method === 'sendMessage')?.body).toMatchObject({
      message_thread_id: 943, reply_parameters: { message_id: 515 },
      text: expect.stringContaining('用户已屏蔽机器人'),
    });
    await expect(createD1Storage(env.TG_BOT_DB).getProcessedUpdate(9700))
      .resolves.toMatchObject({ status: 'failed', error_code: 'user_unreachable' });
  });

  it('管理员能回复只在 D1 绑定的话题，旧 KV 反查不能恢复已解绑话题', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const db = createD1Storage(env.TG_BOT_DB);
    await ensureMigrations(env.TG_BOT_DB);
    await db.ensureUser({ userId: '900' });
    await db.updateUserState(900, { topicId: 972 });
    const reply = { chat: { id: Number(SUPERGROUP_ID), type: 'supergroup' }, from: { id: ADMIN_ID }, message_thread_id: 972, message_id: 901, text: '回复' };
    await send(messageUpdate(reply, 9191), env, telegram);
    expect(telegram.calls.filter(call => call.method === 'copyMessage')).toHaveLength(1);
    await db.clearTopic(900, 972);
    await seedTopic(env, 900, 972);
    await send(messageUpdate({ ...reply, message_id: 902 }, 9192), env, telegram);
    expect(telegram.calls.filter(call => call.method === 'copyMessage')).toHaveLength(1);
  });

  it('管理员在话题内回复 → copyMessage 直达用户并落 admin_to_user 映射', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 333;
    await seedTopic(env, userId, 88);

    await send({
      update_id: 8301,
      message: {
        message_id: 501,
        text: '已收到，马上处理',
        chat: { id: SUPERGROUP_ID, type: 'supergroup' },
        message_thread_id: 88,
        from: { id: ADMIN_ID, first_name: '管理员' },
      },
    }, env, telegram);

    const copy = telegram.calls.find(c => c.method === 'copyMessage');
    expect(copy).toBeTruthy();
    expect(copy.body).toMatchObject({
      chat_id: userId,
      from_chat_id: SUPERGROUP_ID,
      message_id: 501,
    });
    const storage = createD1Storage(env.TG_BOT_DB);
    const link = await storage.getMessageLink('admin_to_user', String(SUPERGROUP_ID), '501');
    expect(link).toMatchObject({ userId: String(userId), topicId: '88' });
  });

  it('用户编辑消息 → 管理员话题收到修改通知并更新快照', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 444;
    await preVerify(env, userId);
    await seedTopic(env, userId, 88);

    await send(messageUpdate(privateMessage(userId, 601, { text: '旧内容' }), 8400), env, telegram);
    expect(telegram.calls.some(c => c.method === 'forwardMessage' && c.body.message_id === 601)).toBe(true);

    telegram.calls.length = 0;
    await send({
      update_id: 8401,
      edited_message: privateMessage(userId, 601, { text: '新内容', edit_date: 3000 }),
    }, env, telegram);

    const notice = telegram.calls.find(c => c.method === 'sendMessage' && c.body.message_thread_id === '88');
    expect(notice).toBeTruthy();
    expect(notice.body.text).toContain('用户修改了消息');
    expect(notice.body.text).toContain('新内容');

    // 再次编辑相同内容 → 不重复通知
    telegram.calls.length = 0;
    await send({
      update_id: 8402,
      edited_message: privateMessage(userId, 601, { text: '新内容', edit_date: 4000 }),
    }, env, telegram);
    expect(telegram.calls.some(c => c.method === 'sendMessage' && c.body.message_thread_id === '88')).toBe(false);
  });

  it('封禁用户发消息 → 每小时提示一次且不转发', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 555;
    await env.TOPIC_MAP.put(`banned:${userId}`, '1');

    await send(messageUpdate(privateMessage(userId, 701, { text: '我是被封禁的人' }), 8500), env, telegram);

    const notice = telegram.calls.find(c => c.method === 'sendMessage' && c.body.chat_id === userId);
    expect(notice.body.text).toContain('封禁');
    expect(telegram.calls.some(c => c.method === 'forwardMessage')).toBe(false);
    // 重复发送不再重复提示
    telegram.calls.length = 0;
    await send(messageUpdate(privateMessage(userId, 702), 8501), env, telegram);
    expect(telegram.calls.some(c => c.method === 'sendMessage' && c.body.chat_id === userId)).toBe(false);
  });

  it('封禁提醒按小时窗口重置（TTL 过期后可再次提醒）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-08T00:00:00Z'));
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 668;
    await env.TOPIC_MAP.put(`banned:${userId}`, '1');

    // 第一条：提醒一次
    await send(messageUpdate(privateMessage(userId, 801, { text: '第一条' }), 8601), env, telegram);
    expect(telegram.calls.filter(c => c.method === 'sendMessage' && c.body.chat_id === userId)).toHaveLength(1);

    // 1 小时内重复发送：不再提醒
    telegram.calls.length = 0;
    await send(messageUpdate(privateMessage(userId, 802, { text: '第二条' }), 8602), env, telegram);
    expect(telegram.calls.some(c => c.method === 'sendMessage' && c.body.chat_id === userId)).toBe(false);

    // 越过 1 小时窗口：可再次提醒
    vi.setSystemTime(new Date('2026-08-08T01:05:00Z'));
    telegram.calls.length = 0;
    await send(messageUpdate(privateMessage(userId, 803, { text: '第三条' }), 8603), env, telegram);
    expect(telegram.calls.filter(c => c.method === 'sendMessage' && c.body.chat_id === userId)).toHaveLength(1);
  });

  it('/addword 添加屏蔽词后命中消息被拦截', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();

    await send({
      update_id: 8501,
      message: {
        message_id: 801,
        text: '/addword 违禁词',
        chat: { id: SUPERGROUP_ID, type: 'supergroup' },
        from: { id: ADMIN_ID },
      },
    }, env, telegram);
    expect(telegram.calls.some(c => c.method === 'sendMessage' && c.body.text.includes('已添加屏蔽词'))).toBe(true);

    const userId = 777;
    await preVerify(env, userId);
    await send(messageUpdate(privateMessage(userId, 802, { text: '这条消息含违禁词' }), 8600), env, telegram);

    const blocked = telegram.calls.find(c => c.method === 'sendMessage' && c.body.chat_id === userId);
    expect(blocked.body.text).toContain('拦截');
    expect(telegram.calls.some(c => c.method === 'forwardMessage')).toBe(false);
  });

  it('相同内容重复发送触发垃圾拦截并通知管理员', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 666;
    await preVerify(env, userId);
    await seedTopic(env, userId, 88);

    let flush;
    for (let i = 0; i < 3; i += 1) {
      ({ flush } = await send(messageUpdate(privateMessage(userId, 900 + i, { text: '重复骚扰内容' }), 8700 + i), env, telegram));
    }
    // 等待 waitUntil 中的 spam 统计写入
    await flush();

    // 前 2 条转发，第 3 条被垃圾检测拦截
    expect(telegram.calls.filter(c => c.method === 'forwardMessage')).toHaveLength(2);
    const spamNotice = telegram.calls.find(c => c.method === 'sendMessage' && c.body.chat_id === SUPERGROUP_ID);
    expect(spamNotice.body.text).toContain('骚扰');
    // 用户已有话题：告警应发到该话题而非 General，提示文案与实际一致
    expect(spamNotice.body.message_thread_id).toBe(88);
    expect(spamNotice.body.text).toContain('已发送到该用户话题');
    expect(await env.TOPIC_MAP.get('stats:spam:total')).toBe('1');
  });

  it('普通用户私聊发管理指令只给一次性提示，且不转发消息', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 777;
    await preVerify(env, userId);
    await seedTopic(env, userId, 88);

    // 第一次发 /menu：应收到友好提示，且不触发任何转发
    await send(messageUpdate(privateMessage(userId, 910, { text: '/menu' }), 8801), env, telegram);
    const hints = telegram.calls.filter(c => c.method === 'sendMessage' && c.body.chat_id === userId);
    expect(hints).toHaveLength(1);
    expect(hints[0].body.text).toContain('仅供管理员');
    expect(telegram.calls.filter(c => c.method === 'forwardMessage')).toHaveLength(0);

    // 同一小时内再次发送：节流生效，不再重复打扰
    await send(messageUpdate(privateMessage(userId, 911, { text: '/sysinfo' }), 8802), env, telegram);
    const hintsAfter = telegram.calls.filter(c => c.method === 'sendMessage' && c.body.chat_id === userId);
    expect(hintsAfter).toHaveLength(1);
  });

  it('新消息同样应用 D1 动态规则（自动回复与拦截）', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 555;
    await preVerify(env, userId);
    await seedTopic(env, userId, 88);

    // 直接写入 D1 规则（等价于管理员后台创建后落库）
    const storage = createD1Storage(env.TG_BOT_DB);
    await storage.upsertRule({
      ruleId: 'auto1', ruleType: 'auto_reply', matchType: 'contains',
      pattern: '客服电话', responseText: '请稍等，客服马上回复', action: 'reply_and_forward',
      priority: 5, enabled: true,
    });
    await storage.upsertRule({
      ruleId: 'block1', ruleType: 'blocked_keyword', matchType: 'contains',
      pattern: '敏感词X', action: 'reject',
      priority: 1, enabled: true,
    });

    // 命中 auto_reply 规则：自动回复 + 仍然转发
    await send(messageUpdate(privateMessage(userId, 701, { text: '请问客服电话是多少' }), 9101), env, telegram);
    const autoReply = telegram.calls.find(c => c.method === 'sendMessage' && c.body.chat_id === userId && c.body.text.includes('客服马上回复'));
    expect(autoReply).toBeTruthy();
    expect(telegram.calls.some(c => c.method === 'forwardMessage')).toBe(true);

    // 命中 D1 blocked_keyword 规则：拦截且不再转发
    await send(messageUpdate(privateMessage(userId, 702, { text: '这里有敏感词X' }), 9102), env, telegram);
    const blockedNotice = telegram.calls.filter(c => c.method === 'sendMessage' && c.body.chat_id === userId).at(-1);
    expect(blockedNotice.body.text).toContain('拦截');
    expect(telegram.calls.filter(c => c.method === 'forwardMessage')).toHaveLength(1);
  });

  it('验证页与回调响应禁用缓存（单次链接防缓存误判）', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv({
      TURNSTILE_SITE_KEY: '0x4AAAAAAA-test',
      TURNSTILE_SECRET_KEY: 'test-secret',
      VERIFICATION_PAGE_URL: 'https://gw.example.workers.dev',
    });

    // GET /verify 页面
    const pageRes = await worker.fetch(
      new Request('https://worker.test/verify?code=abc&uid=1', { method: 'GET' }),
      env,
      { waitUntil() {} },
    );
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get('Cache-Control')).toBe('no-store');

    // 缺参的 /verify 错误页
    const errRes = await worker.fetch(
      new Request('https://worker.test/verify', { method: 'GET' }),
      env,
      { waitUntil() {} },
    );
    expect(errRes.headers.get('Cache-Control')).toBe('no-store');

    // POST /verify-callback 的 JSON 响应（非法 JSON → 400）
    const cbRes = await worker.fetch(
      new Request('https://worker.test/verify-callback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad json',
      }),
      env,
      { waitUntil() {} },
    );
    expect(cbRes.status).toBe(400);
    expect(cbRes.headers.get('Cache-Control')).toBe('no-store');
    expect(cbRes.headers.get('content-type')).toContain('application/json');
  });

  it('/verify 针对恶意/非法参数直接返回错误降级页面', async () => {
    const env = createMockEnv({
      TURNSTILE_SITE_KEY: '0x4AAAAAAA-test',
      TURNSTILE_SECRET_KEY: 'test-secret',
    });
    const resBadUid = await worker.fetch(
      new Request('https://worker.test/verify?code=validcode&uid=123%27%22<script>', { method: 'GET' }),
      env,
      { waitUntil() {} },
    );
    const htmlBadUid = await resBadUid.text();
    expect(htmlBadUid).toContain('无法继续验证');

    const resBadCode = await worker.fetch(
      new Request('https://worker.test/verify?code=bad%20code!@#&uid=12345', { method: 'GET' }),
      env,
      { waitUntil() {} },
    );
    const htmlBadCode = await resBadCode.text();
    expect(htmlBadCode).toContain('无法继续验证');
  });

  it('/verify-callback 探测不匹配时主动清理 code，且单 IP 超频触发限流', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv({
      TURNSTILE_SITE_KEY: '0x4AAAAAAA-test',
      TURNSTILE_SECRET_KEY: 'test-secret',
    });
    await env.TOPIC_MAP.put('turnstile_code:test-probe-code', '1000');

    const resMismatch = await worker.fetch(
      new Request('https://worker.test/verify-callback', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' },
        body: JSON.stringify({ token: 'mock-valid-token', code: 'test-probe-code', userId: '2000' }),
      }),
      env,
      { waitUntil() {} },
    );
    expect(resMismatch.status).toBe(403);
    const mismatchData = await resMismatch.json();
    expect(mismatchData.error).toBe('code_invalid_or_expired');
    const afterProbe = await env.TOPIC_MAP.get('turnstile_code:test-probe-code');
    expect(afterProbe).toBeNull();

    // 畸形入参：token 为对象、数组、空字符串或超长等，本地直接 400
    const badTokens = [{}, [], '', '   ', 'x'.repeat(2049)];
    for (const badToken of badTokens) {
      const resBad = await worker.fetch(
        new Request('https://worker.test/verify-callback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: badToken, code: 'valid_code', userId: '12345' }),
        }),
        env,
        { waitUntil() {} },
      );
      expect(resBad.status).toBe(400);
      const badData = await resBad.json();
      expect(badData.error).toBe('missing_params');
    }

    for (let i = 0; i < 15; i += 1) {
      await worker.fetch(
        new Request('https://worker.test/verify-callback', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'cf-connecting-ip': '9.9.9.9' },
          body: JSON.stringify({ token: 't', code: 'c', userId: '1' }),
        }),
        env,
        { waitUntil() {} },
      );
    }
    const resRateLimited = await worker.fetch(
      new Request('https://worker.test/verify-callback', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '9.9.9.9' },
        body: JSON.stringify({ token: 't', code: 'c', userId: '1' }),
      }),
      env,
      { waitUntil() {} },
    );
    expect(resRateLimited.status).toBe(429);
    const rlData = await resRateLimited.json();
    expect(rlData.error).toBe('rate_limited');
  });

  it('话题健康连续未知错误达到上限后暂停转发并提示用户', async () => {
    const telegram = createTelegramMock({
      // 探测消息发往超级群时返回未知错误；对用户的普通消息保持成功
      sendMessage: async (body) => {
        if (body.chat_id === SUPERGROUP_ID) {
          return { ok: false, description: 'unexpected error 500' };
        }
        return { ok: true, result: { message_id: 1 } };
      },
    });
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 444;
    await preVerify(env, userId);
    // 使用本文件其他用例未用过的 threadId，避免线程健康内存缓存（60s TTL）跳过探测
    await seedTopic(env, userId, 777);

    // 前 4 条：探测未知错误但消息仍转发，重试计数累计到 4
    for (let i = 0; i < 4; i += 1) {
      await send(messageUpdate(privateMessage(userId, 800 + i, { text: `消息-${i}` }), 9200 + i), env, telegram);
    }
    expect(telegram.calls.filter(c => c.method === 'forwardMessage')).toHaveLength(4);

    // 第 5 条：重试计数超过上限（4 > 3），暂停转发并提示
    await send(messageUpdate(privateMessage(userId, 804, { text: '消息-4' }), 9204), env, telegram);
    expect(telegram.calls.filter(c => c.method === 'forwardMessage')).toHaveLength(4);
    const notice = telegram.calls.find(c => c.method === 'sendMessage' && c.body.chat_id === userId);
    expect(notice.body.text).toContain('暂时无法接收');
    // 计数器被清除，后续可重试
    expect(await env.TOPIC_MAP.get(`retry:${userId}`)).toBe(null);
  });

  it('forum_topic_closed 迁移旧绑定并写入 D1 关闭状态', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    // 预置多条用户记录，仅 444 关联 thread 88；不写 thread:88 映射以触发降级全量扫描
    await env.TOPIC_MAP.put('user:444', JSON.stringify({ thread_id: 88, title: '用户444', closed: false }));
    await env.TOPIC_MAP.put('user:555', JSON.stringify({ thread_id: 99, title: '用户555', closed: false }));

    const { flush } = await send({
      update_id: 9501,
      message: {
        message_id: 1,
        chat: { id: SUPERGROUP_ID, type: 'supergroup' },
        forum_topic_closed: true,
        message_thread_id: 88,
      },
    }, env, telegram);
    await flush();

    const closed = JSON.parse(await env.TOPIC_MAP.get('user:444'));
    expect(closed.closed).toBe(true);
    const untouched = JSON.parse(await env.TOPIC_MAP.get('user:555'));
    expect(untouched.closed).toBe(false);
  });

  it('已验证用户发 /start 或 /cancel 不转发到管理话题', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 777;
    await preVerify(env, userId);
    await seedTopic(env, userId, 88);

    await send(messageUpdate(privateMessage(userId, 701, { text: '/start' }), 9601), env, telegram);
    await send(messageUpdate(privateMessage(userId, 702, { text: '/cancel' }), 9602), env, telegram);

    expect(telegram.calls.filter(c => c.method === 'forwardMessage')).toHaveLength(0);
    // 未验证用户发 /start 仍触发验证流程（不转发但下发验证）
    const freshEnv = createMockEnv();
    const newUserId = 778;
    const telegram2 = createTelegramMock();
    vi.stubGlobal('fetch', telegram2.fetchImpl);
    await send(messageUpdate(privateMessage(newUserId, 703, { text: '/start' }), 9603), freshEnv, telegram2);
    expect(telegram2.calls.filter(c => c.method === 'forwardMessage')).toHaveLength(0);
    expect(telegram2.calls.some(c => c.method === 'sendMessage' && c.body.chat_id === newUserId)).toBe(true);
  });

  it('未知指令给一次性提示，且 /start 深链参数仍触发验证', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 779;
    await preVerify(env, userId);
    await seedTopic(env, userId, 88);

    // 未知指令：提示一次，不转发
    await send(messageUpdate(privateMessage(userId, 901, { text: '/randomcmd' }), 9701), env, telegram);
    let hints = telegram.calls.filter(c => c.method === 'sendMessage' && c.body.chat_id === userId);
    expect(hints).toHaveLength(1);
    expect(hints[0].body.text).toContain('未识别的指令');
    expect(telegram.calls.filter(c => c.method === 'forwardMessage')).toHaveLength(0);

    // 同一小时内再次发送未知指令：节流，不重复打扰
    telegram.calls.length = 0;
    await send(messageUpdate(privateMessage(userId, 902, { text: '/anothercmd' }), 9702), env, telegram);
    expect(telegram.calls.some(c => c.method === 'sendMessage' && c.body.chat_id === userId)).toBe(false);

    // 深链 /start payload：未验证用户触发验证而非未知指令提示
    const freshEnv = createMockEnv();
    const newUserId = 780;
    const telegram2 = createTelegramMock();
    vi.stubGlobal('fetch', telegram2.fetchImpl);
    await send(messageUpdate(privateMessage(newUserId, 903, { text: '/start ref123' }), 9703), freshEnv, telegram2);
    const toUser = telegram2.calls.filter(c => c.method === 'sendMessage' && c.body.chat_id === newUserId);
    expect(toUser.some(c => c.body.text.includes('人机验证') || c.body.text.includes('验证'))).toBe(true);
    expect(toUser.some(c => c.body.text.includes('未识别的指令'))).toBe(false);
  });

  it('forwardMessage 返回 chat not found 时按配置错误处理（分类复用），不向用户泄露细节', async () => {
    const telegram = createTelegramMock({
      forwardMessage: async () => ({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }),
    });
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 888;
    await preVerify(env, userId);
    // 使用本文件未用过的 threadId，避免健康缓存跳过探测
    await seedTopic(env, userId, 779);

    await send(messageUpdate(privateMessage(userId, 801, { text: 'hi' }), 9801), env, telegram);
    const busy = telegram.calls.find(c => c.method === 'sendMessage' && c.body.chat_id === userId);
    expect(busy.body.text).toContain('系统繁忙');
    expect(busy.body.text).not.toContain('chat not found');
  });

  it('/start 深链参数不进入待转发队列（验证通过后不转发指令文本）', async () => {
    const telegram = createTelegramMock();
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 781;

    await send(messageUpdate(privateMessage(userId, 901, { text: '/start ref123' }), 9901), env, telegram);

    // 本地题库挑战已下发，且 pending_ids 为空（深链指令不入队）
    const chalKey = [...env.TOPIC_MAP._store.keys()].find(k => k.startsWith('chal:'));
    expect(chalKey).toBeTruthy();
    const state = JSON.parse(env.TOPIC_MAP._getRaw(chalKey));
    expect(state.pending_ids).toEqual([]);
  });

  it('forwardMessage 与 copyMessage 双失败时告警通知管理员（notifyAdmin 必须存在）', async () => {
    const telegram = createTelegramMock({
      forwardMessage: async () => ({ ok: false, error_code: 400, description: 'Bad Request: message to forward not found' }),
      copyMessage: async () => ({ ok: false, error_code: 400, description: 'Bad Request: message to copy not found' }),
    });
    vi.stubGlobal('fetch', telegram.fetchImpl);
    const env = createMockEnv();
    const userId = 889;
    await preVerify(env, userId);
    // 使用本文件未用过的 threadId，避免健康缓存跳过探测
    await seedTopic(env, userId, 781);

    const { response, flush } = await send(messageUpdate(privateMessage(userId, 802, { text: 'hi' }), 9802), env, telegram);
    await flush();
    expect(response.status).toBe(200);
    await expect(createD1Storage(env.TG_BOT_DB).getProcessedUpdate(9802))
      .resolves.toMatchObject({ status: 'failed', error_code: 'message_missing' });
    // 双失败路径必须向超级群发出「转发完全失败」告警（a0822bd 曾误删 notifyAdmin 导致 ReferenceError）
    const alert = telegram.calls.find(c => c.method === 'sendMessage'
      && String(c.body.chat_id) === String(env.SUPERGROUP_ID)
      && String(c.body.text || '').includes('转发完全失败'));
    expect(alert).toBeTruthy();
  });

  it('scheduled 失败被捕获记录而非产生未处理拒绝', async () => {
    const env = createMockEnv({ TG_BOT_DB: 'not-a-binding' });
    const pending = [];
    worker.scheduled({}, env, { waitUntil: (p) => pending.push(p) });
    // waitUntil 中的 promise 被 catch 消化，不应 reject 也不应留下孤儿未处理拒绝
    await expect(Promise.all(pending)).resolves.toBeTruthy();
  });
});
