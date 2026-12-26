import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAdminCommandHandlers } from '../../src/admin-commands.js';
import { createD1Storage } from '../../src/storage/d1-storage.js';
import { ensureMigrations } from '../../src/storage/migrations.js';
import { createMockEnv } from '../helpers/mock-env.js';

describe('admin-commands handlers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createHandlers(env, calls, overrides = {}) {
    return createAdminCommandHandlers({
      tgCall: async (_env, method, body) => {
        calls.push({ method, body });
        return { ok: true, result: { message_id: 1, status: 'administrator' } };
      },
      gatewayVersion: '1.0.0-test',
      recordSystemError: () => {},
      isOwnerUser: () => true,
      isAdminUser: async () => true,
      parseIdAllowlist: () => [],
      safeGetJSON: async () => null,
      resolveThreadIdForUser: async () => 10,
      getRecentSystemErrors: () => [],
      createD1Storage,
      ensureMigrations,
      userActions: {},
      ...overrides,
    });
  }

  it('handleMenuCommand 发送含管理菜单文案与键盘', async () => {
    const env = createMockEnv();
    const calls = [];
    const h = createHandlers(env, calls);
    await h.handleMenuCommand(env, 1, 123456789);
    const send = calls.find(c => c.method === 'sendMessage');
    expect(send?.body?.text).toMatch(/管理菜单/);
    expect(send?.body?.reply_markup?.inline_keyboard?.flat?.()
      .some(b => b.callback_data === 'adm:nav:rank')).toBe(true);
    expect(send.body.reply_markup.inline_keyboard.flat()).toContainEqual({
      text: '🔎 备注列表', callback_data: 'adm:nav:notes',
    });
  });

  const pendingCallback = (env, page, chatId = env.SUPERGROUP_ID) => ({
    id: 'pending', data: `adm:pending:${page}`, from: { id: 123456789 },
    message: { chat: { id: chatId }, message_thread_id: 17, message_id: 41 },
  });

  it('管理员菜单实时显示待回复会话数，帮助和同步菜单包含 /pending', async () => {
    const env = createMockEnv();
    const calls = [];
    const countPendingReplies = vi.fn().mockResolvedValueOnce(3).mockResolvedValueOnce(0);
    const h = createHandlers(env, calls, { createD1Storage: () => ({ countPendingReplies }) });
    for (const count of [3, 0]) {
      await h.handleMenuCommand(env, 17, 123456789);
      expect(calls.at(-1).body.reply_markup.inline_keyboard[0][0]).toMatchObject({
        text: expect.stringContaining(`待回复 · ${count}`),
        callback_data: 'adm:pending:0',
      });
    }
    expect(countPendingReplies).toHaveBeenCalledWith(env.SUPERGROUP_ID);
    await h.handleHelpCommand(env, 17, 123456789);
    expect(calls.at(-1).body.text).toContain('/pending');
    await h.handleSyncCommandsCommand(env, 17, 123456789);
    expect(calls.find(c => c.method === 'setMyCommands').body.commands)
      .toContainEqual(expect.objectContaining({ command: 'pending' }));
  });

  it('待回复列表按存储顺序显示等待时间、消息数和首条未回复消息的群内链接', async () => {
    const env = createMockEnv();
    const calls = [];
    const users = [
      { userId: '7', topicId: '70', firstName: '李明', waitingSince: Date.now() - 180000, pendingCount: 2, firstMessageId: '707' },
      { userId: '8', topicId: '80', username: 'tom', waitingSince: Date.now(), pendingCount: 1, firstMessageId: '808' },
    ];
    const listPendingReplies = vi.fn().mockResolvedValue({ total: 2, users });
    const h = createHandlers(env, calls, { createD1Storage: () => ({ listPendingReplies }) });
    await h.handlePendingCommand(env, 17);
    expect(listPendingReplies).toHaveBeenCalledWith(env.SUPERGROUP_ID, 0, expect.any(Number));
    expect(calls[0].body).toMatchObject({ chat_id: env.SUPERGROUP_ID, message_thread_id: 17, text: expect.stringContaining('待回复') });
    const rows = calls[0].body.reply_markup.inline_keyboard;
    expect(rows[0]).toEqual([{
      text: expect.stringMatching(/李明.*3 分钟.*2 条/),
      url: 'https://t.me/c/1234567890/70/707',
    }]);
    expect(rows[1][0].text).toContain('@tom');
    expect(rows.at(-2)).toContainEqual(expect.objectContaining({ callback_data: 'adm:pending:0' }));
  });

  it('翻页更新原消息，列表缩短时回到有效页，全部回复后保留刷新入口', async () => {
    const env = createMockEnv();
    const calls = [];
    const users = Array.from({ length: 16 }, (_, index) => ({
      userId: String(index + 1), topicId: String(100 + index),
      firstMessageId: String(1000 + index), waitingSince: Date.now(), pendingCount: 1,
    }));
    const listPendingReplies = vi.fn(async (_group, offset, limit) => ({
      total: users.length, users: users.slice(offset, offset + limit),
    }));
    const h = createHandlers(env, calls, { createD1Storage: () => ({ listPendingReplies }) });
    await h.handleAdminUiCallback(pendingCallback(env, 1), env);
    expect(calls.map(call => call.method)).toEqual(['answerCallbackQuery', 'editMessageText']);
    const { body } = calls.at(-1);
    const pageSize = listPendingReplies.mock.calls[0][2];
    expect(listPendingReplies).toHaveBeenCalledWith(env.SUPERGROUP_ID, pageSize, pageSize);
    expect(body).toMatchObject({ chat_id: env.SUPERGROUP_ID, message_id: 41 });
    const buttons = body.reply_markup.inline_keyboard.flat();
    expect(buttons.find(button => button.url).url).toBe(`https://t.me/c/1234567890/${100 + pageSize}/${1000 + pageSize}`);
    expect(buttons.map(b => b.callback_data)).toEqual(expect.arrayContaining(['adm:pending:0', 'adm:pending:1', 'adm:pending:2']));
    users.splice(1);
    await h.handleAdminUiCallback(pendingCallback(env, 1), env);
    expect(calls.at(-1).body.reply_markup.inline_keyboard[0][0].url).toBe('https://t.me/c/1234567890/100/1000');
    users.length = 0;
    await h.handleAdminUiCallback(pendingCallback(env, 0), env);
    expect(calls.at(-1).body.text).toContain('暂无待回复');
    expect(calls.at(-1).body.reply_markup.inline_keyboard.flat().map(b => b.callback_data))
      .toEqual(['adm:pending:0', 'adm:nav:menu']);
  });

  it.each([
    ['非管理员', false, '-1001234567890', '0'],
    ['外部群', true, '-100777888777', '0'],
    ['非法页码', true, '-1001234567890', '-1'],
    ['超长页码', true, '-1001234567890', '99999999999999999999999'],
  ])('待回复拒绝 %s 的回调且不读取会话', async (_case, authorized, chat, page) => {
    const env = createMockEnv();
    const calls = [];
    const storage = vi.fn();
    const h = createHandlers(env, calls, { isAdminUser: async () => authorized, createD1Storage: storage });
    await h.handleAdminUiCallback(pendingCallback(env, page, chat), env);
    expect(calls.map(call => call.method)).toEqual(['answerCallbackQuery']);
    expect(calls[0].body.show_alert).toBe(true);
    expect(storage).not.toHaveBeenCalled();
  });

  it('重复刷新不刷屏，消息被删除时在原话题补发卡片', async () => {
    const env = createMockEnv();
    const calls = [];
    let deleted = false;
    const h = createHandlers(env, calls, {
      createD1Storage: () => ({ listPendingReplies: async () => ({ total: 0, users: [] }) }),
      tgCall: async (_env, method, body) => {
        calls.push({ method, body });
        return method === 'editMessageText'
          ? { ok: false, description: deleted ? 'message to edit not found' : 'Bad Request: message is not modified' }
          : { ok: true };
      },
    });
    await h.handleAdminUiCallback(pendingCallback(env, 0), env);
    expect(calls.map(call => call.method)).toEqual(['answerCallbackQuery', 'editMessageText']);
    deleted = true;
    await h.handleAdminUiCallback(pendingCallback(env, 0), env);
    expect(calls.at(-1)).toMatchObject({
      method: 'sendMessage',
      body: { chat_id: env.SUPERGROUP_ID, message_thread_id: 17, text: expect.stringContaining('暂无待回复') },
    });
  });

  it('列表和计数读取失败时保留重试按钮，不误报为空或泄露底层错误', async () => {
    const env = createMockEnv();
    const calls = [];
    const errors = [];
    const unavailable = async () => { throw new Error('private failure detail'); };
    const h = createHandlers(env, calls, {
      createD1Storage: () => ({ listPendingReplies: unavailable, countPendingReplies: unavailable }),
      recordSystemError: action => errors.push(action),
    });
    await h.handleMenuCommand(env, 1, 123);
    expect(calls.at(-1).body.reply_markup.inline_keyboard[0][0].text).toBe('⏳ 待回复');
    await h.handlePendingCommand(env, 1);
    expect(calls.at(-1).body.text).toContain('暂时无法加载');
    expect(calls.at(-1).body.text).not.toContain('private failure detail');
    expect(calls.at(-1).body.reply_markup.inline_keyboard.flat().map(b => b.callback_data))
      .toContain('adm:pending:0');
    expect(errors).toEqual(['pending_count_failed', 'pending_list_failed']);
  });

  it('按备注正文查找并转义结果，包含后续页的匹配', async () => {
    const env = createMockEnv();
    const calls = [];
    const handlers = createHandlers(env, calls);
    for (let id = 1000; id < 1100; id++) {
      await env.TOPIC_MAP.put(`note:${id}`, '普通备注');
    }
    await env.TOPIC_MAP.put('note:5000', '详情'.repeat(100) + '退款进度 <待核对>');

    await handlers.handleNotesCommand(env, 1, '/notes 退款');

    const result = calls.find(call => call.method === 'sendMessage').body;
    expect(result.text).toContain('退款进度 &lt;待核对&gt;');
    expect(result.text).toContain('<code>5000</code>');
    expect(result.text).not.toContain('普通备注');
  });

  it('按明确 UID 直查备注，纯数字关键词仍可搜正文', async () => {
    const env = createMockEnv();
    const calls = [];
    const handlers = createHandlers(env, calls);
    await env.TOPIC_MAP.put('note:4200', '订单 42');
    await env.TOPIC_MAP.put('note:42', '仅 UID 匹配');
    const list = vi.spyOn(env.TOPIC_MAP, 'list');

    await handlers.handleNotesCommand(env, 1, '/notes uid:42');
    expect(calls.at(-1).body.text).toContain('仅 UID 匹配');
    expect(calls.at(-1).body.text).not.toContain('订单 42');
    expect(list).not.toHaveBeenCalled();

    await handlers.handleNotesCommand(env, 1, '/notes 42');
    expect(calls.at(-1).body.text).toContain('订单 42');
    expect(calls.at(-1).body.text).not.toContain('仅 UID 匹配');
  });

  it('旧备注按钮继续显示列表并提示搜索方式', async () => {
    const env = createMockEnv();
    const calls = [];
    const handlers = createHandlers(env, calls);
    await env.TOPIC_MAP.put('note:42', '旧备注');

    await handlers.handleAdminUiCallback({
      id: 'notes',
      data: 'adm:nav:notes',
      from: { id: 123456789 },
      message: { message_id: 20, chat: { id: env.SUPERGROUP_ID }, message_thread_id: 1 },
    }, env);

    const text = calls.find(call => call.method === 'sendMessage').body.text;
    expect(text).toContain('备注列表');
    expect(text).toContain('旧备注');
    expect(text).toContain('/notes 关键词');
    expect(text).toContain('/notes uid:123456');
  });

  it('正文查询到达分页上限时说明仅扫描了部分备注', async () => {
    const env = createMockEnv();
    const calls = [];
    const handlers = createHandlers(env, calls);
    const list = vi.spyOn(env.TOPIC_MAP, 'list').mockImplementation(async ({ cursor }) => ({
      keys: [],
      list_complete: false,
      cursor: String(Number(cursor || 0) + 1),
    }));

    await handlers.handleNotesCommand(env, 1, '/notes 退款');

    expect(list).toHaveBeenCalledTimes(12);
    expect(calls.at(-1).body.text).toContain('已扫描范围内未找到');
  });

  it('handleSysinfoCommand stats 页包含 CST', async () => {
    const env = createMockEnv();
    const calls = [];
    const h = createHandlers(env, calls);
    await h.handleSysinfoCommand(env, 1, { page: 'stats' });
    const send = calls.find(c => c.method === 'sendMessage');
    expect(send?.body?.text).toMatch(/CST/);
    expect(send?.body?.text).toMatch(/今日/);
  });

  it('sysinfo 页脚突出来源：项目地址可点击链接', async () => {
    const env = createMockEnv();
    const calls = [];
    const h = createHandlers(env, calls);
    await h.handleSysinfoCommand(env, 1, { page: 'overview' });
    const body = calls.find(c => c.method === 'sendMessage').body.text;
    expect(body).toContain('项目地址');
    expect(body).toContain('<a href="https://github.com/Silentely/telegram-private-chat-gateway">');
    // 未注入 gatewayRepo 时使用默认源码地址，不出现 undefined
    const fallbackCalls = [];
    const h2 = createAdminCommandHandlers({
      tgCall: async (_env, method, body) => {
        fallbackCalls.push({ method, body });
        return { ok: true, result: { message_id: 1 } };
      },
      gatewayVersion: '1.0.0-test',
      recordSystemError: () => {},
      isOwnerUser: () => true,
      isAdminUser: async () => true,
      parseIdAllowlist: () => [],
      safeGetJSON: async () => null,
      resolveThreadIdForUser: async () => 10,
      getRecentSystemErrors: () => [],
      createD1Storage,
      ensureMigrations,
      userActions: {},
    });
    await h2.handleSysinfoCommand(env, 1, { page: 'overview' });
    const fallbackBody = fallbackCalls.find(c => c.method === 'sendMessage').body.text;
    expect(fallbackBody).toContain('github.com/Silentely/telegram-private-chat-gateway');
    expect(fallbackBody).not.toContain('undefined');
  });

  it('管理帮助末尾包含可点击项目地址（来源突出与看板一致）', async () => {
    const env = createMockEnv();
    const calls = [];
    const h = createHandlers(env, calls);
    await h.handleHelpCommand(env, 1, 1);
    const body = calls.find(c => c.method === 'sendMessage').body.text;
    expect(body).toContain('管理帮助');
    expect(body).toContain('项目地址 GitHub');
    expect(body).toContain('https://github.com/Silentely/telegram-private-chat-gateway');
  });

  it('错误页只展示转义后的摘要与关联 ID，隐藏 stack 和正文', async () => {
    const env = createMockEnv();
    await env.TOPIC_MAP.put('sys:recent_errors', JSON.stringify([{
      ts: Date.now(),
      action: '<telegram_failed>',
      error: '连接失败 <tag>',
      stack: 'secret stack path',
      text: 'private message',
      caption: 'secret caption',
      extra: { secret: 'large unknown object' },
      userId: '<42>',
      updateId: '<update>',
      correlationId: '<correlation>',
    }]));

    const calls = [];
    const h = createHandlers(env, calls);
    await h.handleSysinfoCommand(env, 1, { page: 'errors' });

    const body = calls.find(call => call.method === 'sendMessage').body.text;
    expect(body).toContain('连接失败 &lt;tag&gt;');
    expect(body).toContain('uid &lt;42&gt;');
    expect(body).toContain('update &lt;update&gt;');
    expect(body).toContain('corr &lt;correlation&gt;');
    expect(body).not.toContain('secret stack path');
    expect(body).not.toContain('private message');
    expect(body).not.toContain('secret caption');
    expect(body).not.toContain('large unknown object');
  });

  it('错误页合并内存与 KV 后去重，最多展示 8 条', async () => {
    const env = createMockEnv();
    const now = Date.now();
    const memoryErrors = Array.from({ length: 8 }, (_, index) => ({
      ts: now - index,
      action: `memory_${index}`,
      error: `error_${index}`,
    }));
    await env.TOPIC_MAP.put('sys:recent_errors', JSON.stringify([
      memoryErrors[0],
      { ts: now - 100, action: 'kv_1', error: 'kv error 1' },
      { ts: now - 101, action: 'kv_2', error: 'kv error 2' },
    ]));

    const calls = [];
    const h = createHandlers(env, calls, {
      getRecentSystemErrors: () => memoryErrors,
    });
    await h.handleSysinfoCommand(env, 1, { page: 'errors' });

    const body = calls.find(call => call.method === 'sendMessage').body.text;
    const errorLines = body.split('\n').filter(line => line.startsWith('🔴 <b>'));
    expect(errorLines).toHaveLength(8);
    expect(errorLines.filter(line => line.includes('memory_0'))).toHaveLength(1);
    expect(body).not.toContain('kv_1');
    expect(body).not.toContain('kv_2');
  });

  it('bumpDailyStat 写入 CST 日键', async () => {
    const env = createMockEnv();
    const h = createHandlers(env, []);
    await h.bumpDailyStat(env, 'messages_in', 2);
    const keys = [];
    let cursor;
    do {
      const page = await env.TOPIC_MAP.list({ prefix: 'stats:', cursor, limit: 100 });
      keys.push(...(page.keys || []).map(k => k.name));
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    expect(keys.some(k => k.startsWith('stats:'))).toBe(true);
    const raw = await env.TOPIC_MAP.get(keys.find(k => k.startsWith('stats:')));
    const obj = JSON.parse(raw);
    expect(obj.messages_in).toBe(2);
    expect(obj.tz).toMatch(/UTC\+8/);
  });

  it('主动作成功但面板刷新失败时记录专用错误，不误报操作失败', async () => {
    const env = createMockEnv();
    const calls = [];
    const errors = [];
    const panelError = new Error('panel unavailable');
    const h = createHandlers(env, calls, {
      recordSystemError: (...args) => errors.push(args),
      userActions: {
        mute: vi.fn(async () => {}),
        panel: vi.fn(async () => { throw panelError; }),
      },
    });

    await h.handleAdminUiCallback({
      id: 'cb-1',
      data: 'adm:u:mute:42',
      from: { id: 123456789 },
      message: {
        message_thread_id: 10,
        chat: { id: '-1001234567890' },
        message_id: 1,
      },
    }, env);

    expect(errors).toContainEqual([
      'admin_panel_refresh_failed',
      panelError,
      { userId: '42' },
      env,
    ]);
    const answers = calls.filter(call => call.method === 'answerCallbackQuery');
    expect(answers).toHaveLength(1);
    expect(answers[0].body.text).not.toBe('操作失败，请重试');
  });
});
