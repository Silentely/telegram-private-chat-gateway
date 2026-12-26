# 运维指南

面向部署维护者：健康检查、日志、数据保留、备份、故障排查和版本回退。

## 健康检查

Worker 提供：

```text
GET /
GET /health
```

正常响应：

```text
HTTP 200
OK
```

健康检查不访问 Telegram、KV 或 D1，只表示 Worker 脚本可以响应请求。完整可用性仍需验证 Bindings、Secrets、Telegram Bot 权限和消息流。

## 结构化日志

项目输出 JSON 日志，常见字段包括：

- `timestamp`
- `level`
- `action`
- `userId`
- `threadId`
- `method`
- `category`
- `attempts`

日志会递归脱敏已知凭据、正文、caption 和验证挑战标识。生产排障时优先使用 `action`、ID、错误类别和计数，不要临时加入完整 Telegram Update 或消息正文。

### Cloudflare 实时日志

```bash
npx wrangler tail
```

可以按 Worker 环境、状态和采样配置进一步过滤。高流量环境应评估 `head_sampling_rate` 对可观测性和费用的影响。

## D1 保留期清理

Scheduled 任务执行以下保留策略：

| 数据 | 保留期 |
|------|--------|
| Telegram Update 幂等记录 | 7 天 |
| 双向消息映射 | 30 天 |
| 管理员审计记录 | 90 天 |
| 投递任务记录 | 7 天 |

每分钟恢复待投递任务，每天运行表保留期清理：

```toml
[triggers]
crons = ["* * * * *", "0 3 * * *"]
```

清理任务保留用户、Topic、规则和管理员主记录。仅保留原有每日 Cron 时，仍会恢复到期投递，但可能延迟到下一天。

查看 `delivery_jobs` 的 `state`、`error_code` 和 `due_at` 可排查积压。Telegram 限流重试最多认领三次，`delivery_interrupted` 与 `album_partial_delivery` 表示需要人工核对 Telegram 中的实际结果。

如果 Scheduled 任务失败，检查：

- `TG_BOT_DB` 是否绑定
- Worker 是否拥有 D1 访问权限
- D1 migrations 是否成功
- Cloudflare Cron Trigger 是否启用
- 日志中是否存在 `D1 'TG_BOT_DB' not bound` 或 SQL 错误

## 代码内可调项

多数行为阈值（验证有效期、限流窗口、媒体组合并延迟、清理批次、消息去重、告警节流等）以 `CONFIG` 常量定义在 `worker.js`，**不属于环境变量**——修改需改代码后重新构建并粘贴 `dist/worker.single.js`。完整清单由 `pnpm run sync-docs` 生成到 `CLAUDE.md` 的「CONFIG 配置项」索引。

常用可调项示例：

| 常量 | 默认值 | 影响 |
|------|--------|------|
| `MEDIA_GROUP_CLEANUP_PROBABILITY` | 0.05 | 每条消息触发过期媒体组扫描的概率；键自带 60s TTL，孤儿键极少，5% 抽样即可覆盖 |
| `MEDIA_GROUP_DELAY_MS` | 3000 | 媒体组合并等待窗口（毫秒） |
| `RATE_LIMIT_MESSAGE` / `RATE_LIMIT_VERIFY` | 45 / 3 | 消息发送与验证请求限流阈值（窗口内） |
| `CLEANUP_BATCH_SIZE` | 10 | `/cleanup` 并发处理批次大小 |
| `RETRY_COUNT_TTL_SECONDS` | 3600 | 话题健康重试计数有效期；连续未知错误达到上限前暂停转发，健康恢复后自动清零 |
| `TURNSTILE_VERIFY_TTL` | 600 | Turnstile 验证 code 有效期（秒），验证页过期提示文案自动跟随 |

## 数据备份

### D1

发布重要版本、批量修改规则或管理员前，使用 Cloudflare D1 提供的导出、备份或 Time Travel 能力。具体命令和可用窗口取决于当前 Wrangler 与 Cloudflare 套餐，应以 Cloudflare 官方文档为准。

至少备份：

- users
- rules
- admin_users
- settings

消息映射、幂等记录和审计具有保留期，但在调查事故前也可以临时保留快照。

### KV

KV 保存短期状态和动态屏蔽词。重要部署前记录：

- KV Namespace ID
- `blocked_words_kv`
- 当前 Worker Binding 配置

验证挑战、速率限制和缓存记录通常不需要长期备份。

## 常见故障

### Webhook 返回 401

