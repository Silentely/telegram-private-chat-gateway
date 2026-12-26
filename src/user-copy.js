/**
 * 用户侧与管理侧常用文案（非验证类；验证见 verify-copy.js）
 */
import { escapeHtml, truncateText } from './utils.js';

/** 编辑通知正文单侧截断上限：两侧合计须低于 Telegram 4096 字符消息上限 */
export const EDIT_SNIPPET_LIMIT = 1500;

// truncateText 定义在纯函数基座 utils.js（按钮标签复用同一截断规则），此处保持导出以兼容历史引用
export { truncateText };

/** 策略原因码 → 管理员可读中文（未知码保留原值便于排障） */
export const POLICY_REASON_LABELS = {
  blocked_keyword: '命中屏蔽词或规则',
  blocked_keyword_notify_only: '命中规则（仅通知）',
  auto_reply: '规则自动回复',
  banned: '用户已封禁',
  closed: '会话已关闭',
  verification_required: '需要重新验证',
};

export function policyReasonLabel(reason) {
  return POLICY_REASON_LABELS[reason] || String(reason || 'unknown');
}

const CALLBACK_BUSY_COPY = {
  ban: '正在封禁…',
  banok: '正在封禁…',
  close: '正在关闭…',
  closeok: '正在关闭…',
  reset: '正在重置…',
  resetok: '正在重置…',
};

/** /find 无参用法提示（handleFindCommand 空查询与 findNavHelp 卡片共用，防文案漂移） */
const FIND_USAGE_TEXT = '用法: <code>/find UID或用户名或姓名</code>';

export const USER_COPY = {
  /** 消息发送限流（minutes 由调用方按 RATE_LIMIT_WINDOW 换算，与验证限流口径一致，防文案漂移） */
  rateLimited(minutes) {
    return `⚠️ 发送过于频繁，本次消息未送达，请约 ${minutes} 分钟后再试。`;
  },
  /** 通用系统繁忙提示（与验证侧 VERIFY_COPY.systemError 口径一致，防两处措辞漂移） */
  systemBusy: '⚠️ 系统繁忙，请稍后重试。',
  /** 话题健康连续失败达到上限：暂停转发并给出可行动提示（区别于一次性 systemBusy） */
  retryExceeded:
    '⚠️ 系统暂时无法接收您的消息，请稍后再试。若持续如此请联系管理员。',
  bannedHourly:
    '🚫 您已被管理员封禁，暂时无法继续发送消息。如有疑问请等待管理员处理。',
  mutedHourly:
    '🔇 您当前处于静音状态，消息不会送达管理员。请等待管理员取消静音。',
  blockedWord:
    '🚫 您的消息包含违规内容，已被拦截。请修改后重新发送。',
  conversationClosed:
    '🚫 当前对话已被管理员关闭。如需继续，请等待管理员重新打开。',
  /** 普通用户私聊发送管理指令时的一次性提示（每小时节流，避免反复打扰） */
  adminCommandHint:
    'ℹ️ 该指令仅供管理员在超级群话题内使用。如需联系管理员，直接发送消息即可。',
  /** 普通用户私聊发送未知指令时的一次性提示（每小时节流） */
  unknownCommandHint: 'ℹ️ 未识别的指令。发送 /help 查看可用功能。',
  deliveryAccepted: '📩 消息已转交客服，请等待回复。',
  deliveryRecovered: '✅ 排队的消息已转交客服，请等待回复。',
  deliveryQueued: '⏳ 消息已排队，系统会自动重试，请勿重复发送。',
  deliveryFailed: '⚠️ 此消息未送达，请稍后重新发送。',
  deliveryUnknown: '⚠️ 暂无法确认这条消息是否送达，请等待回复，避免重复发送。',
  pendingDelivered(count) {
    return `📩 刚才的 <b>${count}</b> 条消息已转交客服。`;
  },
  muteUserNotify: '🔇 您已被管理员静音，消息暂时不会送达管理员。',
  unmuteUserNotify: '🔊 您的静音已取消，可以继续联系管理员。',
  banUserNotify:
    '🚫 您已被管理员封禁，暂时无法继续发送消息。如有疑问请等待管理员处理。',
  unbanUserNotify: '✅ 您已被管理员解封，可以继续发送消息了。',
  /** 管理员修改回复后发给用户的编辑通知（纯文本，内容来自消息快照，单侧截断防超长） */
  adminEditedReply(original, updated) {
    return `✏️ 管理员修改了回复\n原内容：${truncateText(original)}\n新内容：${truncateText(updated)}`;
  },
  /** 私聊 /help 帮助正文（rateLimitMinutes 由调用方按 RATE_LIMIT_WINDOW 注入，防文案与配置漂移） */
  helpText(rateLimitMinutes) {
    return [
      '👋 <b>私聊网关</b>',
      '',
      '直接发送文字 / 图片 / 文件即可联系管理员；一次发送多张图片会按相册合并送达。',
      '',
      '<b>常见问题</b>',
      '• 提示「人机验证」— 点按钮答题或打开网页完成，验证通过后，机器人会继续投递待发消息',
      '• 验证链接过期 — 重新发一条消息即可获取新链接',
      '• 提示「包含违规内容」— 修改措辞后重新发送',
      `• 提示「发送过于频繁」— 本次消息未送达，请稍等约 ${rateLimitMinutes} 分钟再发`,
      '• 被静音或封禁 — 会收到单独通知，请等待管理员处理',
      '',
      '<b>命令</b>',
      '• /start — 查看当前验证状态或开始验证',
      '• /help — 本说明',
      '• /cancel — 仅供管理员取消输入，不会撤回已排队的消息',
      '',
      '<i>请勿在此使用管理指令；管理操作仅在超级群话题内有效。</i>',
    ].join('\n');
  },
};

