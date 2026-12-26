import { classifyTelegramError } from './telegram-client.js';
import { createD1Storage } from './storage/d1-storage.js';
import { withMessageThreadId } from './utils.js';

export function deliveryFailure(response) {
  const code = response.category || classifyTelegramError({
    status: response.error_code,
    description: response.description,
  }).category;
  const status = code === 'rate_limited' ? 'retryable'
    : ['network', 'timeout', 'parse_error', 'server_error'].includes(code) ? 'unknown'
      : 'failed';
  return { status, code, retryAfter: response.parameters?.retry_after };
}

// 只使用当前聊天、当前话题内实际被回复的消息 ID，忽略跨群引用和手选引文。
export function sourceReplyId(message) {
  const reply = message.reply_to_message;
  if (!Number.isSafeInteger(reply?.message_id) || reply.message_id <= 0) return null;
  if (reply.chat?.id != null && String(reply.chat.id) !== String(message.chat.id)) return null;
  if (reply.message_thread_id != null && reply.message_thread_id !== message.message_thread_id) return null;
  return reply.message_id;
}

export function createMessageDelivery({ tgCall, saveLink, logger }) {
  async function confirm(env, link) {
    // Telegram 可能接受请求但把媒体安排在稍后发送，此时返回占位 ID 0。
    if (!Number.isSafeInteger(link.targetMessageId) || link.targetMessageId <= 0) {
      return { status: 'unknown', code: 'missing_target_message_id' };
    }
    try {
      await saveLink(env, link);
      return { status: 'delivered' };
    } catch (error) {
      logger.error('message_link_save_failed', error, {
        direction: link.direction,
        targetMessageId: link.targetMessageId,
      });
      return { status: 'unknown', code: 'link_write_failed' };
    }
  }

  async function resolveReply(env, link) {
    const { direction, message, targetChatId, userId, topicId } = link;
    const replyId = sourceReplyId(message);
    if (!replyId) return null;
    try {
      return await createD1Storage(env.TG_BOT_DB).resolveReplyTarget({
        direction, sourceChatId: message.chat.id, targetChatId, userId, topicId, replyId,
      });
    } catch (error) {
      logger.warn('reply_lookup_failed', { direction, error: error?.name });
      return null;
    }
  }

  async function copy(env, link, replyId = null) {
    const body = withMessageThreadId({
      chat_id: link.targetChatId,
      from_chat_id: link.message.chat.id,
      message_id: link.message.message_id,
    }, link.direction === 'user_to_admin' ? link.topicId : undefined);
    let result = await tgCall(env, 'copyMessage', replyId ? {
      ...body, reply_parameters: { message_id: replyId, allow_sending_without_reply: true },
    } : body);
    // 仅在 Telegram 明确拒绝引用目标时退回普通复制，网络中断等不确定结果不补发。
    if (replyId && !result.ok && result.error_code === 400
      && /(?:message to be replied(?: to)?|reply message|replied message) not found|reply_message_id_invalid/i.test(result.description)) {
      result = await tgCall(env, 'copyMessage', body);
    }
    if (!result.ok) return { ...deliveryFailure(result), response: result };
    return confirm(env, { ...link, targetMessageId: result.result?.message_id });
  }

  return { confirm, copy, resolveReply };
}

export function updateDeliveryResult(result) {
  if (['failed', 'unknown', 'retryable'].includes(result?.status)) {
    return { deliveryError: result.code };
  }
  return new Response('OK');
}
