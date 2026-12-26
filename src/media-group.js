import { deliveryFailure } from './message-delivery.js';
import { createDeliveryStore } from './storage/delivery-store.js';
import { withMessageThreadId } from './utils.js';

export function createMediaGroupModule({ delayMs, tgCall, confirm, runJob, logger }) {
  async function handleMediaGroup(msg, env, ctx, destination) {
    const key = ['album', destination.direction, msg.chat.id, msg.media_group_id, destination.topicId].join(':');
    const now = Date.now();
    const store = createDeliveryStore(env.TG_BOT_DB);
    const accepted = await store.enqueue(key, 'album', {
      ...destination,
      sourceChatId: msg.chat.id,
    }, msg.message_id, { id: msg.message_id, senderId: msg.from?.id }, now + delayMs, now);

    if (!accepted) {
      const previous = await store.get(key);
      if (previous?.state === 'failed') return { status: 'failed', code: 'album_batch_failed' };
      return { status: 'queued' };
    }

    ctx?.waitUntil((async () => {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      await runJob(env, key);
    })().catch(error => logger.error('media_group_processing_failed', error)));
    return { status: 'queued' };
  }

  async function deliver(env, job) {
    const { direction, targetChatId, topicId, sourceChatId, userId } = job.destination;
    const ids = Object.values(job.items).map(item => Number(item.id)).sort((a, b) => a - b);
    const body = withMessageThreadId({
      chat_id: targetChatId,
      from_chat_id: sourceChatId,
      message_ids: ids,
    }, direction === 'user_to_admin' ? topicId : undefined);
    const result = await tgCall(env, 'copyMessages', body);
    if (!result.ok) return deliveryFailure(result);
    if (!Array.isArray(result.result) || result.result.length !== ids.length) {
      return { status: 'unknown', code: 'album_partial_delivery' };
    }

    for (const [index, id] of ids.entries()) {
      const saved = await confirm(env, {
        direction,
        message: { chat: { id: sourceChatId }, message_id: id },
        targetChatId,
        targetMessageId: result.result[index]?.message_id,
        topicId,
        userId,
      });
      if (saved.status !== 'delivered') return saved;
    }
    return { status: 'delivered' };
  }

  return { handleMediaGroup, deliver };
}
