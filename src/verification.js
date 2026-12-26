/**
 * 人机验证模块（纯本地题库 + Turnstile）。
 * 副作用依赖（tgCall/存储/转发钩子）经 createVerificationModule(deps) 注入。
 */
import { VERIFY_COPY } from './verify-copy.js';
import { USER_COPY } from './user-copy.js';
import { escapeHtml, generateVerifyCode } from './utils.js';

// 验证请求速率限制窗口（秒）。文案中的「分钟数」由本常量换算，避免与提示语漂移。
const VERIFY_RATE_WINDOW_SECONDS = 300;

// Turnstile siteverify 调用超时（毫秒）：避免网络悬挂拖住回调等待
const TURNSTILE_VERIFY_TIMEOUT_MS = 10000;

// --- 本地题库 (15条) ---
export const LOCAL_QUESTIONS = [
  {"question": "冰融化后会变成什么？", "correct_answer": "水", "incorrect_answers": ["石头", "木头", "火"]},
  {"question": "正常人有几只眼睛？", "correct_answer": "2", "incorrect_answers": ["1", "3", "4"]},
  {"question": "以下哪个属于水果？", "correct_answer": "香蕉", "incorrect_answers": ["白菜", "猪肉", "大米"]},
  {"question": "1 加 2 等于几？", "correct_answer": "3", "incorrect_answers": ["2", "4", "5"]},
  {"question": "5 减 2 等于几？", "correct_answer": "3", "incorrect_answers": ["1", "2", "4"]},
  {"question": "2 乘以 3 等于几？", "correct_answer": "6", "incorrect_answers": ["4", "5", "7"]},
  {"question": "10 加 5 等于几？", "correct_answer": "15", "incorrect_answers": ["10", "12", "20"]},
  {"question": "8 减 4 等于几？", "correct_answer": "4", "incorrect_answers": ["2", "3", "5"]},
  {"question": "在天上飞的交通工具是什么？", "correct_answer": "飞机", "incorrect_answers": ["汽车", "轮船", "自行车"]},
  {"question": "星期一的后面是星期几？", "correct_answer": "星期二", "incorrect_answers": ["星期日", "星期五", "星期三"]},
  {"question": "鱼通常生活在哪里？", "correct_answer": "水里", "incorrect_answers": ["树上", "土里", "火里"]},
  {"question": "我们用什么器官来听声音？", "correct_answer": "耳朵", "incorrect_answers": ["眼睛", "鼻子", "嘴巴"]},
  {"question": "晴朗的天空通常是什么颜色的？", "correct_answer": "蓝色", "incorrect_answers": ["绿色", "红色", "紫色"]},
  {"question": "太阳从哪个方向升起？", "correct_answer": "东方", "incorrect_answers": ["西方", "南方", "北方"]},
  {"question": "小狗发出的叫声通常是？", "correct_answer": "汪汪", "incorrect_answers": ["喵喵", "咩咩", "呱呱"]}
];

/**
 * 构建问答键盘：选项按钮按列数分组成 inline_keyboard。
 * 发送题目与答错追加提示共用，避免两处构造逻辑漂移。
 * @param {string[]} options - 选项文本列表
 * @param {string} verifyId - 验证挑战 ID
 * @param {number} [columns] - 每行按钮数（默认 2）
 * @returns {{inline_keyboard: Array<Array<{text:string, callback_data:string}>>}}
 */
export function buildQuizKeyboard(options, verifyId, columns = 2) {
  const buttons = (options || []).map((opt, idx) => ({
    text: String(opt),
    callback_data: `verify:${verifyId}:${idx}`,
  }));
  const cols = Math.max(1, Number(columns) || 2);
  const keyboard = [];
  for (let i = 0; i < buttons.length; i += cols) {
    keyboard.push(buttons.slice(i, i + cols));
  }
  return { inline_keyboard: keyboard };
}

/**
 * @param {object} deps
 */
