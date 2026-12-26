import { describe, expect, it, vi } from 'vitest';
import { createAdminService } from '../../src/admin-service.js';

const cases = [
  ['owner', 'admin.grant', true],
  ['operator', 'user.ban', true],
  ['operator', 'rule.create', false],
  ['rules_manager', 'rule.create', true],
  ['rules_manager', 'user.ban', false],
];

describe('管理员服务', () => {
  it.each(cases)('%s 对 %s 的权限为 %s', async (role, action, expected) => {
    const service = createAdminService({
      storage: { getAdminUser: vi.fn().mockResolvedValue({ role, enabled: true }) },
      ownerIds: [],
    });
    await expect(service.authorize('1', action)).resolves.toBe(expected);
  });

  it('恢复 Owner 始终拥有全部权限', async () => {
    const service = createAdminService({ storage: {}, ownerIds: ['1'] });
    await expect(service.authorize('1', 'admin.grant')).resolves.toBe(true);
  });

  it('私聊 /start 为授权管理员发送内联菜单', async () => {
    const telegram = { call: vi.fn().mockResolvedValue({ ok: true }) };
    const service = createAdminService({
      storage: { getAdminUser: vi.fn().mockResolvedValue({ role: 'operator', enabled: true }) },
      telegram,
      ownerIds: [],
    });

    await service.handlePrivateAdminMessage({
      text: '/start',
      chat: { id: 1, type: 'private' },
      from: { id: 1 },
    });

    expect(telegram.call).toHaveBeenCalledWith('sendMessage', expect.objectContaining({
      chat_id: 1,
      reply_markup: {
        inline_keyboard: [[{ text: '检查后台连接', callback_data: 'v1:admin:status' }]],
      },
    }));
  });

  it('后台状态按钮只报告真实可用的连接状态', async () => {
    const telegram = { call: vi.fn().mockResolvedValue({ ok: true }) };
    const service = createAdminService({ storage: {}, telegram, ownerIds: ['1'] });

    await expect(service.handleCallbackQuery({
      id: 'cb', data: 'v1:admin:status', from: { id: 1 },
    })).resolves.toMatchObject({ status: 'handled' });
    expect(telegram.call).toHaveBeenCalledWith('answerCallbackQuery', {
      callback_query_id: 'cb',
      text: '后台连接正常',
      show_alert: false,
    });
  });

  it('完全未授权用户私聊 /start 返回 unauthorized 且不发送任何菜单', async () => {
    const storage = {
      getAdminUser: vi.fn().mockResolvedValue(null), // 不在管理员表，也非 Owner
    };
    const telegram = { call: vi.fn().mockResolvedValue({ ok: true }) };
    const service = createAdminService({ storage, telegram });

    await expect(service.handlePrivateAdminMessage({
      text: '/start', chat: { id: 999 }, from: { id: 999 },
    })).resolves.toMatchObject({ status: 'unauthorized' });
    // 关键：不向未授权用户发送后台菜单（不泄露管理入口）
    expect(telegram.call).not.toHaveBeenCalled();
  });

  it('规则管理员可以进入后台，但不能执行用户封禁操作', async () => {
    const storage = {
      getAdminUser: vi.fn().mockResolvedValue({ role: 'rules_manager', enabled: true }),
      getUser: vi.fn().mockResolvedValue({ userId: '42', status: 'active' }),
    };
    const telegram = { call: vi.fn().mockResolvedValue({ ok: true }) };
    const service = createAdminService({ storage, telegram });

    await expect(service.handlePrivateAdminMessage({
      text: '/start', chat: { id: 1 }, from: { id: 1 },
    })).resolves.toMatchObject({ status: 'menu' });
    await expect(service.handleCallbackQuery({
      id: 'cb', data: 'v1:user:ban:42', from: { id: 1 },
    })).resolves.toMatchObject({ status: 'unauthorized' });
    expect(storage.getUser).not.toHaveBeenCalled();
  });

  it('Operator 用户按钮更新 D1 状态并写入审计', async () => {
    const storage = {
      getAdminUser: vi.fn().mockResolvedValue({ role: 'operator', enabled: true }),
      getUser: vi.fn().mockResolvedValue({ userId: '42', status: 'active', trustLevel: 'normal' }),
      updateUserState: vi.fn().mockResolvedValue({ userId: '42', status: 'banned' }),
      appendAudit: vi.fn().mockResolvedValue(undefined),
    };
    const telegram = { call: vi.fn().mockResolvedValue({ ok: true }) };
    const service = createAdminService({
      storage, telegram, randomId: () => 'audit-1', now: () => 2000,
    });

    await expect(service.handleCallbackQuery({
      id: 'cb', data: 'v1:user:ban:42', from: { id: 1 },
    })).resolves.toMatchObject({ status: 'handled' });
    expect(storage.updateUserState).toHaveBeenCalledWith('42', { status: 'banned' });
    expect(storage.appendAudit).toHaveBeenCalledWith(expect.objectContaining({
      id: 'audit-1', action: 'user.ban', resourceId: '42',
    }));
    expect(telegram.call).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['trust', { trustLevel: 'normal' }, { trustLevel: 'trusted' }],
    ['ban', { status: 'banned' }, { status: 'active' }],
    ['close', { status: 'closed' }, { status: 'active' }],
    ['mute', { isMuted: false }, { isMuted: true }],
  ])('资料卡 %s 操作按当前状态切换', async (action, beforeState, changes) => {
    const storage = {
      getAdminUser: vi.fn().mockResolvedValue({ role: 'operator', enabled: true }),
      getUser: vi.fn().mockResolvedValue({ userId: '42', ...beforeState }),
      updateUserState: vi.fn().mockResolvedValue({ userId: '42', ...changes }),
      appendAudit: vi.fn(),
    };
    const telegram = { call: vi.fn().mockResolvedValue({ ok: true }) };
    const service = createAdminService({
      storage,
      telegram,
    });

    await service.handleCallbackQuery({
      id: 'cb', data: `v1:user:${action}:42`, from: { id: 1 },
    });

    expect(storage.updateUserState).toHaveBeenCalledWith('42', changes);
    // 回执按动作与操作前状态显示新状态，而非笼统「已处理」
    const toast = telegram.call.mock.calls[0][1].text;
    expect(['已封禁', '已解封', '已信任', '已取消信任', '已关闭对话', '已打开对话', '已静音', '已取消静音'])
      .toContain(toast);
    expect(toast).not.toBe('已处理');
  });

  it('拒绝格式非法或未知的 Callback', async () => {
    const telegram = { call: vi.fn().mockResolvedValue({ ok: true }) };
    const service = createAdminService({ storage: {}, telegram, ownerIds: ['1'] });
    await expect(service.handleCallbackQuery({
      id: 'cb', data: 'v1:user:drop-table:not-a-user', from: { id: 1 },
    })).resolves.toMatchObject({ status: 'invalid' });
    expect(telegram.call).toHaveBeenCalledWith('answerCallbackQuery', expect.objectContaining({
      show_alert: true,
    }));
  });

  it('资料卡关闭 D1 绑定话题时同步 topic_state，解除旧 KV 静音', async () => {
    const storage = {
      getAdminUser: vi.fn().mockResolvedValue({ role: 'operator', enabled: true }),
      getUser: vi.fn().mockResolvedValue({
        userId: '42', status: 'active', topicId: '88', topicState: 'open', isMuted: true,
      }),
      updateUserState: vi.fn().mockResolvedValue({ userId: '42' }),
      appendAudit: vi.fn(),
    };
    const ephemeralStore = {
      getUserRestriction: vi.fn().mockResolvedValue(true),
      clearUserRestriction: vi.fn().mockResolvedValue(undefined),
    };
    const telegram = { call: vi.fn().mockResolvedValue({ ok: true }) };
    const service = createAdminService({ storage, ephemeralStore, telegram });

    await service.handleCallbackQuery({ id: 'cb-close', data: 'v1:user:close:42', from: { id: 1 } });
    expect(storage.updateUserState).toHaveBeenCalledWith('42', { status: 'closed', topicState: 'closed' });

    await service.handleCallbackQuery({ id: 'cb-mute', data: 'v1:user:mute:42', from: { id: 1 } });
    expect(storage.updateUserState).toHaveBeenLastCalledWith('42', { isMuted: false });
    expect(ephemeralStore.clearUserRestriction).toHaveBeenCalledWith('42', 'muted');
  });

  it('资料卡写入失败时返回失败并只提示一次', async () => {
    const storage = {
      getAdminUser: vi.fn().mockResolvedValue({ role: 'operator', enabled: true }),
      getUser: vi.fn().mockResolvedValue({ userId: '42', status: 'active' }),
      updateUserState: vi.fn().mockRejectedValue(new Error('D1 unavailable')),
      appendAudit: vi.fn(),
    };
    const telegram = { call: vi.fn().mockResolvedValue({ ok: true }) };
    const logger = { error: vi.fn() };
    const service = createAdminService({ storage, telegram, logger });

    await expect(service.handleCallbackQuery({
      id: 'cb-fail', data: 'v1:user:ban:42', from: { id: 1 },
    })).resolves.toMatchObject({ status: 'failed' });
    expect(storage.appendAudit).not.toHaveBeenCalled();
    expect(telegram.call).toHaveBeenCalledTimes(1);
    expect(telegram.call).toHaveBeenCalledWith('answerCallbackQuery', expect.objectContaining({
      callback_query_id: 'cb-fail', text: '⚠️ 无法确认操作完成，请检查用户状态。', show_alert: true,
    }));
    expect(logger.error).toHaveBeenCalledWith('admin_user_action_failed', expect.any(Error), {
      userId: '42', action: 'user.ban',
    });
  });

  it('规则写操作后主动失效策略缓存', async () => {
    const onRulesChanged = vi.fn();
    const storage = {
      upsertRule: vi.fn(),
      deleteRule: vi.fn().mockResolvedValue(true),
      setRuleEnabled: vi.fn().mockResolvedValue(true),
    };
    const service = createAdminService({
      storage,
      ownerIds: ['1'],
      onRulesChanged,
      randomId: () => 'r1',
      now: () => 2000,
    });

    await service.createRule('1', {
      ruleType: 'blocked_keyword', matchType: 'contains', pattern: 'x', action: 'reject',
    });
    await service.setRuleEnabled('1', 'r1', false);
    await service.deleteRule('1', 'r1');

    expect(onRulesChanged).toHaveBeenCalledTimes(3);
  });

  it('/cancel 清除管理员输入状态', async () => {
    const ephemeralStore = { clearAdminState: vi.fn() };
    const service = createAdminService({
      storage: { getAdminUser: vi.fn().mockResolvedValue({ role: 'operator', enabled: true }) },
      ephemeralStore,
      telegram: { call: vi.fn() },
    });
    await service.handlePrivateAdminMessage({
      text: '/cancel',
      chat: { id: 1, type: 'private' },
      from: { id: 1 },
    });
    expect(ephemeralStore.clearAdminState).toHaveBeenCalledWith(1);
  });

  it('Callback 执行时重新检查权限并只回答一次', async () => {
    const telegram = { call: vi.fn().mockResolvedValue({ ok: true }) };
    const service = createAdminService({
      storage: { getAdminUser: vi.fn().mockResolvedValue({ role: 'operator', enabled: false }) },
      telegram,
    });
    await service.handleCallbackQuery({ id: 'cb1', data: 'v1:admin:rules', from: { id: 1 } });
    expect(telegram.call).toHaveBeenCalledTimes(1);
    expect(telegram.call).toHaveBeenCalledWith('answerCallbackQuery', expect.objectContaining({
      callback_query_id: 'cb1',
      show_alert: true,
    }));
  });
});
