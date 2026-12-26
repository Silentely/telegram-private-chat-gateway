/**
 * 管理 UI 展示纯函数：键盘、时间格式、排行/热力文案
 * 无 env / Telegram 副作用，便于单测
 */

import {
  OPS_TZ_OFFSET_HOURS,
  shiftHourBuckets,
  peakHoursFromBuckets,
  formatHeatBars,
  formatHeatAxis,
  formatPeakHours,
  rankMedal,
  displayUserLabel,
  shouldAppendUsername,
  formatDelta,
} from './activity-summary.js';
import { escapeHtml, truncateText } from './utils.js';

// re-export：历史引用（worker.js / admin-actions.js / spam.js 等）继续从本模块导入，
// 定义统一收敛在纯函数基座 utils.js，避免重复实现
export { escapeHtml };

/** 管理消息统一分隔线（菜单/看板/用户面板共用，避免各处长度不一致） */
export const SEP_LINE = '────────────────';

export function formatSysTime(ts) {
  if (ts == null || ts === '' || Number(ts) <= 0) return '无';
  try {
    return new Date(Number(ts)).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
  } catch {
    return String(ts);
  }
}

/** CST（运维时区）绝对时间，管理看板统一展示用 */
export function formatCstTime(ts) {
  if (ts == null || ts === '' || Number(ts) <= 0) return '无';
  try {
    const shifted = new Date(Number(ts) + OPS_TZ_OFFSET_HOURS * 3600_000);
    return `${shifted.toISOString().slice(0, 19).replace('T', ' ')} CST`;
  } catch {
    return String(ts);
  }
}

/** 相对时间（中文），便于扫读 */
export function formatRelativeTime(ts, now = Date.now()) {
  const n = Number(ts);
  if (!n || n <= 0) return '无';
  const diff = Number(now) - n;
  if (diff < 0) return formatSysTime(ts);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  return formatSysTime(ts);
}

export function formatTimeBoth(ts, now = Date.now()) {
  if (ts == null || Number(ts) <= 0) return '无';
  return `${formatRelativeTime(ts, now)} · <code>${formatCstTime(ts)}</code>`;
}

export function statusChip(ok, okText = '正常', badText = '异常') {
  return ok ? `🟢 ${okText}` : `🔴 ${badText}`;
}

/** 用户状态 chips：只列出生效的受限状态，无限制时显示正常 */
export function formatUserStatusChips({ banned, muted, closed } = {}) {
  const chips = [];
  if (banned) chips.push('🚫 已封禁');
  if (muted) chips.push('🔇 已静音');
  if (closed) chips.push('🔒 已关闭');
  return chips.length ? chips.join(' · ') : '✅ 状态正常';
}

export function buildUserActionKeyboard(userId, state = {}) {
  const id = String(userId);
  const {
    banned = false,
    muted = false,
    closed = false,
    trusted = false,
  } = state;
  const action = (active, activeButton, inactiveButton) => (
    active ? activeButton : inactiveButton
  );

  return {
    inline_keyboard: [
      [action(
        banned,
        { text: '✅ 解封', callback_data: `adm:u:unban:${id}` },
        { text: '🚫 封禁', callback_data: `adm:u:banask:${id}` },
      )],
      [action(
        closed,
        { text: '🔓 打开', callback_data: `adm:u:open:${id}` },
        { text: '🔒 关闭', callback_data: `adm:u:closeask:${id}` },
      )],
      [action(
        trusted,
        { text: '🔄 重置', callback_data: `adm:u:resetask:${id}` },
        { text: '🌟 信任', callback_data: `adm:u:trust:${id}` },
      )],
      [action(
        muted,
        { text: '🔊 取消静音', callback_data: `adm:u:unmute:${id}` },
        { text: '🔇 静音', callback_data: `adm:u:mute:${id}` },
      )],
      [
        { text: '👤 资料', callback_data: `adm:u:info:${id}` },
        { text: '📝 看备注', callback_data: `adm:u:shownote:${id}` },
      ],
    ],
  };
}

export function buildSysinfoKeyboard(page = 'overview') {
  const mark = (p, label) => (p === page ? `·${label}·` : label);
  const refreshPage = ['overview', 'storage', 'errors', 'stats', 'activity'].includes(page)
    ? page
    : 'overview';
  return {
    inline_keyboard: [
      [
        { text: mark('overview', '概览'), callback_data: 'adm:sys:overview' },
        { text: mark('storage', '存储'), callback_data: 'adm:sys:storage' },
        { text: mark('errors', '错误'), callback_data: 'adm:sys:errors' },
      ],
      [
        { text: mark('stats', '今日'), callback_data: 'adm:sys:stats' },
        { text: mark('activity', '活跃'), callback_data: 'adm:sys:activity' },
        { text: '🔄 刷新', callback_data: `adm:sys:${refreshPage}` },
      ],
      [
        { text: '🏠 菜单', callback_data: 'adm:nav:menu' },
      ],
    ],
  };
}

