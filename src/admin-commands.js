/**
 * 管理命令编排：日统计、看板、查找/备注、adm 回调
 * 通过 createAdminCommandHandlers(deps) 注入副作用依赖
 */

import {
  OPS_TZ_OFFSET_HOURS,
  opsDayKey,
  opsYesterdayKey,
  opsDayStartMs,
  summarizeInboundActivity,
  formatSparkline,
  pickPeakDays,
  formatPeakDays,
  activitySourceLabel,
  displayUserLabel,
} from './activity-summary.js';
import {
  escapeHtml,
  formatRelativeTime,
  formatTimeBoth,
  statusChip,
  SEP_LINE,
  buildSysinfoKeyboard,
  buildUserJumpKeyboard,
  formatRankingBlock,
  formatHeatBlock,
  formatCompareLine,
  buildAdminHomeKeyboard,
  buildPendingPage,
  PENDING_PAGE_SIZE,
  buildBanConfirmKeyboard,
  buildCloseConfirmKeyboard,
  buildResetConfirmKeyboard,
  buildCleanupConfirmKeyboard,
  confirmBanText,
  confirmCloseText,
  confirmResetText,
  dangerCancelText,
  CLEANUP_CONFIRM_TEXT,
  formatEmptyActivityHints,
} from './admin-ui-format.js';
import { bumpDailyStat, getDailyStats, getRecentDailySeries } from './daily-stats.js';
import { ADMIN_COPY } from './user-copy.js';
import { normalizeRecentErrorItem, formatUserName, GATEWAY_REPO, commandArgument } from './utils.js';

/**
 * @param {object} deps
 */
