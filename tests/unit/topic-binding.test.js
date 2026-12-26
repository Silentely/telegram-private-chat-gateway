import { describe, expect, it } from 'vitest';
import { resolveTopicRecord } from '../../src/topic-binding.js';

describe('resolveTopicRecord（D1 与旧 KV 话题状态合并）', () => {
  it('D1 已绑定话题时以 D1 为准，标题仅在旧 KV 指向同一话题时展示', () => {
    expect(resolveTopicRecord(
      { topicId: '88', topicState: 'open', status: 'active' },
      { thread_id: 99, title: '旧标题', closed: true },
    )).toEqual({ thread_id: 88, title: null, closed: false });

    expect(resolveTopicRecord(
      { topicId: '88', topicState: 'open', status: 'active' },
      { thread_id: 88, title: '新标题', closed: true },
    )).toEqual({ thread_id: 88, title: '新标题', closed: false });
  });

  it('D1 未记录 topic_state 时兼容历史关闭状态，关闭优先于封禁/正常', () => {
    expect(resolveTopicRecord(
      { topicId: '88', topicState: null, status: 'closed' },
      null,
    )).toEqual({ thread_id: 88, title: null, closed: true });

    expect(resolveTopicRecord(
      { topicId: '88', topicState: null, status: 'banned' },
      { thread_id: 88, title: '用户', closed: true },
    )).toEqual({ thread_id: 88, title: '用户', closed: true });

    expect(resolveTopicRecord(
      { topicId: '88', topicState: 'closed', status: 'active' },
      null,
    )).toMatchObject({ closed: true });
  });

  it('D1 无话题时回退旧 KV；解绑状态忽略过期 KV，避免恢复已清理话题', () => {
    expect(resolveTopicRecord(
      { topicId: null, topicState: null, status: 'active' },
      { thread_id: 88, title: '旧用户', closed: false },
    )).toEqual({ thread_id: 88, title: '旧用户', closed: false });

    expect(resolveTopicRecord(
      { topicId: null, topicState: 'detached', status: 'active' },
      { thread_id: 88, title: '旧用户', closed: true },
    )).toBeNull();

    expect(resolveTopicRecord(null, { thread_id: 88, title: '旧用户', closed: true }))
      .toEqual({ thread_id: 88, title: '旧用户', closed: true });
    expect(resolveTopicRecord(null, null)).toBeNull();
  });
});