- 检查 Telegram `secret_token` 与 Cloudflare `WEBHOOK_SECRET` 是否完全一致。
- 确认 Secret 至少 32 字节。
- 重新执行 `setWebhook`，然后查看 `getWebhookInfo`。

### Webhook 返回 400 或 415

- 400：请求体不是合法 JSON。
- 415：Content-Type 不是 `application/json`。
- 不要使用浏览器地址栏直接模拟 Telegram POST 请求。

### Webhook 返回 500

检查：

- `TOPIC_MAP`
- `TG_BOT_DB`
- `BOT_TOKEN`
- `SUPERGROUP_ID`
- `WEBHOOK_SECRET`

`SUPERGROUP_ID` 必须以 `-100` 开头。

### 无法创建 Topic

- 群组必须是启用 Topics 的超级群组。
- 机器人必须是管理员并拥有管理 Topics 权限。
- 检查 D1 用户记录中的 Topic Lock 是否因异常请求暂时占用。
- 检查 Telegram API 错误类别是否为 `topic_missing`、`forbidden` 或 `invalid_request`。

### 哪些人还在等回复

在客服群发送 `/pending`，或点 `/menu` 首页的「待回复 · 人数」。列表按等待最久的会话优先，每页 6 人，显示姓名、等待时长和未回复消息条数。点姓名进入话题的第一条待回复消息。多人同时接待时，点「刷新」更新列表。

只统计最近 30 天内成功投到当前话题并写入映射的访客消息。连续追问合并为一行。客服回复投递到访客私聊并写入映射后，该回复之前的消息才算已处理。系统通知、管理命令、仅自动回复、排队中的客服回复和结果未确认的投递都不能结清。Telegram 返回占位编号 `0` 时，暂不写入已送达映射。关闭、封禁或解绑的会话不会显示。

### 如何针对某条消息回复

在 Telegram 中选定某条消息并使用「回复」。管理员和访客都能回复收到的消息或自己之前发出的消息。若原消息已删除、映射过期、话题已重建或该条消息没有映射，会按普通消息发送。只恢复对端原消息的引用关系，不额外转发选中的文字。发送整组相册时优先保留分组，后续可单独回复其中已有映射的一张照片。

### 备注查询

`/notes` 和「备注列表」按 KV 键顺序列出备注。`/notes 退款` 在正文里搜索「退款」，纯数字也按正文搜索。每次最多扫描 1,200 个备注键，显示最多 12 条匹配；超过范围时请用 `/notes uid:123456` 精确查看指定用户的备注。

### 访客和客服如何查看投递状态

- 访客收到「已转交客服」表示机器人投递到了客服话题，客服是否已读仍需等待回复。常规成功、排队和恢复成功三种提醒各自按用户每小时节流。明确失败时会提示稍后重发，结果未知时建议先等待，避免重复。
- 管理员回复限流后会在原消息下看到排队提示。补发结束后机器人优先编辑这条提示；如果提示已经被删除或无法编辑，会尝试在原话题补发结果。相册正常合并期间不会逐张发送排队提示。
- 验证期间可继续使用有效的验证卡。默认只保留最近 10 条消息，更多内容请在验证后发送。验证通过后，机器人按实际结果汇总暂存消息；网页显示的排队数量不代表客服已收到。启用自动重试时请确认已配置每分钟 Cron。

### 管理员回复没有发送给用户

- 检查发送者是否通过 `OWNER_IDS`、`ADMIN_IDS` 或 Telegram 群组管理员检查（`OWNER_IDS` 视为管理权限）。
- 确认消息位于用户专属 Topic。
- 检查 KV 中 `thread:<topicId>` 映射和 D1 用户 Topic ID。
- 检查用户是否封禁 Bot 或 Telegram API 返回 403。

## 管理命令速查（群内）

权限：群主/管理员，或 `ADMIN_IDS`，或 **`OWNER_IDS`（视为管理权限）**。

| 场景 | 命令 / 入口 |
|------|-------------|
| 按钮首页 | `/menu` |
| 系统分页 | `/sysinfo`（概览/存储/错误/今日/活跃） |
| 今日与对比 | `/stats`（**CST 日切**、较昨日、近 7 日 sparkline + **峰值日**、热力） |
| 待回复 | `/pending` · `/menu` 首页「待回复」 |
| 活跃排行 | `/rank`（CST 日切 + 热力 + Top 用户，可点进面板） |
| 查找 | `/find 词` · `/notes` 备注列表 · `/notes 关键词` 搜正文 · `/notes uid:123456` 精确查 UID |
| 用户操作 | 话题内 `/panel` `/info` `/note`；`/ban` `/close` `/reset` **需二次确认**；`/mute` `/open` `/trust` 等 |
| 操作后面板 | 封禁/关闭/静音/信任/重置等回调执行后会自动再发最新 `/panel` |
| 词库 | `/listwords` `/addword` `/delword`（HTML 展示） |
| 清理 | `/cleanup`（二次确认） |
| 同步斜杠菜单 | Owner `/synccommands` |