export const ADMIN_COPY = {
  replyDelivered: '✅ 回复已送达用户。',
  replyQueued: '⏳ Telegram 限流，回复已排队等待重试，请勿重复发送。',
  replyFailed: '⚠️ 回复未送达。',
  replyUnconfirmed: '⚠️ 无法确认回复是否送达。',
  replyUserUnreachable: '⚠️ 用户已屏蔽机器人，回复未送达。',
  replyRateLimitExhausted: '⚠️ 已达到重试上限，回复未送达。请稍后再试。',
  spamIntercepted(userId, reasonText, { threadId, snippet } = {}) {
    const locateHint = threadId
      ? '已发送到该用户话题，可在本话题内使用 <b>/panel</b> 操作。'
      : '该用户尚无话题，可用 <code>/find UID</code> 定位。';
    return [
      '⚠️ <b>检测到疑似骚扰消息</b>',
      '',
      `👤 用户: <code>${userId}</code>`,
      reasonText,
      ...(snippet ? ['', `📄 内容: <code>${snippet}</code>`] : []),
      '',
      `📝 消息已拦截。${locateHint}`,
    ].join('\n');
  },
  /** 转发完全失败报告（HTML；四段值均为原始文本，内部统一转义） */
  forwardTotalFail(userId, threadId, fwdDesc, copyDesc) {
    return [
      '⚠️ <b>消息转发完全失败</b>',
      '',
      `👤 用户: <code>${escapeHtml(String(userId))}</code>`,
      `📝 话题: <code>${escapeHtml(String(threadId))}</code>`,
      `❌ forwardMessage: <code>${escapeHtml(String(fwdDesc || 'unknown'))}</code>`,
      `❌ copyMessage: <code>${escapeHtml(String(copyDesc || 'unknown'))}</code>`,
    ].join('\n');
  },
  wordUsageAdd: '⚠️ 用法: <code>/addword 屏蔽词</code>',
  wordUsageDel: '⚠️ 用法: <code>/delword 屏蔽词</code>',
  /** 词库回执（HTML；word 为管理员输入的原始文本，内部统一转义） */
  wordExists(word) {
    return `⚠️ 屏蔽词「${escapeHtml(word)}」已存在。`;
  },
  wordAdded(word, count) {
    return `✅ 已添加屏蔽词「${escapeHtml(word)}」\n当前动态词库共 <b>${count}</b> 个词`;
  },
  wordHardcoded(word) {
    return `⚠️「${escapeHtml(word)}」是硬编码屏蔽词，无法通过命令删除，请直接修改代码中的 BLOCKED_WORDS。`;
  },
  wordMissing(word) {
    return `⚠️ 屏蔽词「${escapeHtml(word)}」不存在于动态词库中。`;
  },
  wordDeleted(word, count) {
    return `✅ 已删除屏蔽词「${escapeHtml(word)}」\n当前动态词库共 <b>${count}</b> 个词`;
  },
  /** 用户编辑消息被策略拦截后发给管理员的提示（纯文本，reason 为策略原因标识） */
  userEditBlocked(reason) {
    return `🚫 用户编辑已拦截：${policyReasonLabel(reason)}`;
  },
  /** 用户编辑消息后发给管理员的变更通知（纯文本，内容来自消息快照，单侧截断防超长） */
  userEditedMessage(original, updated) {
    return `✏️ 用户修改了消息\n原内容：${truncateText(original)}\n新内容：${truncateText(updated)}`;
  },
  /** 群内状态操作反馈（HTML） */
  mutedInGroup: '🔇 <b>已静音</b>：用户消息不再转发到本群',
  unmutedInGroup: '🔊 <b>已取消静音</b>',
  noteEmpty: '📝 暂无备注。用法: <code>/note 内容</code>',
  noteCleared: '✅ 备注已清除',
  /** 备注回执（HTML；备注内容为管理员输入的原始文本，内部统一转义） */
  noteSaved(content) {
    return `✅ 备注已保存：\n${escapeHtml(content)}`;
  },
  noteView(existing) {
    return `📝 <b>当前备注</b>\n${escapeHtml(existing)}\n\n用法: <code>/note 新备注</code>（发 <code>/note clear</code> 清空）`;
  },
  conversationClosedInGroup: '🚫 <b>对话已强制关闭</b>',
  conversationOpenedInGroup: '✅ <b>对话已恢复</b>',
  verificationReset: '🔄 <b>验证重置</b>（已取消永久信任，下次需重新验证）',
  trusted: '🌟 <b>已设置永久信任</b>',
  bannedInGroup: '🚫 <b>用户已封禁</b>（已尝试通知对方）',
  unbannedInGroup: '✅ <b>用户已解封</b>（已尝试通知对方）',
  /** 封禁通知失败提示（HTML；desc 为 Telegram 错误描述的原始文本，内部统一转义） */
  banNotifyFailed(desc) {
    return `⚠️ 已封禁，但通知用户失败（可能对方未私聊过机器人或已拉黑）：${escapeHtml(desc)}`;
  },
  /** 批量清理流程提示（HTML） */
  cleanupBusy: '⏳ <b>已有清理任务正在运行，请稍后再试。</b>',
  cleanupScanning: '🔄 <b>正在扫描需要清理的用户...</b>',
  /** 清理失败提示（HTML；msg 为错误描述的原始文本，内部统一转义） */
  cleanupFailed(msg) {
    return `❌ <b>清理过程出错</b>\n\n错误信息: <code>${escapeHtml(msg)}</code>`;
  },
  /** 批量清理完成报告（HTML；cleanedUsers 为 {userId, title} 原始记录，内部统一转义） */
  cleanupReport({ scannedCount = 0, cleanedCount = 0, errorCount = 0, cleanedUsers = [], maxDisplay = 20 } = {}) {
    const limit = Math.max(1, Number(maxDisplay) || 20);
    const lines = [
      '✅ <b>清理完成</b>',
      '',
      '📊 <b>统计</b>',
      `• 扫描用户: <b>${scannedCount}</b>`,
      `• 已清理: <b>${cleanedCount}</b>`,
      `• 错误: ${errorCount}`,
      '',
    ];
    if (cleanedCount > 0) {
      lines.push('🗑 <b>已清理用户</b>（话题已删除）:');
      for (const user of cleanedUsers.slice(0, limit)) {
        lines.push(`• UID <code>${escapeHtml(String(user.userId ?? ''))}</code> · ${escapeHtml(user.title || '')}`);
      }
      if (cleanedUsers.length > limit) {
        lines.push('', `…还有 ${cleanedUsers.length - limit} 个`);
      }
      lines.push('', '💡 这些用户下次发消息将重新验证并创建新话题。');
    } else {
      lines.push('✨ 没有发现需要清理的用户记录。');
    }
    return lines.join('\n');
  },
  /** 管理 UI 回调 toast 与通用错误提示 */
  cbNoPermission: '无权限',
  cbUpdated: '已更新',
  cbCleanupStarted: '开始清理',
  cbCancelled: '已取消',
  cleanupCancelled: '已取消清理。',
  cbUnknownNav: '未知导航',
  cbInvalidUserId: '无效用户 ID',
  cbNoUserTopic: '找不到用户话题',
  cbUnknownAction: '未知操作',
  cbUnknownCallback: '未知回调',
  callbackBusy(action) {
    return CALLBACK_BUSY_COPY[action] || '处理中…';
  },
  cbOperationFailed: '操作失败，请重试',
  kvNotBoundNotes: '❌ KV 未绑定，无法搜索备注',
  d1NotBoundFind: '❌ D1 未绑定，无法搜索',
  /** 搜索失败提示（HTML；msg 为错误描述的原始文本，内部统一转义） */
  notesSearchFailed(msg) {
    return `❌ 备注搜索失败: ${escapeHtml(msg)}`;
  },
  searchFailed(msg) {
    return `❌ 搜索失败: ${escapeHtml(msg)}`;
  },
  /** v1:* 资料卡回调与后台菜单文案 */
  adminMenuTitle: '管理后台',
  cbInvalidOperation: '无效操作',
  commandUsage: 'ℹ️ 命令格式有误。发送 /help 查看用法。',
  actionFailed: '⚠️ 无法确认操作完成，请检查用户状态。',
  userNotFound: '用户不存在',
  processed: '已处理',
  backendConnected: '后台连接正常',
  permissionExpired: '权限已失效',
  /** v1 资料卡回调回执：按动作与操作前状态显示新状态（取代笼统「已处理」） */
  v1ActionResult(action, before) {
    switch (action) {
      case 'trust': return before?.trustLevel === 'trusted' ? '已取消信任' : '已信任';
      case 'ban': return before?.status === 'banned' ? '已解封' : '已封禁';
      case 'close': return (before?.topicState ?? before?.status) === 'closed' ? '已打开对话' : '已关闭对话';
      case 'mute': return before?.isMuted ? '已取消静音' : '已静音';
      default: return '已处理';
    }
  },
  /** 群内非管理员执行管理命令时的提示 */
  noPermissionHint: '⛔ 无管理权限：仅群主/管理员或 ADMIN_IDS 可使用该指令。',
  /** 话题内未反查到用户（可定位） */
  threadNotLinked: '⚠️ 当前话题未关联用户（请在对应用户 Forum Topic 内执行，或使用 /find）。',
  /** 话题内未反查到用户（不可定位时的全局命令提示） */
  threadNotLinkedGlobal: '⚠️ 当前话题未关联用户。全局命令：/pending /sysinfo /stats /rank /find /notes /help',
  /** /find 无参用法提示 */
  findUsage: FIND_USAGE_TEXT,
  /** /find 导航说明卡片（adm:nav:find 与文本命令共用） */
  findNavHelp: [
    '🔍 <b>查找用户</b>',
    FIND_USAGE_TEXT,
    '备注: <code>/notes 关键词</code> · <code>/notes uid:123456</code>',
    '活跃: <code>/rank</code>',
  ].join('\n'),
  /** listwords 回调不可用时的兜底提示 */
  listWordsUnavailable: '请使用命令 <code>/listwords</code>',
  /** 非 Owner 尝试同步 Bot 命令菜单 */
  syncCommandsDenied: '❌ 仅 <code>OWNER_IDS</code> 可同步 Bot 命令菜单',
  /** 命令菜单同步成功回执（count 为同步条数） */
  commandsSynced(count) {
    return `✅ 已同步 <b>${count}</b> 条命令到 Bot 菜单\n\n<i>客户端可能需重启或等几分钟后刷新菜单</i>`;
  },
};