/** 按钮标签截断：超出上限时保留前段并追加省略号，避免按钮被 Telegram 截断成无意义文本 */
function truncateLabel(text, maxLen) {
  // 复用 utils.truncateText：limit 取 maxLen-1 使「截断后总长」恰好为 maxLen
  return truncateText(text, maxLen - 1);
}

export function buildUserJumpKeyboard(users, { includeMenu = true, columns = 2 } = {}) {
  const cols = Math.min(Math.max(Number(columns) || 2, 1), 3);
  const list = (users || []).slice(0, 8);
  const rows = [];
  for (let i = 0; i < list.length; i += cols) {
    const chunk = list.slice(i, i + cols).map((u) => {
      const label = truncateLabel(displayUserLabel(u), cols === 1 ? 24 : 14);
      return {
        text: `👤 ${label}`,
        callback_data: `adm:u:panel:${u.userId}`,
      };
    });
    rows.push(chunk);
  }
  if (includeMenu) {
    rows.push([
      { text: '🔥 活跃', callback_data: 'adm:nav:rank' },
      { text: '🏠 菜单', callback_data: 'adm:nav:menu' },
    ]);
  }
  return { inline_keyboard: rows };
}

/** 排行用户状态徽标（无限制时不显示） */
function statusBadge(status) {
  if (status === 'banned') return ' 🚫';
  if (status === 'closed') return ' 🔒';
  return '';
}

export function formatRankingBlock(rankingUsers, { withCount = true, now = Date.now() } = {}) {
  if (!rankingUsers?.length) {
    return ['暂无今日活跃用户', ...formatEmptyActivityHints()];
  }
  const lines = [];
  rankingUsers.slice(0, 10).forEach((u, i) => {
    const label = displayUserLabel(u);
    const name = escapeHtml(label);
    const un = shouldAppendUsername(u, label) ? ` @${escapeHtml(u.username)}` : '';
    const cnt = withCount && u.count != null ? ` · <b>${u.count}</b> 条` : '';
    const when = u.lastMessageAt && u.count == null
      ? ` · ${formatRelativeTime(u.lastMessageAt, now)}`
      : '';
    lines.push(`${rankMedal(i)} ${name}${un}${cnt}${when}${statusBadge(u.status)}`);
    lines.push(`   <code>${escapeHtml(u.userId)}</code>${u.topicId ? ` · T${escapeHtml(u.topicId)}` : ''}`);
  });
  return lines;
}

/** 热力展示统一用运维时区（默认 CST UTC+8） */
export function formatHeatBlock(utcHours) {
  const localHours = shiftHourBuckets(utcHours, OPS_TZ_OFFSET_HOURS);
  const peaks = peakHoursFromBuckets(localHours, 3);
  return [
    `🌡 <b>小时热力</b> <i>CST UTC+${OPS_TZ_OFFSET_HOURS} · 0–23</i>`,
    `<code>${formatHeatBars(localHours)}</code>`,
    `<code>${formatHeatAxis()}</code>`,
    `高峰 ${escapeHtml(formatPeakHours(peaks))}`,
  ];
}

export function formatCompareLine(label, todayVal, ydayVal) {
  const t = Number(todayVal) || 0;
  const y = Number(ydayVal) || 0;
  return `  ${label}  <b>${t}</b>  <i>较昨 ${escapeHtml(formatDelta(t, y))}</i>`;
}

export function buildAdminHomeKeyboard(isOwner = false, pendingCount = null) {
  const pending = pendingCount == null ? '⏳ 待回复' : `⏳ 待回复 · ${pendingCount}`;
  const rows = [
    [{ text: pending, callback_data: 'adm:pending:0' }],
    [
      { text: '🖥 系统', callback_data: 'adm:nav:sysinfo' },
      { text: '📊 今日', callback_data: 'adm:nav:stats' },
      { text: '🔥 活跃', callback_data: 'adm:nav:rank' },
    ],
    [
      { text: '🔍 查找用户', callback_data: 'adm:nav:find' },
      { text: '🔎 备注列表', callback_data: 'adm:nav:notes' },
      { text: '📝 词库', callback_data: 'adm:nav:listwords' },
    ],
    [
      { text: '🧹 清理', callback_data: 'adm:nav:cleanup_ask' },
      { text: '🪪 身份', callback_data: 'adm:nav:whoami' },
      { text: '❓ 帮助', callback_data: 'adm:nav:help' },
    ],
  ];
  if (isOwner) {
    rows.push([{ text: '📡 同步 Bot 菜单', callback_data: 'adm:nav:synccommands' }]);
  }
  return { inline_keyboard: rows };
}

export const PENDING_PAGE_SIZE = 6;

