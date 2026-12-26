import { classifyTelegramError } from './telegram-client.js';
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

export function createMessageDelivery({ tgCall, saveLink, logger }) {
  async function confirm(env, link) {
    if (link.targetMessageId == null) return { status: 'unknown', code: 'missing_target_message_id' };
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

  async function copy(env, link) {
    const result = await tgCall(env, 'copyMessage', withMessageThreadId({
      chat_id: link.targetChatId,
      from_chat_id: link.message.chat.id,
      message_id: link.message.message_id,
    }, link.direction === 'user_to_admin' ? link.topicId : undefined));
    if (!result.ok) return { ...deliveryFailure(result), response: result };
    return confirm(env, { ...link, targetMessageId: result.result?.message_id });
  }

  return { confirm, copy };
}

export function updateDeliveryResult(result) {
  if (['failed', 'unknown', 'retryable'].includes(result?.status)) {
    return { deliveryError: result.code };
  }
  return new Response('OK');
}
