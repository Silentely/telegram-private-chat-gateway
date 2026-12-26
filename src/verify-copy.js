/**
 * 用户侧人机验证文案（统一口径，纯常量）
 */

export const VERIFY_COPY = {
  /** Turnstile 私聊提示 */
  turnstileChallenge:
    '🛡 <b>人机验证</b>\n\n请点击下方按钮完成验证。验证通过后，系统会投递暂存的消息。\n等待期间可继续使用这张验证卡。',

  pendingLimit(max) {
    return `\n仅暂存最近 ${max} 条消息，更多内容请在验证后发送。`;
  },

  /** 本地题库提示（expireMinutes 由调用方按 VERIFY_EXPIRE_SECONDS 换算注入，防文案与配置漂移） */
  quizChallenge(question, expireMinutes) {
    const minutes = Math.max(1, Math.round(Number(expireMinutes) || 0));
    return `🛡 <b>人机验证</b>\n\n${question}\n\n请点击下方按钮作答（约 ${minutes} 分钟内有效）；答对后会处理暂存的消息。`;
  },

  buttonTurnstile: '🔐 点击验证',
  resumeChallenge: '请使用上方的验证卡。验证通过后，机器人会处理暂存的消息。',
  startVerified: '您已通过验证。直接发送消息即可联系管理员。',

  /** 验证请求触发速率限制（minutes 由调用方按窗口秒数换算，保持口径一致） */
  verifyRateLimited(minutes) {
    return `⚠️ 验证请求过于频繁，请约 ${minutes} 分钟后再试。`;
  },

  /** callback toast / alert */
  expired: '❌ 验证已过期，请重新发一条消息',
  dataError: '❌ 验证数据异常，请重新发消息',
  invalidUser: '❌ 验证无效，请重新发消息',
  invalidOption: '❌ 无效选项',
  wrongAnswer: '❌ 回答错误，请再试一次',
  successToast: '✅ 验证通过',
  systemError: '⚠️ 系统繁忙，请稍后重试。',
  pendingQueued(count) {
    return `⏳ 还有 <b>${count}</b> 条消息已排队，系统会自动重试，请勿重复发送。`;
  },
  /** 验证通过后自动送达失败（用户需重发） */
  pendingSendFailed: '⚠️ 自动送达失败，请重新发送未送达的消息。',
  pendingDeliveryUnconfirmed: '⚠️ 暂时无法确认消息是否送达。请等待回复，避免重复发送。',

  /** 编辑/私聊成功正文 */
  successBody:
    '✅ <b>验证成功</b>\n\n您现在可以正常对话了。直接发消息即可联系管理员。',
  successBodyWithPending:
    '✅ <b>验证成功</b>\n\n刚才的消息已排队，投递结果会在这里通知您。请勿重复发送。',

  /** 答错时在题目下追加的提示（编辑消息用） */
  wrongAnswerHint: '\n\n⚠️ 回答不正确，请再选一次。链接未过期前可继续尝试。',

  /** 验证页缺参/未配置时的错误页文案（worker.js 渲染错误页时注入，收拢避免散落） */
  pageErrorMissingParams: {
    message: '验证链接缺少必要参数或系统未配置 Turnstile。',
    hintResend: '请返回 Telegram 后向机器人重新发送消息获取新链接。',
    hintNoSiteKey: '管理员尚未配置 TURNSTILE_SITE_KEY，可暂时改用本地题库验证。',
  },
};