function waitingTime(since, now) {
  const minutes = Math.max(0, Math.floor((now - since) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ''}`;
  return `${Math.floor(hours / 24)} 天${hours % 24 ? ` ${hours % 24} 小时` : ''}`;
}

export function buildPendingPage(groupId, { total, users }, page, now = Date.now()) {
  const group = /^-100([1-9]\d*)$/.exec(String(groupId))?.[1];
  const validId = id => /^[1-9]\d{0,19}$/.test(String(id));
  const pages = Math.max(1, Math.ceil(total / PENDING_PAGE_SIZE));
  const lines = ['⏳ <b>待回复</b>', SEP_LINE];
  const rows = [];
  if (total == null) {
    lines.push('暂时无法加载待回复列表。请稍后刷新。');
  } else if (total === 0) {
    lines.push('✅ 暂无待回复的会话。');
  } else {
    lines.push(`${total} 人 · 第 ${page + 1}/${pages} 页 · 等待最久的排在前面`);
    lines.push('点击姓名跳到首条待回复消息。客服回复送达后，刷新即可移除。');
    for (const user of users) {
      const label = truncateLabel(displayUserLabel(user).replace(/[\r\n]/g, ' '), 16);
      const wait = waitingTime(user.waitingSince, now);
      const text = `${label} · ${wait} · ${user.pendingCount} 条`;
      if (group && validId(user.topicId) && validId(user.firstMessageId)) {
        rows.push([{ text: `💬 ${text}`, url: `https://t.me/c/${group}/${user.topicId}/${user.firstMessageId}` }]);
      } else if (validId(user.userId)) {
        rows.push([{ text: `👤 ${text}`, callback_data: `adm:u:panel:${user.userId}` }]);
      }
    }
  }
  const nav = [];
  if (page > 0) nav.push({ text: '◀ 上一页', callback_data: `adm:pending:${page - 1}` });
  nav.push({ text: '🔄 刷新', callback_data: `adm:pending:${page}` });
  if (page + 1 < pages) nav.push({ text: '下一页 ▶', callback_data: `adm:pending:${page + 1}` });
  rows.push(nav, [{ text: '🏠 菜单', callback_data: 'adm:nav:menu' }]);
  return { text: lines.join('\n'), markup: { inline_keyboard: rows } };
}

export function buildBanConfirmKeyboard(userId) {
  const id = String(userId);
  return {
    inline_keyboard: [[
      { text: '确认封禁', callback_data: `adm:u:banok:${id}` },
      { text: '取消', callback_data: `adm:u:bancancel:${id}` },
    ]],
  };
}

export function buildCloseConfirmKeyboard(userId) {
  const id = String(userId);
  return {
    inline_keyboard: [[
      { text: '确认关闭', callback_data: `adm:u:closeok:${id}` },
      { text: '取消', callback_data: `adm:u:closecancel:${id}` },
    ]],
  };
}

export function buildResetConfirmKeyboard(userId) {
  const id = String(userId);
  return {
    inline_keyboard: [[
      { text: '确认重置', callback_data: `adm:u:resetok:${id}` },
      { text: '取消', callback_data: `adm:u:resetcancel:${id}` },
    ]],
  };
}

export function buildCleanupConfirmKeyboard() {
  return {
    inline_keyboard: [[
      { text: '确认清理', callback_data: 'adm:nav:cleanup_ok' },
      { text: '取消', callback_data: 'adm:nav:cleanup_cancel' },
    ]],
  };
}

// --- 危险操作二次确认文案（worker.js 文本命令与 adm:u:* 回调共用，避免两处漂移） ---

/** 封禁确认卡片正文（userId 已做 HTML 转义，仅作展示） */
export function confirmBanText(userId) {
  return `⚠️ <b>确认封禁用户</b> <code>${escapeHtml(String(userId))}</code>？\n对方将收到通知且无法继续发消息。`;
}

/** 关闭对话确认卡片正文 */
export function confirmCloseText(userId) {
  return `⚠️ <b>确认关闭对话</b> <code>${escapeHtml(String(userId))}</code>？\n将关闭 Forum Topic，用户消息不再接入（可用打开恢复）。`;
}

/** 重置验证确认卡片正文 */
export function confirmResetText(userId) {
  return `⚠️ <b>确认重置验证</b> <code>${escapeHtml(String(userId))}</code>？\n将取消永久信任，用户下次需重新验证。`;
}

/** 清理无效话题确认卡片正文（/cleanup 文本命令与 adm:nav:cleanup_ask 共用） */
export const CLEANUP_CONFIRM_TEXT =
  '🧹 <b>确认清理无效话题？</b>\n将扫描并处理失效 Topic 映射，可能耗时。';

/** 危险操作「取消」回执文案 */
export const DANGER_CANCEL_TEXT = {
  ban: '已取消封禁。',
  close: '已取消关闭对话。',
  reset: '已取消重置验证。',
};

/** 危险操作「取消」回执文案取值（未知操作回退通用文案） */
export function dangerCancelText(action) {
  return DANGER_CANCEL_TEXT[action] || '已取消操作。';
}

/** 看板空数据引导 */
export function formatEmptyActivityHints() {
  return [
    '💡 <b>还没有今日数据？</b>',
    '• 用户私聊 Bot 并通过验证后会出现在排行',
    '• 日切按 <b>中国时间 CST</b>，凌晨后重新累计',
    '• 也可用 <code>/find 姓名</code> 或 <code>/notes 词</code> 定位用户',
  ];
}