日统计与活跃窗口按 **中国时间 CST（UTC+8）** 切日；小时热力桶内部存 UTC 小时，展示时平移到 CST。

部署新版本后请粘贴最新 `dist/worker.single.js`；命令列表变更后由 Owner 再跑一次 `/synccommands`。

### Turnstile 页面不可用

- 确认 Site Key、Secret Key 和 `VERIFICATION_PAGE_URL` 三项同时存在。
- `VERIFICATION_PAGE_URL` 必须是 Worker Origin，不包含 `/verify`。
- 检查 CSP 是否允许 Cloudflare Turnstile 官方域名。
- 检查 `/verify-callback` 日志中的 token 验证错误码。

### 管理员资料卡操作被拒绝

- 检查 `OWNER_IDS` 或 D1 `admin_users` 记录。
- 确认管理员记录 enabled。
- 确认角色拥有对应动作权限。
- Callback 会在点击时重新检查权限，旧按钮不会绕过权限变更。

## 当前版本回退

项目版本回退只针对 Telegram Private Chat Gateway 自身的部署版本。

推荐方式：

1. 在 Cloudflare Dashboard 的 Deployments 中选择已验证的部署版本并执行回退；或
2. 在 Git 中检出已验证提交，使用该版本的 `dist/worker.single.js` 重新粘贴到 Worker 并 Deploy。

回退前确认：

- 目标版本所需的 KV 和 D1 Bindings 仍然存在。
- Secrets 和普通变量与目标版本兼容。
- 验证待发列表保持数字消息 ID，旧 Worker 回退后仍能处理暂存正文，引用信息会退回普通消息。
- D1 migration v3 为 `message_links` 增加目标消息反查索引，沿用历史映射。部署后可先访问 `/health/d1`，确认索引创建完成且 `schemaVersion` 为 `3`。回退保留索引。
- D1 migration v2 增加 `users.topic_state` 和 `delivery_jobs`。回退保留新增字段和表，并在预发布环境验证目标 Worker 与该 schema 兼容。
- 回退到还不处理 `delivery_jobs` 的版本前，清点 `ready` 和 `running` 任务，尽量在当前版本处理到期队列。结果未知的任务需先对照 Telegram 消息核实，避免重复发送。
- 直接投递时，Telegram 接收与 D1 落库之间仍有中断窗口。Webhook 超时接管会复用已保存的消息映射与任务状态。两者都未保存时，无法仅凭本地数据判定此前是否送达。
- 回退后重新检查 Webhook、Topic 创建、管理员回复和 Scheduled 任务。

## 发布检查清单

### 代码与构建

- [ ] `pnpm run test:unit` 通过
- [ ] `pnpm run test:integration` 通过
- [ ] `pnpm test` 通过
- [ ] `pnpm run test:coverage` 达到项目基线
- [ ] `pnpm run build:single` 成功，`node --check dist/worker.single.js` 通过
- [ ] `dist/worker.single.js` 已粘贴到 Worker 并 Deploy
- [ ] `git diff --check` 无错误

### Cloudflare

- [ ] Binding `TOPIC_MAP` 为 KV Namespace
- [ ] Binding `TG_BOT_DB` 为 D1 Database（非 Text 变量）
- [ ] Secrets 已配置且没有写入仓库
- [ ] `SUPERGROUP_ID` 和 `OWNER_IDS` 已核对（变量名无前导空格）
- [ ] Cron Trigger 已启用
- [ ] `GET /health`、`/health/env`、`/health/d1` 正常
- [ ] Observability 采样率符合流量和费用要求

### Telegram

- [ ] Bot Token 属于目标 Bot
- [ ] Bot 在目标超级群组中拥有必需权限
- [ ] Webhook URL、Secret Token 和 allowed updates 正确
- [ ] 新用户验证和 Topic 创建通过
- [ ] 管理员回复和资料卡操作通过

### 数据与安全

- [ ] D1 关键表已有备份或恢复点
- [ ] Webhook 401、请求体 413 和非法 JSON 400 已验证
- [ ] 日志中没有消息正文或 Secret
- [ ] 未暴露本地开发服务或 Vitest UI
