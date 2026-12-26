/**
 * 管理动作命令：用户状态操作（封禁/静音/信任等）、词库管理、批量清理。
 * 全部为 env 直操作编排，副作用依赖经 createAdminActions(deps) 注入。
 * 词库共享逻辑来自 ./blocked-words.js。
 */
import {
  BLOCKED_WORDS,
  getBlockedWords,
  readKvBlockedWords,
  invalidateBlockedWordsCache,
} from './blocked-words.js';
import { createTopicBinding, resolveTopicRecord } from './topic-binding.js';
import { ADMIN_COPY, USER_COPY } from './user-copy.js';
import {
  parseSpamKeywords,
  withMessageThreadId,
  isPlaceholderTopicTitle,
  formatUserName,
  commandArgument,
  noticeKey,
} from './utils.js';

/**
 * @param {object} deps
 */
export function createAdminActions(deps) {
  const {
    tgCall,
    safeGetJSON,
    escapeHtml,
    SEP_LINE,
    formatUserStatusChips,
    formatTimeBoth,
    buildUserActionKeyboard,
    createD1Storage,
    setPersistentTrust,
    getVerificationState,
    resolveUserFromForTopic,
    buildTopicTitle,
    bumpDailyStat,
    probeForumThread,
    config,
    logger,
  } = deps;

  // 面板是诊断视图，单项存储读取失败时仍应尽量返回可用状态。
  const readSafely = (work, fallback) => (
    Promise.resolve().then(work).catch(() => fallback)
  );

  // 封禁/静音提醒节流 TTL：与 worker.js HOURLY_NOTICE_TTL_SECONDS 同口径（每小时最多提醒一次）
  const HOURLY_NOTICE_TTL_SECONDS = 3600;

  async function panel(env, threadId, userId) {
    const [resolvedFrom, ban, mutedKv, rec, note, d1User, verification] = await Promise.all([
      readSafely(
        async () => (await resolveUserFromForTopic(env, userId, null)) || {},
        {},
      ),
      readSafely(() => env.TOPIC_MAP.get(`banned:${userId}`), null),
      readSafely(() => env.TOPIC_MAP.get(`muted:${userId}`), null),
      readSafely(() => safeGetJSON(env, `user:${userId}`, null), null),
      readSafely(() => env.TOPIC_MAP.get(`note:${userId}`), null),
      readSafely(
        () => env.TG_BOT_DB
          ? createD1Storage(env.TG_BOT_DB).getUser(userId)
          : null,
        null,
      ),
      readSafely(
        () => env.TG_BOT_DB ? null : getVerificationState(env, userId),
        null,
      ),
    ]);
    const from = resolvedFrom;
    const topic = resolveTopicRecord(d1User, rec);
    const banned = Boolean(ban) || d1User?.status === 'banned';
    const muted = Boolean(mutedKv) || Boolean(d1User?.isMuted);
    const closed = Boolean(topic?.closed);
    const name = escapeHtml(formatUserName(from));
    const un = from.username ? `@${escapeHtml(from.username)}` : '无用户名';
    let lastMsgLine = '最近消息: 无';
    if (d1User?.lastMessageAt) lastMsgLine = `最近消息: ${formatTimeBoth(d1User.lastMessageAt)}`;
    const d1Status = d1User?.status || null;
    const trusted = d1User?.trustLevel === 'trusted'
      || verification?.type === 'trusted'
      || verification?.type === 'legacy_trusted';
    const text = [
      '🎛 <b>用户面板</b>',
      SEP_LINE,
      `👤 ${name} · ${un}`,
      `UID <code>${userId}</code>`,
      topic?.title ? `话题: ${escapeHtml(String(topic.title))}` : '',
      `状态  ${formatUserStatusChips({ banned, muted, closed })}`,
      d1Status ? `D1: <code>${escapeHtml(d1Status)}</code>` : '',
      lastMsgLine,
      note
        ? `📝 ${escapeHtml(String(note).slice(0, 80))}${String(note).length > 80 ? '…' : ''}`
        : '📝 无备注 · <code>/note 内容</code> 添加',
      '',
      '👇 点按钮操作',
      '<i>封禁 / 关闭 / 重置需二次确认</i>',
    ].filter(Boolean).join('\n');
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text,
      parse_mode: 'HTML',
      reply_markup: buildUserActionKeyboard(userId, {
        banned,
        muted,
        closed,
        trusted,
      }),
    });
  }

  async function mute(env, threadId, userId) {
    await env.TOPIC_MAP.put(`muted:${userId}`, '1');
    if (env.TG_BOT_DB) {
      try { await createD1Storage(env.TG_BOT_DB).updateUserState(userId, { isMuted: true }); } catch { /* ignore */ }
    }
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.mutedInGroup,
      parse_mode: 'HTML',
    });
    await tgCall(env, 'sendMessage', {
      chat_id: userId,
      text: USER_COPY.muteUserNotify,
    });
  }

  async function unmute(env, threadId, userId) {
    if (!await clearRestriction(env, threadId, userId, 'muted', noticeKey.mute(userId))) return;
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.unmutedInGroup,
      parse_mode: 'HTML',
    });
    await tgCall(env, 'sendMessage', {
      chat_id: userId,
      text: USER_COPY.unmuteUserNotify,
    });
  }

  async function note(env, threadId, userId, text) {
    const content = commandArgument(text, 'note');
    if (!content) {
      const existing = await env.TOPIC_MAP.get(`note:${userId}`);
      await tgCall(env, 'sendMessage', {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: existing
          ? ADMIN_COPY.noteView(existing)
          : ADMIN_COPY.noteEmpty,
        parse_mode: 'HTML',
      });
      return;
    }
    if (content.toLowerCase() === 'clear' || content === '-' || content === '清除') {
      await env.TOPIC_MAP.delete(`note:${userId}`);
      await tgCall(env, 'sendMessage', {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: ADMIN_COPY.noteCleared,
      });
      return;
    }
    await env.TOPIC_MAP.put(`note:${userId}`, content.slice(0, 500), { expirationTtl: 365 * 86400 });
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.noteSaved(content.slice(0, 500)),
      parse_mode: 'HTML',
    });
  }

  async function addWord(env, threadId, text, senderId) {
    const word = commandArgument(text, 'addword');
    if (!word) {
      await tgCall(env, "sendMessage", {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: ADMIN_COPY.wordUsageAdd,
        parse_mode: "HTML",
      });
      return;
    }
    if (word.length > config.WORD_MAX_LENGTH) {
      await tgCall(env, "sendMessage", {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: `⚠️ 词过长（最多 ${config.WORD_MAX_LENGTH} 字），请缩短后重试。`,
        parse_mode: "HTML",
      });
      return;
    }
    let kvWords = await readKvBlockedWords(env);

    // 检查是否已存在（合并硬编码一起判断）
    const allWords = [...new Set([...BLOCKED_WORDS, ...kvWords])];
    if (allWords.map(w => w.toLowerCase()).includes(word.toLowerCase())) {
      await tgCall(env, "sendMessage", {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: ADMIN_COPY.wordExists(word),
        parse_mode: "HTML",
      });
      return;
    }

    kvWords.push(word);
    await env.TOPIC_MAP.put("blocked_words_kv", JSON.stringify(kvWords));
    invalidateBlockedWordsCache();
    logger.info('blocked_word_added', { word, by: senderId });
    await tgCall(env, "sendMessage", {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.wordAdded(word, kvWords.length),
      parse_mode: "HTML",
    });
  }

  async function delWord(env, threadId, text, senderId) {
    const word = commandArgument(text, 'delword');
    if (!word) {
      await tgCall(env, "sendMessage", {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: ADMIN_COPY.wordUsageDel,
        parse_mode: "HTML",
      });
      return;
    }

    // 检查是否为硬编码词
    if (BLOCKED_WORDS.map(w => w.toLowerCase()).includes(word.toLowerCase())) {
      await tgCall(env, "sendMessage", {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: ADMIN_COPY.wordHardcoded(word),
        parse_mode: "HTML",
      });
      return;
    }

    let kvWords = await readKvBlockedWords(env);

    const before = kvWords.length;
    kvWords = kvWords.filter(w => w.toLowerCase() !== word.toLowerCase());

    if (kvWords.length === before) {
      await tgCall(env, "sendMessage", {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: ADMIN_COPY.wordMissing(word),
        parse_mode: "HTML",
      });
      return;
    }

    await env.TOPIC_MAP.put("blocked_words_kv", JSON.stringify(kvWords));
    invalidateBlockedWordsCache();
    logger.info('blocked_word_removed', { word, by: senderId });
    await tgCall(env, "sendMessage", {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.wordDeleted(word, kvWords.length),
      parse_mode: "HTML",
    });
  }

  async function listWords(env, threadId) {
    const allWords = await getBlockedWords(env, true, logger); // 强制刷新
    const kvWords = await readKvBlockedWords(env);

    const hardcoded = BLOCKED_WORDS;
    const dynamic = kvWords.filter(w => !BLOCKED_WORDS.map(h => h.toLowerCase()).includes(w.toLowerCase()));
    // SPAM_KEYWORDS 是独立的垃圾检测词库（环境变量），不进入 blocked_words_kv
    const spamKeywords = parseSpamKeywords((env.SPAM_KEYWORDS || '').toString());

    const blockedTotal = allWords.length;
    const lines = [
      '📝 <b>内容过滤词库</b>',
      '',
      `<b>一、屏蔽词</b>（命中后拦截并提示用户，共 ${blockedTotal} 个）`,
      '',
      `🔧 <b>硬编码词</b> (${hardcoded.length} 个，修改需改代码):`,
      hardcoded.length > 0 ? hardcoded.map(w => `  • ${escapeHtml(w)}`).join('\n') : '  (无)',
      '',
      `💾 <b>动态词</b> (${dynamic.length} 个，可用 /addword /delword):`,
      dynamic.length > 0 ? dynamic.map(w => `  • ${escapeHtml(w)}`).join('\n') : '  (无)',
      '',
      `<b>二、垃圾关键词 SPAM_KEYWORDS</b>（环境变量，共 ${spamKeywords.length} 个）`,
      spamKeywords.length > 0
        ? spamKeywords.map(w => `  • ${escapeHtml(w)}`).join('\n')
        : '  (未配置；在 Cloudflare Variables 中设置 SPAM_KEYWORDS)',
      '',
      '<i>说明：/addword 只写入动态屏蔽词，不会改 SPAM_KEYWORDS。</i>',
    ];

    await tgCall(env, "sendMessage", {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: lines.join('\n'),
      parse_mode: "HTML",
    });
  }

  const topicBinding = createTopicBinding({ safeGetJSON, logger });

  async function changeTopicStatus(env, threadId, userId, closed) {
    const record = await topicBinding.read(env, userId);
    if (record?.thread_id !== Number(threadId)) return;
    const result = await tgCall(env, closed ? 'closeForumTopic' : 'reopenForumTopic', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
    });
    if (!result.ok) return;
    if (!await topicBinding.setClosed(env, userId, threadId, closed)) return;
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: closed ? ADMIN_COPY.conversationClosedInGroup : ADMIN_COPY.conversationOpenedInGroup,
      parse_mode: 'HTML',
    });
  }

  const close = (env, threadId, userId) => changeTopicStatus(env, threadId, userId, true);
  const open = (env, threadId, userId) => changeTopicStatus(env, threadId, userId, false);

  async function reset(env, threadId, userId) {
    await setPersistentTrust(env, userId, 'normal');
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.verificationReset,
      parse_mode: 'HTML',
    });
  }

  async function trust(env, threadId, userId) {
    await setPersistentTrust(env, userId, 'trusted');
    await env.TOPIC_MAP.delete(`needs_verify:${userId}`);
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.trusted,
      parse_mode: 'HTML',
    });
  }

  async function ban(env, threadId, userId) {
    await env.TOPIC_MAP.put(`banned:${userId}`, "1");
    if (env.TG_BOT_DB) {
      try {
        await createD1Storage(env.TG_BOT_DB).updateUserState(userId, { status: 'banned' });
      } catch (e) {
        logger.warn('ban_d1_update_failed', { userId, error: e?.message });
      }
    }
    await bumpDailyStat(env, 'bans', 1);
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.bannedInGroup,
      parse_mode: 'HTML',
    });
    // 主动告知用户已被封禁，避免对方不知情仍持续发消息
    const notify = await tgCall(env, 'sendMessage', {
      chat_id: userId,
      text: USER_COPY.banUserNotify,
    });
    if (!notify?.ok) {
      logger.warn('ban_user_notify_failed', {
        userId,
        description: notify?.description,
      });
      await tgCall(env, 'sendMessage', {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: threadId,
        text: ADMIN_COPY.banNotifyFailed(notify?.description || 'unknown'),
        parse_mode: 'HTML',
      });
    } else {
      await env.TOPIC_MAP.put(noticeKey.ban(userId), '1', { expirationTtl: HOURLY_NOTICE_TTL_SECONDS });
    }
  }

  async function clearRestriction(env, threadId, userId, kind, notice) {
    try {
      if (env.TG_BOT_DB) {
        const storage = createD1Storage(env.TG_BOT_DB);
        if (kind === 'banned') {
          const user = await storage.getUser(userId);
          const status = user?.topicState === 'closed' || user?.status === 'closed' ? 'closed' : 'active';
          await storage.updateUserState(userId, { status });
        } else {
          await storage.updateUserState(userId, { isMuted: false });
        }
      }
      await env.TOPIC_MAP.delete(`${kind}:${userId}`);
      await env.TOPIC_MAP.delete(notice);
      return true;
    } catch (error) {
      logger.error('admin_restriction_clear_failed', error, { userId, kind });
      await tgCall(env, 'sendMessage', {
        chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: ADMIN_COPY.actionFailed,
      });
      return false;
    }
  }

  async function unban(env, threadId, userId) {
    if (!await clearRestriction(env, threadId, userId, 'banned', noticeKey.ban(userId))) return;
    await tgCall(env, 'sendMessage', {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: ADMIN_COPY.unbannedInGroup,
      parse_mode: 'HTML',
    });
    const notify = await tgCall(env, 'sendMessage', {
      chat_id: userId,
      text: USER_COPY.unbanUserNotify,
    });
    if (!notify?.ok) {
      logger.warn('unban_user_notify_failed', {
        userId,
        description: notify?.description,
      });
    }
  }

  async function info(env, threadId, userId) {
    const userKey = `user:${userId}`;
    let userRec = await safeGetJSON(env, userKey, null);
    const [verifyStatus, banStatus, mutedKv, note, d1User, from] = await Promise.all([
      getVerificationState(env, userId),
      env.TOPIC_MAP.get(`banned:${userId}`),
      env.TOPIC_MAP.get(`muted:${userId}`),
      env.TOPIC_MAP.get(`note:${userId}`),
      readSafely(
        () => env.TG_BOT_DB ? createD1Storage(env.TG_BOT_DB).getUser(userId) : null,
        null,
      ),
      resolveUserFromForTopic(env, userId, null),
    ]);
    const topic = resolveTopicRecord(d1User, userRec);
    const banned = Boolean(banStatus) || d1User?.status === 'banned';
    const muted = Boolean(mutedKv) || Boolean(d1User?.isMuted);
    const closed = Boolean(topic?.closed);

    // 补全资料并尽量修复历史「User」占位话题名
    const resolvedTitle = buildTopicTitle(from);
    let topicTitleValue = topic?.title ?? null;
    if (
      topic?.thread_id
      && topicTitleValue
      && resolvedTitle
      && resolvedTitle !== 'User'
      && isPlaceholderTopicTitle(topicTitleValue)
    ) {
      try {
        const edit = await tgCall(env, 'editForumTopic', {
          chat_id: env.SUPERGROUP_ID,
          message_thread_id: topic.thread_id,
          name: resolvedTitle,
        });
        if (edit?.ok) {
          topicTitleValue = resolvedTitle;
          userRec = {
            ...(userRec || {}),
            thread_id: topic.thread_id,
            title: resolvedTitle,
            closed,
          };
          await env.TOPIC_MAP.put(userKey, JSON.stringify(userRec));
        }
      } catch (e) {
        logger.warn('info_topic_title_repair_failed', { userId, error: e?.message });
      }
    }

    const displayName = escapeHtml(formatUserName(from));
    const usernameText = from.username
      ? `@${escapeHtml(from.username)}`
      : '无';
    // t.me/username 在群内可点；tg://user?id= 在部分客户端对“群外用户”不可点
    const openLink = from.username
      ? `<a href="https://t.me/${escapeHtml(from.username)}">打开主页 @${escapeHtml(from.username)}</a>`
      : `<a href="tg://user?id=${userId}">打开用户资料</a>`;
    const topicTitle = escapeHtml(topicTitleValue || resolvedTitle || '未知');
    const trusted = verifyStatus?.type === 'trusted' || verifyStatus?.type === 'legacy_trusted';
    const verifyText = verifyStatus
      ? (trusted ? '🌟 永久信任' : '✅ 已验证')
      : '❌ 未验证';
    const banText = banned ? '🚫 已封禁' : '✅ 正常';
    const lastMsgAt = d1User?.lastMessageAt ?? null;
    const d1Status = d1User?.status ?? null;

    const lines = [
      '👤 <b>用户信息</b>',
      `姓名: ${displayName}`,
      `用户名: ${usernameText}`,
      `UID: <code>${userId}</code>`,
      `Topic ID: <code>${threadId}</code>`,
      `话题标题: ${topicTitle}`,
      `验证: ${verifyText}`,
      `封禁: ${banText} · 静音: ${muted ? '🔇 是' : '否'} · 会话关闭: ${closed ? '是' : '否'}`,
      d1Status ? `D1 状态: <code>${escapeHtml(d1Status)}</code>` : '',
      `最近消息: ${formatTimeBoth(lastMsgAt)}`,
      note ? `备注: ${escapeHtml(note)}` : '备注: 无（/note 内容）',
      `链接: ${openLink}`,
      from.username
        ? ''
        : '<i>无公开用户名时部分客户端无法点击 tg 链接</i>',
    ].filter(Boolean).join('\n');

    await tgCall(env, "sendMessage", {
      chat_id: env.SUPERGROUP_ID,
      message_thread_id: threadId,
      text: lines,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: buildUserActionKeyboard(userId, {
        banned,
        muted,
        closed,
        trusted,
      }),
    });
  }

  /**
   * 批量清理命令处理函数（优化并发性能）
   *
   * 功能说明：
   * 1. 检查所有用户的话题记录
   * 2. 找出话题ID已不存在（被删除）的用户
   * 3. 删除这些用户的KV存储记录和验证状态
   * 4. 让他们下次发消息时重新验证并创建新话题
   *
   * 使用场景：
   * - 管理员手动删除了多个用户话题后
   * - 需要批量重置这些用户的状态
   *
   * @param {number} threadId - 当前话题ID（通常在General话题中调用）
   * @param {object} env - 环境变量对象
   */
  async function cleanup(threadId, env) {
    const lockKey = "cleanup:lock";
    const locked = await env.TOPIC_MAP.get(lockKey);
    if (locked) {
      await tgCall(env, "sendMessage", withMessageThreadId({
        chat_id: env.SUPERGROUP_ID,
        text: ADMIN_COPY.cleanupBusy,
        parse_mode: "HTML"
      }, threadId));
      return;
    }

    await env.TOPIC_MAP.put(lockKey, "1", { expirationTtl: config.CLEANUP_LOCK_TTL_SECONDS });

    // 发送处理中的消息
    await tgCall(env, "sendMessage", withMessageThreadId({
      chat_id: env.SUPERGROUP_ID,
      text: ADMIN_COPY.cleanupScanning,
      parse_mode: "HTML"
    }, threadId));

    let cleanedCount = 0;
    let errorCount = 0;
    const cleanedUsers = [];
    let scannedCount = 0;

    try {
      const storage = createD1Storage(env.TG_BOT_DB);
      for await (const batch of topicBinding.listForCleanup(env, config.CLEANUP_BATCH_SIZE)) {
        if (scannedCount) await new Promise(resolve => setTimeout(resolve, 600));
        scannedCount += batch.length;
        const results = await Promise.allSettled(batch.map(async userId => {
          const rec = await topicBinding.read(env, userId);
          if (!rec) return null;
          const threadId = rec.thread_id;
          const probe = await probeForumThread(env, threadId, {
            userId,
            reason: 'cleanup_check',
            doubleCheckOnMissingThreadId: false,
          });
          if (!['redirected', 'missing'].includes(probe.status)) {
            if (probe.status !== 'ok') {
              logger.warn('cleanup_probe_not_confirmed', { userId, threadId, status: probe.status });
            }
            return null;
          }
          if (!await storage.clearTopic(userId, threadId)) return null;
          await setPersistentTrust(env, userId, 'normal');
          await env.TOPIC_MAP.delete(`user:${userId}`);
          await env.TOPIC_MAP.delete(`thread:${threadId}`);
          return { userId, threadId, title: rec.title || '未知' };
        }));

        for (const result of results) {
          if (result.status === 'fulfilled' && result.value) {
            cleanedCount++;
            cleanedUsers.push(result.value);
            logger.info('cleanup_user', { userId: result.value.userId, threadId: result.value.threadId });
          } else if (result.status === 'rejected') {
            errorCount++;
            logger.error('cleanup_batch_error', result.reason);
          }
        }
      }

      // 生成并发送清理报告（文案与转义统一收敛到 ADMIN_COPY.cleanupReport）
      const reportText = ADMIN_COPY.cleanupReport({
        scannedCount,
        cleanedCount,
        errorCount,
        cleanedUsers,
        maxDisplay: config.MAX_CLEANUP_DISPLAY,
      });

      logger.info('cleanup_completed', {
        cleanedCount,
        errorCount,
        totalUsers: scannedCount
      });

      await tgCall(env, "sendMessage", withMessageThreadId({
        chat_id: env.SUPERGROUP_ID,
        text: reportText,
        parse_mode: "HTML"
      }, threadId));

    } catch (e) {
      logger.error('cleanup_failed', e, { threadId });
      await tgCall(env, "sendMessage", withMessageThreadId({
        chat_id: env.SUPERGROUP_ID,
        text: ADMIN_COPY.cleanupFailed(e?.message || String(e)),
        parse_mode: "HTML"
      }, threadId));
    } finally {
      await env.TOPIC_MAP.delete(lockKey);
    }
  }

  return {
    panel,
    info,
    note,
    mute,
    unmute,
    close,
    open,
    ban,
    unban,
    trust,
    reset,
    addWord,
    delWord,
    listWords,
    cleanup,
  };
}