export function createVerificationModule(deps) {
  const {
    config,
    tgCall,
    safeGetJSON,
    ephemeralStore,
    checkRateLimit,
    bumpDailyStat,
    enqueueVerificationReplay,
    runVerificationReplay,
    saveUserProfileSnapshot,
    shuffleArray,
    secureRandomInt,
    secureRandomId,
    logger,
  } = deps;

  /**
   * 调用 Cloudflare Turnstile API 验证 token
   */
  async function verifyTurnstileToken(token, secretKey, remoteIp) {
    const formData = new URLSearchParams();
    formData.append('secret', secretKey);
    formData.append('response', token);
    if (remoteIp) {
      formData.append('remoteip', remoteIp);
    }

    // 给 siteverify 请求加超时，避免网络悬挂拖住回调等待
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TURNSTILE_VERIFY_TIMEOUT_MS);
    try {
      const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formData.toString(),
        signal: controller.signal,
      });
      const result = await resp.json();
      return { success: result.success === true, error: result['error-codes']?.join(', ') };
    } catch (e) {
      if (e?.name === 'AbortError') {
        logger.warn('turnstile_verify_timeout');
        return { success: false, error: 'timeout' };
      }
      logger.error('turnstile_verify_error', e);
      return { success: false, error: e.message };
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendVerificationChallenge(userId, env, pendingMsgId, from = null) {
    if (from) await saveUserProfileSnapshot(env, userId, from);
    // 追踪已写入的 KV 键，用于异常时回滚
    const writtenKeys = [];
    try {
      return await _sendVerificationChallengeInner(userId, env, pendingMsgId, writtenKeys);
    } catch (e) {
      logger.error('verification_challenge_failed', e, { userId });
      // 回滚已写入的部分状态，避免用户卡在无效验证状态
      for (const key of writtenKeys) {
        try { await env.TOPIC_MAP.delete(key); } catch { /* 忽略回滚错误 */ }
      }
      throw e; // 重新抛出，让调用方通知用户
    }
  }

  async function _sendVerificationChallengeInner(userId, env, pendingMsgId, writtenKeys) {
    // 检查是否已有进行中的验证
    const existingChallenge = await env.TOPIC_MAP.get(`user_challenge:${userId}`);
    if (existingChallenge) {
      // 有正在进行的验证：仅将新消息加入待发送队列，避免重复下发题目/触发验证限速
      const chalKey = `chal:${existingChallenge}`;
      const state = await safeGetJSON(env, chalKey, null);

      // KV 可能存在不一致/过期：自愈清理后重新下发
      if (!state || state.userId !== userId) {
        await env.TOPIC_MAP.delete(`user_challenge:${userId}`);
      } else {
        if (pendingMsgId) {
          let pendingIds = [];
          if (Array.isArray(state.pending_ids)) {
            pendingIds = state.pending_ids.slice();
          } else if (state.pending) {
            pendingIds = [state.pending];
          }

          if (!pendingIds.includes(pendingMsgId)) {
            pendingIds.push(pendingMsgId);
            if (pendingIds.length > config.PENDING_MAX_MESSAGES) {
              pendingIds = pendingIds.slice(pendingIds.length - config.PENDING_MAX_MESSAGES);
            }
            state.pending_ids = pendingIds;
            delete state.pending;
            await env.TOPIC_MAP.put(chalKey, JSON.stringify(state), { expirationTtl: config.VERIFY_EXPIRE_SECONDS });
          }
        }
        logger.debug('verification_duplicate_skipped', { userId, verifyId: existingChallenge, hasPending: !!pendingMsgId });
        return true;
      }
    }

    // 验证请求速率限制：仅在需要创建新挑战时检查
    const verifyLimit = await checkRateLimit(userId, env, 'verify', config.RATE_LIMIT_VERIFY, VERIFY_RATE_WINDOW_SECONDS);
    if (!verifyLimit.allowed) {
      await tgCall(env, "sendMessage", {
        chat_id: userId,
        text: VERIFY_COPY.verifyRateLimited(VERIFY_RATE_WINDOW_SECONDS / 60)
      });
      return false;
    }

    // PR #12: 检查是否配置了 Turnstile
    const hasTurnstile = !!(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY && env.VERIFICATION_PAGE_URL);

    if (hasTurnstile) {
      await sendTurnstileChallenge(userId, env, pendingMsgId, writtenKeys);
    } else {
      await sendLocalQuizChallenge(userId, env, pendingMsgId, writtenKeys);
    }
    return true;
  }

  /**
   * Turnstile 验证路径 — 发送验证按钮链接
   */
  async function sendTurnstileChallenge(userId, env, pendingMsgId, writtenKeys) {
    const verifyCode = generateVerifyCode();
    const verifyUrl = `${env.VERIFICATION_PAGE_URL}/verify?code=${verifyCode}&uid=${userId}`;

    // 存储验证 code
    await env.TOPIC_MAP.put(`turnstile_code:${verifyCode}`, String(userId), { expirationTtl: config.TURNSTILE_VERIFY_TTL });
    writtenKeys.push(`turnstile_code:${verifyCode}`);

    // 存储待转发消息
    if (pendingMsgId) {
      const pendingKey = `pending_turnstile:${userId}`;
      let pendingIds = [];
      try {
        const raw = await env.TOPIC_MAP.get(pendingKey);
        if (raw) pendingIds = JSON.parse(raw);
      } catch { /* 忽略 */ }
      if (!Array.isArray(pendingIds)) pendingIds = [];
      if (!pendingIds.includes(pendingMsgId)) {
        pendingIds.push(pendingMsgId);
        if (pendingIds.length > config.PENDING_MAX_MESSAGES) {
          pendingIds = pendingIds.slice(pendingIds.length - config.PENDING_MAX_MESSAGES);
        }
        await env.TOPIC_MAP.put(pendingKey, JSON.stringify(pendingIds), { expirationTtl: config.TURNSTILE_VERIFY_TTL });
        writtenKeys.push(pendingKey);
      }
    }

    // 标记用户正在验证中
    await env.TOPIC_MAP.put(`user_challenge:${userId}`, `turnstile:${verifyCode}`, { expirationTtl: config.TURNSTILE_VERIFY_TTL });
    writtenKeys.push(`user_challenge:${userId}`);

    logger.info('turnstile_verification_sent', { userId, verifyCode });

    // 发送验证按钮
    const verifyMsg = await tgCall(env, "sendMessage", {
      chat_id: userId,
      text: VERIFY_COPY.turnstileChallenge,
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [[
          { text: VERIFY_COPY.buttonTurnstile, url: verifyUrl }
        ]]
      }
    });

    // 发送失败时抛出异常，触发外层回滚（清理已写入的 turnstile_code、pending_turnstile、user_challenge）
    if (!verifyMsg.ok) {
      throw new Error(`Turnstile 验证消息发送失败: ${verifyMsg.description || '未知错误'}`);
    }

    // 存储验证消息 ID（验证成功后删除）
    if (verifyMsg.result?.message_id) {
      await env.TOPIC_MAP.put(`turnstile_msg:${verifyCode}`, String(verifyMsg.result.message_id), { expirationTtl: config.TURNSTILE_VERIFY_TTL });
      writtenKeys.push(`turnstile_msg:${verifyCode}`);
    }
  }

  /**
   * 本地题库验证路径 — 发送选择题
   */
  async function sendLocalQuizChallenge(userId, env, pendingMsgId, writtenKeys) {
    const q = LOCAL_QUESTIONS[secureRandomInt(0, LOCAL_QUESTIONS.length)];
    const challenge = {
      question: q.question,
      correct: q.correct_answer,
      options: shuffleArray([...q.incorrect_answers, q.correct_answer])
    };

    const verifyId = secureRandomId(config.VERIFY_ID_LENGTH);
    const answerIndex = challenge.options.indexOf(challenge.correct);

    const state = {
      answerIndex: answerIndex,
      options: challenge.options,
      pending_ids: pendingMsgId ? [pendingMsgId] : [],
      userId: userId
    };

    await env.TOPIC_MAP.put(`chal:${verifyId}`, JSON.stringify(state), { expirationTtl: config.VERIFY_EXPIRE_SECONDS });
    writtenKeys.push(`chal:${verifyId}`);
    await env.TOPIC_MAP.put(`user_challenge:${userId}`, verifyId, { expirationTtl: config.VERIFY_EXPIRE_SECONDS });
    writtenKeys.push(`user_challenge:${userId}`);

    logger.info('verification_sent', {
      userId,
      verifyId,
      pendingCount: state.pending_ids.length
    });

    const keyboard = buildQuizKeyboard(challenge.options, verifyId, config.BUTTON_COLUMNS);

    // 发送验证题目
    const quizMsg = await tgCall(env, "sendMessage", {
      chat_id: userId,
      // 有效期分钟数按 VERIFY_EXPIRE_SECONDS 换算注入，避免文案与配置漂移
      text: VERIFY_COPY.quizChallenge(escapeHtml(challenge.question), config.VERIFY_EXPIRE_SECONDS / 60),
      parse_mode: "HTML",
      reply_markup: keyboard
    });

    // 发送失败时抛出异常，触发外层回滚（清理已写入的 chal、user_challenge）
    if (!quizMsg.ok) {
      throw new Error(`本地题库验证消息发送失败: ${quizMsg.description || '未知错误'}`);
    }
  }

  async function handleCallbackQuery(query, env, ctx) {
    try {
      const data = query.data;
      if (!data.startsWith("verify:")) return;

      const parts = data.split(":");
      if (parts.length !== 3) return;

      const verifyId = parts[1];
      const selectedIndex = parseInt(parts[2], 10);
      const userId = query.from.id;

      const stateStr = await env.TOPIC_MAP.get(`chal:${verifyId}`);
      if (!stateStr) {
        await tgCall(env, "answerCallbackQuery", {
          callback_query_id: query.id,
          text: VERIFY_COPY.expired,
          show_alert: true
        });
        return;
      }

      let state;
      try {
        state = JSON.parse(stateStr);
      } catch(e) {
        await tgCall(env, "answerCallbackQuery", {
          callback_query_id: query.id,
          text: VERIFY_COPY.dataError,
          show_alert: true
        });
        return;
      }

      // 验证用户ID匹配
      if (state.userId && state.userId !== userId) {
        await tgCall(env, "answerCallbackQuery", {
          callback_query_id: query.id,
          text: VERIFY_COPY.invalidUser,
          show_alert: true
        });
        return;
      }

      // 验证索引有效性
      if (isNaN(selectedIndex) || selectedIndex < 0 || selectedIndex >= state.options.length) {
        await tgCall(env, "answerCallbackQuery", {
          callback_query_id: query.id,
          text: VERIFY_COPY.invalidOption,
          show_alert: true
        });
        return;
      }

      if (selectedIndex === state.answerIndex) {
        const pendingIds = state.pending_ids ?? (state.pending ? [state.pending] : []);
        // 30天有效期
        await ephemeralStore(env).setVerification(userId, {
          ttl: config.VERIFIED_EXPIRE_SECONDS,
          verifiedAt: Date.now(),
        });
        await env.TOPIC_MAP.delete(`needs_verify:${userId}`);
        const pending = await preparePendingMessages(userId, pendingIds, env);

        // 清理所有相关挑战
        await env.TOPIC_MAP.delete(`chal:${verifyId}`);
        await env.TOPIC_MAP.delete(`user_challenge:${userId}`);

        await tgCall(env, "answerCallbackQuery", {
          callback_query_id: query.id,
          text: VERIFY_COPY.successToast
        });

        logger.info('verification_passed', {
          userId,
          verifyId,
        });
        await bumpDailyStat(env, 'verifies', 1).catch(error => logger.warn('verification_stat_failed', { error: error?.message }));

        const hasPending = pending.length > 0;
        await tgCall(env, "editMessageText", {
          chat_id: userId,
          message_id: query.message.message_id,
          text: hasPending ? VERIFY_COPY.successBodyWithPending : VERIFY_COPY.successBody,
          parse_mode: "HTML",
          // 清空答题按钮，避免验证通过后残留可点击的选项（再点只会提示「已过期」）
          reply_markup: { inline_keyboard: [] }
        });

        if (hasPending) {
          const replay = forwardPendingMessages(userId, pending, env);
          if (ctx?.waitUntil) ctx.waitUntil(replay.catch(error => logger.error('verification_replay_failed', error, { userId })));
          else await replay;
        }
      } else {
        logger.info('verification_failed', {
          userId,
          verifyId,
        });

        await tgCall(env, "answerCallbackQuery", {
          callback_query_id: query.id,
          text: VERIFY_COPY.wrongAnswer,
          show_alert: true
        });
        // 在题目消息上追加提示，避免用户不知道还能继续选
        // 幂等判断：以提示常量本身为唯一来源，避免文案改动后重复追加
        try {
          const prev = String(query.message?.text || '');
          const hint = VERIFY_COPY.wrongAnswerHint.trim();
          if (prev && !prev.includes(hint) && query.message?.message_id) {
            const keyboard = buildQuizKeyboard(state.options, verifyId, config.BUTTON_COLUMNS);
            await tgCall(env, 'editMessageText', {
              chat_id: userId,
              message_id: query.message.message_id,
              text: `${prev}${VERIFY_COPY.wrongAnswerHint}`,
              parse_mode: 'HTML',
              reply_markup: keyboard,
            });
          }
        } catch { /* 编辑失败不影响 toast */ }
      }
    } catch (e) {
      logger.error('callback_query_error', e, {
        userId: query.from?.id,
      });
      await tgCall(env, "answerCallbackQuery", {
        callback_query_id: query.id,
        text: VERIFY_COPY.systemError,
        show_alert: true
      });
    }
  }

  async function preparePendingMessages(userId, pendingIds, env) {
    const limited = [...new Set((Array.isArray(pendingIds) ? pendingIds : [])
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0))]
      .slice(-config.PENDING_MAX_MESSAGES)
      .sort((left, right) => left - right);
    const prepared = [];
    for (const pendingId of limited) {
      if (await env.TOPIC_MAP.get(`forwarded:${userId}:${pendingId}`)) continue;
      const key = await enqueueVerificationReplay(env, userId, pendingId);
      if (key) prepared.push(key);
    }
    return prepared;
  }

  async function forwardPendingMessages(userId, pending, env) {
    let forwardedCount = 0;
    let failedCount = 0;
    let unknownCount = 0;
    for (const key of pending) {
      try {
        const result = await runVerificationReplay(env, key);
        if (result.status === 'delivered' && !result.duplicate) forwardedCount++;
        if (result.status === 'failed') failedCount++;
        if (result.status === 'unknown') unknownCount++;
      } catch (error) {
        logger.error('pending_message_forward_failed', error, { userId });
        unknownCount++;
      }
    }
    if (forwardedCount) {
      await tgCall(env, 'sendMessage', {
        chat_id: Number(userId),
        text: USER_COPY.pendingDelivered(forwardedCount),
        parse_mode: 'HTML',
      });
    }
    if (failedCount) {
      await tgCall(env, 'sendMessage', { chat_id: Number(userId), text: VERIFY_COPY.pendingSendFailed });
    }
    if (unknownCount) {
      await tgCall(env, 'sendMessage', { chat_id: Number(userId), text: VERIFY_COPY.pendingDeliveryUnconfirmed });
    }
  }

  return {
    verifyTurnstileToken,
    sendVerificationChallenge,
    handleCallbackQuery,
    preparePendingMessages,
    forwardPendingMessages,
  };
}