export function createAdminCommandHandlers(deps) {
  const {
    tgCall,
    gatewayVersion: GATEWAY_VERSION,
    gatewayRepo: GATEWAY_REPO_LINK = GATEWAY_REPO,
    recordSystemError,
    isOwnerUser,
    isAdminUser,
    parseIdAllowlist,
    safeGetJSON,
    resolveThreadIdForUser,
    getRecentSystemErrors,
    handleCleanupCommand,
    handleListWordsCommand,
    // 存储依赖注入：由调用方提供，避免本模块直连 D1/migrations
    createD1Storage,
    ensureMigrations,
    userActions = {},
  } = deps;

  // 每个 handler 实例独立缓存，避免模块级共享状态污染测试
  const sysinfoKvCache = { ts: 0, data: null, ttlMs: 45000 };

/**
 * 今日活跃：优先 message_links 入站汇总，不足时用 last_message_at / KV 小时桶兜底
 * 「今日」= 运维时区（CST）日历日
 */
async function loadTodayActivity(env) {
  const dayStart = opsDayStartMs();
  const day = opsDayKey();
  const today = await getDailyStats(env, day);
  let summary = summarizeInboundActivity([], { topN: 10 });
  let source = 'none';
  const storage = env.TG_BOT_DB ? createD1Storage(env.TG_BOT_DB) : null;

  if (storage) {
    try {
      await ensureMigrations(env.TG_BOT_DB);
      const rows = await storage.getInboundMessageRows(dayStart, 2000);
      if (rows.length) {
        summary = summarizeInboundActivity(rows, { topN: 10 });
        source = 'message_links';
      }
    } catch (e) {
      recordSystemError('activity_links_failed', e, {}, env);
    }
  }

  // 热力：D1 无数据时用 KV 小时桶
  if (summary.total === 0 && today.hours?.some(n => n > 0)) {
    summary = {
      ...summary,
      total: today.messages_in || today.hours.reduce((a, b) => a + b, 0),
      hours: today.hours,
      peakHours: today.hours
        .map((count, hour) => ({ hour, count }))
        .filter(item => item.count > 0)
        .sort((a, b) => b.count - a.count || a.hour - b.hour)
        .slice(0, 3),
    };
    source = source === 'none' ? 'kv_hours' : source;
  }

  // 排行兜底：今日有 last_message_at 的用户
  let rankingUsers = [];
  if (storage) {
    try {
      if (summary.ranking.length) {
        const map = await storage.getUsersByIds(summary.ranking.map(r => r.userId));
        rankingUsers = summary.ranking.map((r) => {
          const u = map.get(r.userId);
          return {
            userId: r.userId,
            count: r.count,
            username: u?.username || null,
            firstName: u?.firstName || null,
            lastName: u?.lastName || null,
            topicId: u?.topicId || null,
            lastMessageAt: u?.lastMessageAt || null,
            status: u?.status || null,
          };
        });
      } else {
        const active = await storage.getUsersActiveSince(dayStart, 10);
        rankingUsers = active.map(u => ({
          userId: u.userId,
          count: null,
          username: u.username,
          firstName: u.firstName,
          lastName: u.lastName,
          topicId: u.topicId,
          lastMessageAt: u.lastMessageAt,
          status: u.status,
        }));
        if (rankingUsers.length && source === 'none') source = 'last_message';
        else if (rankingUsers.length && source === 'kv_hours') source = 'kv_hours+last_message';
      }
    } catch (e) {
      recordSystemError('activity_rank_failed', e, {}, env);
    }
  }

  return {
    day,
    dayStart,
    today,
    summary,
    rankingUsers,
    source,
  };
}

async function handleHelpCommand(env, threadId, senderId = null) {
  const helpText = `📋 <b>管理帮助</b> · v${GATEWAY_VERSION}

<b>权限</b>
群主/管理员、<code>ADMIN_IDS</code> 或 <code>OWNER_IDS</code>
私聊用户仅 <code>/start</code> <code>/help</code> · 命令菜单：BotFather 或 Owner <code>/synccommands</code>

<b>推荐用法</b>
• <code>/menu</code> — 按钮首页（最省事）
• <code>/pending</code> — 按等待时长查看待回复会话，点姓名进入话题
• 用户话题内 <code>/panel</code> 或 <code>/info</code> — 一键操作
• <code>/sysinfo</code> / <code>/rank</code> — 系统与今日活跃看板
• 统计「今日」按 <b>中国时间 CST</b> 日切

<b>全局命令</b>
/menu /pending /sysinfo /stats /rank /whoami
/find 词 · /notes 关键词 · /notes uid:123456
/cleanup /listwords /addword /delword
/synccommands <i>(Owner)</i>

<b>话题内</b>
/panel /info /note 备注
/ban(需确认) /unban /close /open /mute /unmute /trust /reset

<b>来源</b>
🔗 <a href="${escapeHtml(GATEWAY_REPO_LINK)}">项目地址 GitHub</a>`;
  await tgCall(env, "sendMessage", {
    chat_id: env.SUPERGROUP_ID,
    message_thread_id: threadId,
    text: helpText,
    parse_mode: "HTML",
    reply_markup: buildAdminHomeKeyboard(isOwnerUser(env, senderId)),
  });
}

async function handleMenuCommand(env, threadId, senderId) {
  let count = null;
  try {
    count = await createD1Storage(env.TG_BOT_DB).countPendingReplies(env.SUPERGROUP_ID);
  } catch (error) {
    recordSystemError('pending_count_failed', error, {}, env);
  }
  const text = [
    `🏠 <b>管理菜单</b> · v${GATEWAY_VERSION}`,
    SEP_LINE,
    '点下方按钮即可，无需记忆命令。',
    '',
    '📊 今日统计 · 🔥 活跃排行（CST）',
    '🔍 /find · 🔎 /notes · 🎛 话题内 /panel',
    '',
    '<i>危险操作（封禁/关闭/重置）均需二次确认</i>',
  ].join('\n');
  await tgCall(env, 'sendMessage', {
    chat_id: env.SUPERGROUP_ID,
    message_thread_id: threadId,
    text,
    parse_mode: 'HTML',
    reply_markup: buildAdminHomeKeyboard(isOwnerUser(env, senderId), count),
  });
}

/** KV 前缀计数分页上限（每页 1000 键），防止超大命名空间拖垮存储页 */
const KV_COUNT_MAX_PAGES = 20;

async function countKvPrefix(env, prefix) {
  if (!env?.TOPIC_MAP?.list) return null;
  let total = 0;
  let cursor;
  let pages = 0;
  do {
    const result = await env.TOPIC_MAP.list({ prefix, cursor, limit: 1000 });
    total += (result.keys || []).length;
    cursor = result.list_complete ? undefined : result.cursor;
    pages += 1;
  } while (cursor && pages < KV_COUNT_MAX_PAGES);
  return { total, truncated: Boolean(cursor) };
}

async function collectRecentErrors(env) {
  let kvErrors = [];
  try {
    if (env?.TOPIC_MAP) {
      const raw = await env.TOPIC_MAP.get('sys:recent_errors');
      if (raw) kvErrors = JSON.parse(raw);
    }
  } catch { kvErrors = []; }
  if (!Array.isArray(kvErrors)) kvErrors = [];
  const merged = [];
  const seen = new Set();
  // 归一化规则与 recordSystemError 共用（src/utils.js normalizeRecentErrorItem），避免两处截断漂移
  for (const rawItem of [...getRecentSystemErrors(), ...kvErrors]) {
    const item = normalizeRecentErrorItem(rawItem);
    if (!item) continue;
    const key = `${item.ts}|${item.action}|${item.error}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  merged.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  return merged.slice(0, 8);
}

async function getCachedKvPrefixCounts(env) {
  const now = Date.now();
  if (sysinfoKvCache.data && now - sysinfoKvCache.ts < sysinfoKvCache.ttlMs) {
    return sysinfoKvCache.data;
  }
  const prefixes = [
    ['user:', '用户会话'],
    ['thread:', '话题反查'],
    ['banned:', '封禁'],
    ['muted:', '静音'],
    ['profile:', '资料快照'],
    ['note:', '备注'],
    ['chal:', '验证挑战'],
    ['turnstile_code:', 'Turnstile'],
    ['pending_turnstile:', '待转发'],
    ['stats:', '日统计'],
    ['sys:', '系统键'],
  ];
  const rows = await Promise.all(prefixes.map(async ([prefix, label]) => {
    const c = await countKvPrefix(env, prefix);
    return { prefix, label, ...(c || { total: 0, truncated: false }) };
  }));
  sysinfoKvCache.ts = now;
  sysinfoKvCache.data = rows;
  return rows;
}

/**
 * 系统概览 / 今日统计共享区块（overview 与 stats 共用的页头与统计行）
 * @returns {Promise<{lines:string[], activity:object|null}>}
 */
async function renderOverviewStatsSection(env, page) {
  const hasKv = Boolean(env.TOPIC_MAP && typeof env.TOPIC_MAP.get === 'function');
  const hasD1 = Boolean(env.TG_BOT_DB && typeof env.TG_BOT_DB.prepare === 'function');
  const baseUrl = String(env.VERIFICATION_PAGE_URL || '').replace(/\/$/, '') || '(未配置 VERIFICATION_PAGE_URL)';
  const turnstileOn = !!(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY && env.VERIFICATION_PAGE_URL);
  const lines = [];
  let activity = null;

  lines.push(`🖥 <b>系统 · ${page === 'stats' ? '今日统计' : '概览'}</b>`);
  lines.push(`<code>v${GATEWAY_VERSION}</code>`);
  lines.push(SEP_LINE);
  // 能收到本消息即证明 Worker 存活，无需 statusChip(true) 的假条件
  lines.push('✅ Worker 运行中');
  lines.push(`${statusChip(hasKv, 'KV 已绑定', 'KV 缺失')} · ${statusChip(hasD1, 'D1 已绑定', 'D1 缺失')}`);
  lines.push(`验证: ${turnstileOn ? '🛡 Turnstile' : '📝 本地题库'} · Owner: ${
    parseIdAllowlist(env.OWNER_IDS).length > 0 ? '已配置' : '未配置'
  }`);
  lines.push(`超级群 ID: ${
    String(env.SUPERGROUP_ID || '').startsWith('-100') ? '✅ 格式正确' : '❌ 需 -100 开头'
  }`);
  lines.push('');

  if (hasD1) {
    try {
      await ensureMigrations(env.TG_BOT_DB);
      const stats = await createD1Storage(env.TG_BOT_DB).getSystemStats();
      lines.push('📊 <b>会话</b>');
      lines.push(`  用户 <b>${stats.usersTotal}</b>  ·  Topic ${stats.usersWithTopic}`);
      lines.push(`  封禁 ${stats.usersBanned}  ·  关闭 ${stats.usersClosed || 0}`);
      lines.push('🗂 <b>数据</b>');
      lines.push(`  映射 ${stats.messageLinks}  ·  规则 ${stats.rulesTotal}`);
      lines.push(`  Update 处理中/可重试  ${stats.updatesProcessing}/${stats.updatesRetryable}`);
      const recent = stats.recentActiveUsers?.length
        ? stats.recentActiveUsers
        : (stats.lastActiveUser ? [stats.lastActiveUser] : []);
      if (recent.length) {
        lines.push('');
        lines.push('<b>最近活跃</b>');
        for (const u of recent.slice(0, 5)) {
          const name = escapeHtml(formatUserName(u));
          const un = u.username ? `@${escapeHtml(u.username)}` : '无用户名';
          lines.push(`• ${name} · ${un}`);
          lines.push(`  <code>${escapeHtml(u.userId)}</code> · ${formatTimeBoth(u.lastMessageAt)}`);
        }
      } else {
        lines.push('最近活跃: 暂无');
      }
      if (stats.updatesProcessing > 20) {
        lines.push('');
        lines.push('⚠️ Update 处理中数量偏高，请检查 Webhook 是否持续 5xx');
      }
    } catch (e) {
      recordSystemError('sysinfo_d1_failed', e, {}, env);
      lines.push(`D1 读取失败: ${escapeHtml(e?.message || String(e))}`);
    }
  } else {
    lines.push('D1 未绑定，无法显示会话统计');
  }

  // 概览页：轻量告警入口
  if (page === 'overview') {
    try {
      const recentErrs = await collectRecentErrors(env);
      if (recentErrs.length) {
        lines.push('');
        lines.push(`⚠️ 最近错误 <b>${recentErrs.length}</b> 条 · 点下方「错误」分页查看`);
      }
    } catch { /* ignore */ }
  }

  if (page === 'stats') {
    activity = await loadTodayActivity(env);
    const today = activity.today;
    const yday = await getDailyStats(env, opsYesterdayKey());
    const week = await getRecentDailySeries(env, 7);
    const peaks = pickPeakDays(week, 2);
    lines.push('');
    lines.push(`📅 <b>今日</b> <code>${escapeHtml(today.day)}</code> <i>CST UTC+${OPS_TZ_OFFSET_HOURS}</i>`);
    lines.push(formatCompareLine('💬 入站', today.messages_in, yday.messages_in));
    lines.push(formatCompareLine('✅ 验证', today.verifies, yday.verifies));
    lines.push(formatCompareLine('🚫 封禁', today.bans, yday.bans));
    lines.push(formatCompareLine('🛡 垃圾', today.spam, yday.spam));
    lines.push(`  <i>昨 ${escapeHtml(yday.day)}：入站 ${yday.messages_in} · 验证 ${yday.verifies} · 垃圾 ${yday.spam}</i>`);
    if (today.messages_in === 0 && yday.messages_in === 0) {
      lines.push('');
      lines.push(...formatEmptyActivityHints());
    }
    lines.push('');
    lines.push('📈 <b>近 7 日入站</b> <i>CST</i>');
    lines.push(`<code>${formatSparkline(week.map(d => d.messages_in))}</code>`);
    lines.push(week.map(d => {
      const mmdd = d.day.slice(5);
      return `${mmdd}:${d.messages_in}`;
    }).join(' · '));
    lines.push(`峰值日 ${escapeHtml(formatPeakDays(peaks))}`);
    lines.push('');
    lines.push(...formatHeatBlock(activity.summary.hours));
    if (activity.rankingUsers.length) {
      lines.push('');
      lines.push('🏆 <b>今日 Top</b> <i>（完整见 /rank）</i>');
      lines.push(...formatRankingBlock(activity.rankingUsers.slice(0, 3)));
    }
  }

  lines.push('');
  lines.push('🔗 <b>端点</b>');
  if (baseUrl.startsWith('https://') || baseUrl.startsWith('http://')) {
    lines.push(`<code>${escapeHtml(baseUrl)}/health</code>`);
    lines.push(`<code>…/health/env</code> · <code>…/health/d1</code> · <code>…/verify</code>`);
    lines.push(`Webhook <code>POST ${escapeHtml(baseUrl)}/</code>`);
  } else {
    // 未配置 VERIFICATION_PAGE_URL 时省略域名前缀，避免渲染出「(未配置...)/health」样式的无效链接
    lines.push('<i>未配置 VERIFICATION_PAGE_URL，仅展示相对路径</i>');
    lines.push('<code>/health</code> · <code>/health/env</code> · <code>/health/d1</code>');
  }

  return { lines, activity };
}

/** 活跃排行页正文 */
async function renderActivityPage(env) {
  const lines = [];
  const activity = await loadTodayActivity(env);
  const unique = activity.summary.uniqueUsers || activity.rankingUsers.length;
  lines.push('🔥 <b>系统 · 今日活跃</b>');
  lines.push(`<code>v${GATEWAY_VERSION}</code> · <code>${escapeHtml(activity.day)}</code> CST`);
  lines.push('────────────────');
  lines.push(`入站样本 <b>${activity.summary.total}</b> · 独立用户 <b>${unique}</b>`);
  lines.push(`数据源: ${escapeHtml(activitySourceLabel(activity.source))}`);
  lines.push('');
  if (activity.summary.total === 0 && !activity.rankingUsers.length) {
    lines.push(...formatEmptyActivityHints());
    lines.push('');
  }
  lines.push(...formatHeatBlock(activity.summary.hours));
  lines.push('');
  lines.push('🏆 <b>活跃排行</b>');
  lines.push(...formatRankingBlock(activity.rankingUsers, {
    withCount: activity.rankingUsers.some(u => u.count != null),
  }));
  lines.push('');
  lines.push('<i>点下方用户按钮打开面板 · 日切与热力均为中国时间 CST</i>');
  return { lines, activity };
}

/** 存储页正文 */
async function renderStoragePage(env) {
  const hasKv = Boolean(env.TOPIC_MAP && typeof env.TOPIC_MAP.get === 'function');
  const hasD1 = Boolean(env.TG_BOT_DB && typeof env.TG_BOT_DB.prepare === 'function');
  const lines = [];
  lines.push('🗄 <b>系统 · 存储</b>');
  lines.push(`<code>v${GATEWAY_VERSION}</code>`);
  lines.push(SEP_LINE);
  if (hasD1) {
    try {
      const stats = await createD1Storage(env.TG_BOT_DB).getSystemStats();
      lines.push('<b>D1</b>');
      lines.push(`• users: ${stats.usersTotal} (topic ${stats.usersWithTopic})`);
      lines.push(`• banned ${stats.usersBanned} · closed ${stats.usersClosed || 0}`);
      lines.push(`• message_links ${stats.messageLinks} · rules ${stats.rulesTotal}`);
      lines.push(`• processed processing/retryable: ${stats.updatesProcessing}/${stats.updatesRetryable}`);
    } catch (e) {
      lines.push(`D1: ${escapeHtml(e?.message || String(e))}`);
    }
  } else lines.push('D1: 未绑定');
  lines.push('');
  lines.push('<b>KV 前缀</b>');
  if (hasKv) {
    try {
      const rows = await getCachedKvPrefixCounts(env);
      for (const r of rows) {
        lines.push(`• ${r.label} <code>${r.prefix}</code> ${r.total}${r.truncated ? '+' : ''}`);
      }
      lines.push('<i>计数缓存约 45s</i>');
    } catch (e) {
      lines.push(`KV: ${escapeHtml(e?.message || String(e))}`);
    }
  } else lines.push('KV: 未绑定');
  return lines;
}

/** 错误页正文 */
async function renderErrorsPage(env) {
  const lines = [];
  lines.push('⚠️ <b>系统 · 最近错误</b>');
  lines.push(`<code>v${GATEWAY_VERSION}</code>`);
  lines.push(SEP_LINE);
  const top = await collectRecentErrors(env);
  if (!top.length) {
    lines.push('✨ 暂无错误记录');
    lines.push('<i>冷启动后内存缓冲会清空；持续 5xx 时请查 /health 与 CF 日志</i>');
  } else {
    lines.push(`🔴 最近 <b>${top.length}</b> 条错误记录（内存 + KV 合并去重）`);
    for (const err of top) {
      const act = escapeHtml(err.action || '?');
      const msg = escapeHtml(String(err.error || '').slice(0, 140));
      const identifiers = [
        err.userId ? `uid ${escapeHtml(err.userId)}` : '',
        err.updateId ? `update ${escapeHtml(err.updateId)}` : '',
        err.correlationId ? `corr ${escapeHtml(err.correlationId)}` : '',
      ].filter(Boolean).join(' · ');
      lines.push(`🔴 <b>${act}</b>${identifiers ? ` · ${identifiers}` : ''}`);
      lines.push(`   ${formatRelativeTime(err.ts)} · ${msg}`);
    }
    lines.push('');
    lines.push('<i>建议：对照 Webhook 是否 5xx、D1/KV 绑定是否正常</i>');
  }
  return lines;
}

/**
 * 构建 sysinfo 某一页正文（分页渲染器分发 + 统一页脚）
 * @param {'overview'|'storage'|'errors'|'stats'|'activity'} page
 * @returns {Promise<{text:string, activity:object|null}>}
 */
async function buildSysinfoPageText(env, page = 'overview') {
  const started = Date.now();
  let lines = [];
  let activity = null;

  if (page === 'overview' || page === 'stats') {
    ({ lines, activity } = await renderOverviewStatsSection(env, page));
  } else if (page === 'activity') {
    ({ lines, activity } = await renderActivityPage(env));
  } else if (page === 'storage') {
    lines = await renderStoragePage(env);
  } else if (page === 'errors') {
    lines = await renderErrorsPage(env);
  }

  lines.push('');
  // 突出来源：部署产物中保留项目地址（Telegram HTML 消息支持 <a href> 内联链接）
  lines.push(`🔗 项目地址: <a href="${escapeHtml(GATEWAY_REPO_LINK)}">${escapeHtml(GATEWAY_REPO_LINK)}</a>`);
  lines.push(`⏱ ${Date.now() - started} ms · 点下方切换分页`);
  let text = lines.join('\n');
  if (text.length > 3500) text = `${text.slice(0, 3500)}\n…`;
  return { text, activity };
}

/**
 * @param {object} env
 * @param {number|undefined} threadId
 * @param {object} [opts]
 * @param {'overview'|'storage'|'errors'|'stats'|'activity'} [opts.page]
 * @param {{chatId:number,messageId:number}|null} [opts.edit]
 */
async function handleSysinfoCommand(env, threadId, opts = {}) {
  const page = opts.page || 'overview';
  const { text, activity } = await buildSysinfoPageText(env, page);
  let markup = buildSysinfoKeyboard(page);
  // 活跃页附加用户跳转按钮（复用同一次 activity，避免二次查库）
  if (page === 'activity' && activity?.rankingUsers?.length) {
    const jump = buildUserJumpKeyboard(activity.rankingUsers, { includeMenu: false });
    markup = {
      inline_keyboard: [
        ...buildSysinfoKeyboard('activity').inline_keyboard,
        ...jump.inline_keyboard,
      ],
    };
  } else if (page === 'stats') {
    // 今日页快捷跳到活跃排行
    const base = buildSysinfoKeyboard('stats').inline_keyboard;
    markup = {
      inline_keyboard: [
        base[0],
        base[1],
        [{ text: '🔥 完整活跃排行', callback_data: 'adm:sys:activity' }],
        base[2],
      ].filter(Boolean),
    };
  }
  return sendDashboardPage(env, threadId, { text, markup }, opts.edit);
}

async function sendDashboardPage(env, threadId, { text, markup }, edit) {
  const content = {
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: markup,
  };
  if (edit?.chatId && edit?.messageId) {
    const res = await tgCall(env, 'editMessageText', {
      chat_id: edit.chatId, message_id: edit.messageId, ...content,
    });
    // 快速连续刷新时，Telegram 对内容未变的编辑返回 400，此时无需追加消息。
    if (res?.ok || res?.description?.toLowerCase().includes('message is not modified')) return;
  }
  await tgCall(env, 'sendMessage', {
    chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, ...content,
  });
}

async function handlePendingCommand(env, threadId, { page = 0, edit = null } = {}) {
  let result;
  try {
    const storage = createD1Storage(env.TG_BOT_DB);
    const load = index => storage.listPendingReplies(env.SUPERGROUP_ID, index * PENDING_PAGE_SIZE, PENDING_PAGE_SIZE);
    result = await load(page);
    // 翻页过程中队列会缩短，原页消失时回到剩余的最后一页。
    if (page > 0 && !result.users.length) {
      page = Math.max(0, Math.ceil(result.total / PENDING_PAGE_SIZE) - 1);
      if (result.total) result = await load(page);
    }
  } catch (error) {
    recordSystemError('pending_list_failed', error, {}, env);
    result = { total: null, users: [] };
  }
  return sendDashboardPage(env, threadId, buildPendingPage(env.SUPERGROUP_ID, result, page), edit);
}

async function handleStatsCommand(env, threadId) {
  await handleSysinfoCommand(env, threadId, { page: 'stats' });
}

async function handleRankCommand(env, threadId, opts = {}) {
  await handleSysinfoCommand(env, threadId, { page: 'activity', edit: opts.edit || null });
}

/**
 * /notes 列表，/notes 关键词查正文，/notes uid:123456 精确查 UID。
 */
async function handleNotesCommand(env, threadId, queryText = '') {
  const q = commandArgument(queryText, 'notes');
  const kv = env.TOPIC_MAP;
  if (!kv?.list) {
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.kvNotBoundNotes,
    });
    return;
  }

  const uid = /^uid:\s*(\d{1,20})$/i.exec(q)?.[1];
  const needle = q.toLowerCase();
  const usage = '<code>/notes 关键词</code> 搜正文 · <code>/notes uid:123456</code> 查 UID';
  const displayQuery = escapeHtml(q.slice(0, 100));
  const matches = [];
  const maxMatches = 12;
  const maxPages = 12;
  let truncated = false;
  try {
    if (uid) {
      const note = await kv.get(`note:${uid}`);
      if (note) matches.push({ userId: uid, note });
    } else {
      let cursor;
      for (let page = 0; page < maxPages; page++) {
        const result = await kv.list({ prefix: 'note:', cursor, limit: needle ? 100 : maxMatches + 1 });
        const keys = (result.keys || [])
          .map(key => key.name)
          .filter(name => /^note:\d{1,20}$/.test(name));
        if (keys.length) {
          const notes = await kv.get(keys);
          for (const name of keys) {
            const note = notes.get(name);
            if (!note || !note.toLowerCase().includes(needle)) continue;
            if (matches.length === maxMatches) {
              truncated = true;
              break;
            }
            matches.push({ userId: name.slice(5), note });
          }
        }
        if (truncated || result.list_complete) break;
        cursor = result.cursor;
        if (page + 1 === maxPages) truncated = true;
      }
    }
  } catch (e) {
    recordSystemError('notes_search_failed', e, {}, env);
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.notesSearchFailed(e?.message || String(e)),
      parse_mode: 'HTML',
    });
    return;
  }

  if (!matches.length) {
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: [
        uid ? `🔎 UID <code>${uid}</code> 暂无备注。`
          : q ? `🔎 ${truncated ? '已扫描范围内' : ''}未找到含「${displayQuery}」的备注。`
            : '📝 暂无备注。在用户话题内用 <code>/note 内容</code> 添加。',
        '',
        usage,
      ].join('\n'),
      parse_mode: 'HTML',
      reply_markup: buildAdminHomeKeyboard(false),
    });
    return;
  }

  // 补全显示名
  let userMap = new Map();
  if (env.TG_BOT_DB) {
    try {
      await ensureMigrations(env.TG_BOT_DB);
      userMap = await createD1Storage(env.TG_BOT_DB).getUsersByIds(matches.map(m => m.userId));
    } catch { /* ignore */ }
  }

  const lines = [
    q ? `🔎 <b>备注搜索</b> · 「${displayQuery}」` : '🔎 <b>备注列表</b>',
    `显示 ${matches.length} 条${truncated ? '（结果有限，可缩小关键词或按 UID 查找）' : ''}`,
    SEP_LINE,
  ];
  const jumpUsers = [];
  for (const m of matches) {
    const u = userMap.get(m.userId) || { userId: m.userId };
    jumpUsers.push(u);
    const label = displayUserLabel(u);
    const name = label === m.userId ? '' : `${escapeHtml(label.slice(0, 80))} · `;
    lines.push(`• ${name}<code>${escapeHtml(m.userId)}</code>`);
    // 匹配位于长备注末尾时，摘录仍需展示命中内容。
    const index = needle && !uid ? m.note.toLowerCase().indexOf(needle) : 0;
    const start = Math.max(0, index - 24);
    const excerpt = m.note.slice(start, start + 120);
    lines.push(`  📝 ${start ? '…' : ''}${escapeHtml(excerpt)}${start + excerpt.length < m.note.length ? '…' : ''}`);
  }
  lines.push('', usage, '<i>点下方按钮打开用户面板</i>');

  await tgCall(env, 'sendMessage', {
    chat_id: env.SUPERGROUP_ID,
    message_thread_id: threadId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_markup: buildUserJumpKeyboard(jumpUsers),
  });
}

async function handleWhoamiCommand(env, threadId, senderId) {
  const admin = await isAdminUser(env, senderId);
  const owner = isOwnerUser(env, senderId);
  let member = 'unknown';
  try {
    const res = await tgCall(env, 'getChatMember', {
      chat_id: env.SUPERGROUP_ID,
      user_id: senderId,
    });
    member = res.result?.status || res.description || 'unknown';
  } catch { /* ignore */ }
  const memberLabel = {
    creator: '创建者',
    administrator: '管理员',
    member: '成员',
    restricted: '受限',
    left: '已离开',
    kicked: '已移出',
  }[member] || member;
  const text = [
    '🪪 <b>Whoami</b>',
    SEP_LINE,
    `UID: <code>${senderId}</code>`,
    `群身份: <code>${escapeHtml(member)}</code> · ${escapeHtml(memberLabel)}`,
    `管理指令: ${admin ? '✅ 可用' : '❌ 不可用'}`,
    `OWNER_IDS: ${owner ? '✅ 是（含同步命令菜单）' : '❌ 否'}`,
    '',
    '<i>权限 = 群主/管理员 或 ADMIN_IDS 或 OWNER_IDS</i>',
  ].join('\n');
  await tgCall(env, 'sendMessage', {
    chat_id: env.SUPERGROUP_ID,
    message_thread_id: threadId,
    text,
    parse_mode: 'HTML',
    reply_markup: buildAdminHomeKeyboard(owner),
  });
}

async function handleFindCommand(env, threadId, queryText) {
  // 查询长度上限：LIKE 模糊匹配过长的输入无意义且可能拖慢 D1
  const q = commandArgument(queryText, 'find').slice(0, 100);
  if (!q) {
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.findUsage,
      parse_mode: 'HTML',
    });
    return;
  }
  if (!env.TG_BOT_DB) {
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.d1NotBoundFind,
    });
    return;
  }
  try {
    await ensureMigrations(env.TG_BOT_DB);
    const hits = await createD1Storage(env.TG_BOT_DB).searchUsers(q, 10);
    if (!hits.length) {
      await tgCall(env, 'sendMessage', {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: [
          `未找到匹配「${escapeHtml(q)}」的用户`,
          '',
          '• 仅收录 <b>私聊过机器人</b> 的用户；可请对方先向机器人发一条消息',
          `• 也可试 <code>/notes ${escapeHtml(q)}</code> 搜索管理员备注`,
        ].join('\n'),
        parse_mode: 'HTML',
      });
      return;
    }
    const statusLabel = (s) => {
      if (s === 'banned') return '🚫 封禁';
      if (s === 'closed') return '🔒 关闭';
      if (s === 'active') return '✅ 正常';
      return escapeHtml(s || '?');
    };
    const lines = [`🔎 <b>查找结果</b> · ${hits.length} 条`, ''];
    for (const u of hits) {
      const name = escapeHtml([u.firstName, u.lastName].filter(Boolean).join(' ').trim() || '未知');
      const un = u.username ? `@${escapeHtml(u.username)}` : '无用户名';
      lines.push(`• ${name} · ${un}`);
      lines.push(`  UID <code>${escapeHtml(u.userId)}</code> · Topic <code>${escapeHtml(u.topicId || '-')}</code> · ${statusLabel(u.status)}`);
      lines.push(`  最近: ${formatTimeBoth(u.lastMessageAt)}`);
    }
    lines.push('', '<i>点下方按钮直接打开用户面板</i>');
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: lines.join('\n'),
      parse_mode: 'HTML',
      reply_markup: buildUserJumpKeyboard(hits),
    });
  } catch (e) {
    recordSystemError('find_failed', e, {}, env);
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.searchFailed(e?.message || String(e)),
      parse_mode: 'HTML',
    });
  }
}

async function handleSyncCommandsCommand(env, threadId, senderId) {
  if (!isOwnerUser(env, senderId)) {
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.syncCommandsDenied,
      parse_mode: 'HTML',
    });
    return;
  }
  // Telegram setMyCommands 建议控制数量；描述需简短
  const commands = [
    { command: 'start', description: '开始对话' },
    { command: 'help', description: '帮助' },
    { command: 'menu', description: '管理菜单' },
    { command: 'sysinfo', description: '系统信息' },
    { command: 'stats', description: '今日统计' },
    { command: 'pending', description: '查看待回复会话，按等待时长排序' },
    { command: 'rank', description: '今日活跃排行' },
    { command: 'panel', description: '用户快捷面板' },
    { command: 'info', description: '用户资料' },
    { command: 'find', description: '查找用户' },
    { command: 'notes', description: '列出备注，按关键词搜索或用 uid:数字 查询' },
    { command: 'note', description: '写/看备注' },
    { command: 'whoami', description: '查看我的权限' },
    { command: 'ban', description: '封禁（需确认）' },
    { command: 'unban', description: '解封用户' },
    { command: 'mute', description: '静音用户' },
    { command: 'unmute', description: '取消静音' },
    { command: 'close', description: '关闭对话' },
    { command: 'open', description: '打开对话' },
    { command: 'listwords', description: '屏蔽词列表' },
    { command: 'cleanup', description: '清理无效话题' },
    { command: 'synccommands', description: '同步命令菜单' },
  ];
  const res = await tgCall(env, 'setMyCommands', { commands });
  await tgCall(env, 'sendMessage', {
    chat_id: env.SUPERGROUP_ID,
    message_thread_id: threadId,
    text: res?.ok
      ? ADMIN_COPY.commandsSynced(commands.length)
      : `❌ 同步失败: ${escapeHtml(res?.description || 'unknown')}`,
    parse_mode: 'HTML',
  });
}


async function handleAdminUiCallback(query, env, ctx) {
  const data = String(query.data || '');
  const senderId = query.from?.id;
  try {
    if (!senderId || !(await isAdminUser(env, senderId))) {
      await tgCall(env, 'answerCallbackQuery', {
        callback_query_id: query.id,
        text: ADMIN_COPY.cbNoPermission,
        show_alert: true,
      });
      return;
    }

    const threadId = query.message?.message_thread_id;
    const chatId = query.message?.chat?.id;
    const messageId = query.message?.message_id;
    const parts = data.split(':');

    if (parts[0] === 'adm' && parts[1] === 'pending') {
      if (String(chatId) !== String(env.SUPERGROUP_ID) || !messageId || !/^adm:pending:\d{1,8}$/.test(data)) {
        await tgCall(env, 'answerCallbackQuery', {
          callback_query_id: query.id, text: ADMIN_COPY.cbUnknownCallback, show_alert: true,
        });
        return;
      }
      await tgCall(env, 'answerCallbackQuery', { callback_query_id: query.id });
      await handlePendingCommand(env, threadId, { page: Number(parts[2]), edit: { chatId, messageId } });
      return;
    }

    // adm:sys:overview | storage | errors | stats | activity
    if (parts[0] === 'adm' && parts[1] === 'sys') {
      const page = parts[2] || 'overview';
      await tgCall(env, 'answerCallbackQuery', { callback_query_id: query.id, text: ADMIN_COPY.cbUpdated });
      await handleSysinfoCommand(env, threadId, {
        page: ['overview', 'storage', 'errors', 'stats', 'activity'].includes(page) ? page : 'overview',
        edit: chatId && messageId ? { chatId, messageId } : null,
      });
      return;
    }

    // adm:nav:* 全局导航
    if (parts[0] === 'adm' && parts[1] === 'nav') {
      const nav = parts[2];
      if (nav === 'cleanup_ask') {
        await tgCall(env, 'answerCallbackQuery', { callback_query_id: query.id });
        await tgCall(env, 'sendMessage', {
          chat_id: env.SUPERGROUP_ID,
          message_thread_id: threadId,
          text: CLEANUP_CONFIRM_TEXT,
          parse_mode: 'HTML',
          reply_markup: buildCleanupConfirmKeyboard(),
        });
        return;
      }
      if (nav === 'cleanup_ok') {
        await tgCall(env, 'answerCallbackQuery', { callback_query_id: query.id, text: ADMIN_COPY.cbCleanupStarted });
        if (handleCleanupCommand) {
          if (ctx?.waitUntil) ctx.waitUntil(handleCleanupCommand(threadId, env));
          else await handleCleanupCommand(threadId, env);
        }
        return;
      }
      if (nav === 'cleanup_cancel') {
        await tgCall(env, 'answerCallbackQuery', { callback_query_id: query.id, text: ADMIN_COPY.cbCancelled });
        if (chatId && messageId) {
          await tgCall(env, 'editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text: ADMIN_COPY.cleanupCancelled,
          });
        }
        return;
      }

      const navHandlers = {
        sysinfo: () => handleSysinfoCommand(env, threadId, { page: 'overview' }),
        stats: () => handleStatsCommand(env, threadId),
        rank: () => handleRankCommand(env, threadId),
        activity: () => handleRankCommand(env, threadId),
        notes: () => handleNotesCommand(env, threadId, '/notes'),
        find: async () => {
          await tgCall(env, 'sendMessage', {
            chat_id: env.SUPERGROUP_ID,
            message_thread_id: threadId,
            text: ADMIN_COPY.findNavHelp,
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [[
                { text: '🔎 备注列表', callback_data: 'adm:nav:notes' },
                { text: '🔥 活跃', callback_data: 'adm:nav:rank' },
                { text: '🏠 菜单', callback_data: 'adm:nav:menu' },
              ]],
            },
          });
        },
        whoami: () => handleWhoamiCommand(env, threadId, senderId),
        listwords: () => {
          if (typeof handleListWordsCommand === 'function') {
            return handleListWordsCommand(env, threadId);
          }
          return tgCall(env, 'sendMessage', {
            chat_id: env.SUPERGROUP_ID,
            message_thread_id: threadId,
            text: ADMIN_COPY.listWordsUnavailable,
            parse_mode: 'HTML',
          });
        },
        help: () => handleHelpCommand(env, threadId, senderId),
        menu: () => handleMenuCommand(env, threadId, senderId),
        synccommands: () => handleSyncCommandsCommand(env, threadId, senderId),
      };
      const navFn = navHandlers[nav];
      if (!navFn) {
        await tgCall(env, 'answerCallbackQuery', {
          callback_query_id: query.id,
          text: ADMIN_COPY.cbUnknownNav,
          show_alert: true,
        });
        return;
      }
      await tgCall(env, 'answerCallbackQuery', { callback_query_id: query.id });
      await navFn();
      return;
    }

    // adm:u:action:userId
    if (parts[0] === 'adm' && parts[1] === 'u' && parts.length >= 4) {
      const action = parts[2];
      const userId = parts[3];
      if (!/^\d{1,20}$/.test(String(userId))) {
        await tgCall(env, 'answerCallbackQuery', {
          callback_query_id: query.id,
          text: ADMIN_COPY.cbInvalidUserId,
          show_alert: true,
        });
        return;
      }
      const tid = (await resolveThreadIdForUser(env, userId)) || threadId;
      if (!tid) {
        await tgCall(env, 'answerCallbackQuery', {
          callback_query_id: query.id,
          text: ADMIN_COPY.cbNoUserTopic,
          show_alert: true,
        });
        return;
      }

      // 危险操作二次确认：统一「确认卡片」与「取消」两种回执模式
      const confirmAsk = async (confirmText, keyboard) => {
        await tgCall(env, 'answerCallbackQuery', { callback_query_id: query.id });
        await tgCall(env, 'sendMessage', {
          chat_id: env.SUPERGROUP_ID,
          message_thread_id: tid,
          text: confirmText,
          parse_mode: 'HTML',
          reply_markup: keyboard,
        });
      };
      const confirmCancel = async (cancelText) => {
        await tgCall(env, 'answerCallbackQuery', { callback_query_id: query.id, text: ADMIN_COPY.cbCancelled });
        if (chatId && messageId) {
          await tgCall(env, 'editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text: cancelText,
          });
        }
      };

      if (action === 'banask') {
        await confirmAsk(
          confirmBanText(userId),
          buildBanConfirmKeyboard(userId),
        );
        return;
      }
      if (action === 'bancancel') {
        await confirmCancel(dangerCancelText('ban'));
        return;
      }
      if (action === 'closeask') {
        await confirmAsk(
          confirmCloseText(userId),
          buildCloseConfirmKeyboard(userId),
        );
        return;
      }
      if (action === 'closecancel') {
        await confirmCancel(dangerCancelText('close'));
        return;
      }
      if (action === 'resetask') {
        await confirmAsk(
          confirmResetText(userId),
          buildResetConfirmKeyboard(userId),
        );
        return;
      }
      if (action === 'resetcancel') {
        await confirmCancel(dangerCancelText('reset'));
        return;
      }
      if (action === 'shownote') {
        await tgCall(env, 'answerCallbackQuery', { callback_query_id: query.id });
        await userActions.note?.(env, tid, userId, '/note');
        return;
      }

      const map = {
        ban: () => userActions.ban?.(env, tid, userId),
        banok: () => userActions.ban?.(env, tid, userId),
        unban: () => userActions.unban?.(env, tid, userId),
        close: () => userActions.close?.(env, tid, userId),
        closeok: () => userActions.close?.(env, tid, userId),
        open: () => userActions.open?.(env, tid, userId),
        trust: () => userActions.trust?.(env, tid, userId),
        reset: () => userActions.reset?.(env, tid, userId),
        resetok: () => userActions.reset?.(env, tid, userId),
        mute: () => userActions.mute?.(env, tid, userId),
        unmute: () => userActions.unmute?.(env, tid, userId),
        info: () => userActions.info?.(env, tid, userId),
        panel: () => userActions.panel?.(env, tid, userId),
      };
      const fn = map[action];
      if (!fn) {
        await tgCall(env, 'answerCallbackQuery', {
          callback_query_id: query.id,
          text: ADMIN_COPY.cbUnknownAction,
          show_alert: true,
        });
        return;
      }
      // 先应答再执行，避免 Telegram 转圈；文案不预告成功结果
      await tgCall(env, 'answerCallbackQuery', {
        callback_query_id: query.id,
        text: ADMIN_COPY.callbackBusy(action),
      });
      await fn();
      // 状态变更后刷一次面板，方便管理员立刻看到最新状态
      const refreshPanel = [
        'banok', 'ban', 'unban',
        'closeok', 'close', 'open',
        'mute', 'unmute',
        'trust', 'resetok', 'reset',
      ].includes(action);
      if (refreshPanel && typeof userActions.panel === 'function') {
        try {
          await userActions.panel(env, tid, userId);
        } catch (e) {
          try {
            recordSystemError('admin_panel_refresh_failed', e, { userId }, env);
          } catch { /* 记录器异常不影响主操作 */ }
        }
      }
      return;
    }

    await tgCall(env, 'answerCallbackQuery', {
      callback_query_id: query.id,
      text: ADMIN_COPY.cbUnknownCallback,
      show_alert: true,
    });
  } catch (e) {
    recordSystemError('admin_ui_callback_failed', e, { data }, env);
    try {
      await tgCall(env, 'answerCallbackQuery', {
        callback_query_id: query.id,
        text: ADMIN_COPY.cbOperationFailed,
        show_alert: true,
      });
    } catch { /* 可能已 answer */ }
  }
}

  return {
    bumpDailyStat,
    getDailyStats,
    getRecentDailySeries,
    loadTodayActivity,
    handleHelpCommand,
    handleMenuCommand,
    handlePendingCommand,
    handleSysinfoCommand,
    handleStatsCommand,
    handleRankCommand,
    handleNotesCommand,
    handleWhoamiCommand,
    handleFindCommand,
    handleSyncCommandsCommand,
    handleAdminUiCallback,
  };
}
