# 系统架构

Telegram Private Chat Gateway 运行在 Cloudflare Workers ES Modules 环境中。系统将 HTTP 安全入口、Telegram Update 幂等、会话编排、管理员授权、内容策略、Telegram API、长期存储和短期状态拆分为明确模块。

## 架构图

```mermaid
flowchart TB
    TG[Telegram Bot API] --> APP[src/app.js]
    APP --> IDEMP[src/update-router.js]
    IDEMP --> WORKER[worker.js]

    WORKER --> CONV[src/conversation-service.js]
    WORKER --> TOPIC[src/topic-binding.js]
    WORKER --> DELIVERY[src/message-delivery.js]
    WORKER --> RUNNER[src/delivery-runner.js]
    TOPIC --> D1
    RUNNER --> JOBS[src/storage/delivery-store.js]
    JOBS --> DB
    WORKER --> ADMIN[src/admin-service.js]
    WORKER --> ADMCMD[src/admin-commands.js]
    WORKER --> ACTIONS[src/admin-actions.js]
    WORKER --> VERIFY[src/verification.js]
    WORKER --> MEDIA[src/media-group.js]
    WORKER --> SPAM[src/spam.js]
    WORKER --> BWORDS[src/blocked-words.js]
    WORKER --> DSTATS[src/daily-stats.js]
    WORKER --> ADMFMT[src/admin-ui-format.js]
    WORKER --> ACT[src/activity-summary.js]
    WORKER --> POLICY[src/message-policy.js]
    WORKER --> CLIENT[src/telegram-client.js]
    WORKER --> UCOPY[src/user-copy.js]
    WORKER --> VCOPY[src/verify-copy.js]

    ADMCMD --> ADMFMT
    ADMCMD --> ACT
    ADMCMD --> D1
    CONV --> D1[src/storage/d1-storage.js]
    ADMIN --> D1
    ACTIONS --> D1
    WORKER --> KV[src/storage/kv-ephemeral-store.js]

    APP --> MAINT[src/maintenance-service.js]
    MAINT --> D1
    D1 --> DB[(Cloudflare D1)]
    KV --> CACHE[(Cloudflare KV)]
    CLIENT --> TG
```

## 模块职责

| 模块 | 职责 |
|------|------|
| `worker.js` | Telegram 业务编排、验证与会话转发、用户状态命令、媒体组；装配 `createAdminActions` / `createVerificationModule` / `createMediaGroupModule` / `createAdminCommandHandlers` 子模块 |
| `src/app.js` | 健康检查、HTTP 请求限制、Webhook Secret 校验、D1 migrations、Scheduled 入口 |
| `src/config.js` | 环境变量校验/归一化、绑定形态诊断、D1 绑定断言 |
| `src/update-router.js` | Telegram Update ID 提取、幂等声明、完成和可重试失败状态 |
| `src/conversation-service.js` | `createConversationService()`：编辑消息映射查询与修改通知；新消息转发与话题创建由 worker.js 编排 |
| `src/admin-service.js` | `createAdminService()`：角色授权、私聊管理员入口、资料卡 Callback（`v1:*`）、规则写入和审计 |
| `src/admin-commands.js` | `createAdminCommandHandlers()`：群内 `/menu` `/pending` `/sysinfo` `/stats` `/rank` `/find` `/notes` 与 `adm:*` 回调编排 |
| `src/admin-actions.js` | `createAdminActions()`：用户状态操作、词库管理与批量清理等管理动作 |
| `src/verification.js` | `createVerificationModule()`：本地题库 + Turnstile 人机验证编排与待发消息回放 |
| `src/media-group.js` | 相册成员按源消息 ID 聚合，使用 `copyMessages` 批量复制 |
| `src/topic-binding.js` | D1 正反向话题绑定、旧 KV 迁移、关闭与重开同步 |
| `src/message-delivery.js` | 引用定位、消息复制、投递结果分类和消息映射确认 |
| `src/delivery-runner.js` | 原子认领、限流重试和后台失败结果处理 |
| `src/spam.js` | `createSpamModule()`：垃圾检测（关键词/链接/重复）与管理员告警、统计 |
| `src/blocked-words.js` | `getBlockedWords()`：硬编码 + KV 动态屏蔽词库共享读取 |
| `src/daily-stats.js` | CST 日历日统计 KV 读写共享 |
| `src/admin-ui-format.js` | 管理键盘、排行/热力/空状态等展示纯函数（无 IO） |
| `src/activity-summary.js` | CST 日切、小时热力、7 日 sparkline、峰值日等统计纯函数 |
| `src/verify-copy.js` | 人机验证用户侧文案常量（Turnstile / 题库 / 过期 / 答错 / 成功） |
| `src/user-copy.js` | 用户拦截/限流/封禁静音与管理侧 spam/转发失败等文案常量 |
| `src/utils.js` | 纯函数工具：文本清理、链接检测、垃圾关键词解析、消息哈希与验证码生成 |
| `src/message-policy.js` | `evaluateMessagePolicy()`：内容类型识别、规则输入校验、规则匹配和策略结果生成 |
| `src/telegram-client.js` | Telegram API Base 白名单、超时、重试、错误分类和退避 |
| `src/logger.js` | 结构化 JSON 日志和递归脱敏 |
| `src/maintenance-service.js` | `runRetentionCleanup()`：D1 保留期清理 |
| `src/storage/d1-storage.js` | `createD1Storage()`：用户（含 Topic ID 与创建锁）、幂等记录、消息映射、规则、设置、管理员和审计 |
| `src/storage/kv-ephemeral-store.js` | `createEphemeralStore()`：验证、速率限制、管理员输入状态、Topic 健康和管理员缓存等短期状态 |
| `src/storage/migrations.js` | D1 Schema 和索引的幂等创建 |

### 管理 UI 双轨

- **群管理快捷 UI（`adm:*`）**：`admin-commands.js` + `admin-ui-format.js`，面向超级群内 `/menu`、`/panel` 按钮与分页看板；权限为群主/管理员、`ADMIN_IDS` 或 `OWNER_IDS`。
- **资料卡服务（`v1:*`）**：`admin-service.js`，角色 Owner / Operator / Rules Manager 与 D1 审计。

## HTTP 入口

`createApp()` 提供两个入口：

- `fetch(request, env, ctx)`：处理健康检查、Telegram Webhook 和其他业务端点。
- `scheduled(event, env)`：执行 D1 保留期清理。

### 健康检查

`GET /` 和 `GET /health` 直接返回 `OK`，不要求 Telegram、KV 或 D1 绑定，可用于 Cloudflare 存活探测。

### Telegram Webhook

`POST /` 按顺序执行：

1. 校验 `WEBHOOK_SECRET` 配置。
2. 要求 `application/json`。
3. 固定时间比较 `X-Telegram-Bot-Api-Secret-Token`。
4. 流式读取并限制请求体为 1 MiB。
5. 校验基础环境和 D1 Binding。
6. 幂等执行 D1 Schema migrations。
7. 解析 Telegram Update。
8. 交给 `routeUpdate()` 声明 Update ID。
9. 只有成功声明的 Update 才进入 `worker.js` 业务处理器。

## Update 幂等状态

`src/update-router.js` 将 Update 归类为：

- `processing`：当前请求正在处理。
- `completed`：处理成功，重复请求直接跳过。
- `retryable`：更新处理失败且允许再次声明。
- `failed`：已经得到永久失败或结果未知的投递结果，确认 Webhook 并记录原因。

D1 通过 `INSERT OR IGNORE` 和带状态条件的 `UPDATE` 保证并发请求不会同时处理同一个 Update。处理超时的 `processing` 记录可以在超时窗口后重新声明。

## 私聊消息流

```mermaid
sequenceDiagram
    participant User as 私聊用户
    participant Worker as Worker
    participant Policy as Message Policy
    participant D1 as D1
    participant Group as Forum Topic

    User->>Worker: Telegram message Update
    Worker->>D1: ensureUser
    Worker->>Policy: evaluateMessagePolicy
    Policy-->>Worker: allow / reject / verify
    Worker->>D1: acquireTopicLock
    Worker->>Group: createForumTopic（必要时）
    Worker->>D1: setTopic
    Worker->>Group: 引用命中时 copyMessage，其他单条消息优先 forwardMessage
    Worker->>D1: saveMessageLink
```

### 用户初始化

`ensureUser()` 使用 `INSERT OR IGNORE` 创建新用户，避免并发请求覆盖已经存在的 Topic、封禁或信任状态。

### Topic 创建

Topic 创建同时使用：

- Worker isolate 内的 Promise 合并，避免同一实例重复创建。
- D1 Topic Lock，避免不同实例或 PoP 同时创建。

锁拥有者创建 Forum Topic 后，只有仍持有相同 token 的请求可以保存 Topic ID。

### 消息映射

用户到管理员和管理员到用户的消息均保存方向、源消息、目标消息、Topic、用户和内容快照哈希。该映射支持编辑消息同步和问题排查，并受 30 天保留期控制。

管理员的 `/pending` 使用现有双向映射计算待回复人数与列表，不另写会话标记。对每个当前用户和话题，取成功投递的最新客服回复在群里的消息 ID，再统计更晚进入同一话题的访客消息。编辑只修改快照，延迟完成的补发按客服原消息在群内的位置结算。Telegram 返回占位消息编号 `0` 时，投递状态记为未知，历史占位映射也不参与结算。

引用回复会在同一用户、群、话题和消息方向内查找源或目标消息编号。查询时还会核对 D1 当前话题绑定。仅有唯一有效映射时，单条投递用 `copyMessage` 的 `reply_parameters` 引用目标会话中的消息；缺少可靠映射时沿用原路径。验证暂存和限流重试仅携带被回复的本端消息 ID，投递前重新查映射。相册仍按组复制。

## 管理员回复流

群组消息首先验证发送者是否为管理员。用户 Topic 通过 D1 唯一索引反查。仅当 D1 没有绑定时才读取旧 KV 映射，校验后写入 D1。

管理员可以：

- 在用户 Topic 中直接回复。
- 使用 `/close`、`/open`、`/reset`、`/trust`、`/ban`、`/unban` 和 `/info`。
- 使用全局屏蔽词和维护命令。

业务错误由顶层管理员回复处理器捕获并写入结构化日志，避免单个 Update 使 Worker 请求异常退出。

## 管理员角色与资料卡

`createAdminService()` 支持：

| 角色 | 主要权限 |
|------|----------|
| Owner | 全部权限；`OWNER_IDS` 中的恢复 Owner 不依赖 D1 记录 |
| Operator | 查看和操作用户状态、回复用户 |
| Rules Manager | 查看、创建、更新和删除规则 |

资料卡 Callback 使用版本化格式：

```text
v1:user:<action>:<userId>
```

支持 `trust`、`ban`、`close`、`mute`。每次 Callback 都重新读取管理员权限，成功操作使用原子字段更新并写入 `admin_audit_log`。

私聊 `/start` 是管理员连接检查入口，不是完整 Web 管理后台。当前 UI 只提供后台连接状态按钮；规则管理能力由服务接口和 D1 存储提供。

## 内容策略

`evaluateMessagePolicy()` 按以下顺序处理：

1. 用户封禁或关闭状态。
2. 启用的 `blocked_keyword` 规则。
3. 未信任用户的验证要求。
4. 启用的 `auto_reply` 规则。
5. 默认允许并转发。

规则按 priority 排序。规则输入限制 pattern、response text、match type、rule type 和 action，并拒绝已知高风险的嵌套量词或重叠正则分支。

Worker 还组合内置和 KV 动态屏蔽词、链接控制及重复消息检测。D1 启用规则使用短 TTL 实例缓存；规则写操作会主动失效缓存。

## D1 与 KV 边界

### D1 长期状态

- 用户资料和会话状态（含 Topic ID 与创建锁）
- Telegram Update 幂等状态
- 已验证待发、限流重试和相册投递任务
- 双向消息映射
- 动态内容规则
- 设置（`settings` 表，当前为预留，无读写代码）
- 管理员角色
- 管理员审计

### KV 短期状态

- 验证状态、验证挑战和验证成功前的待发引用
- 速率限制
- 管理员检查缓存
- Topic 健康缓存
- 动态屏蔽词

实例内 Map 缓存均使用 TTL、容量上限、请求结束清理或 WeakMap 生命周期，避免长寿命 isolate 无界增长。

## 用户资料快照与话题标题

- 消息 `from` 的资料（username、first name、last name）写入 KV `profile:{id}`（30 天 TTL），供 Turnstile 验证回放等缺少 `from` 的路径建话题时兜底解析。
- 建话题时按「消息 `from` → KV 快照 → D1 → Telegram getChat」顺序解析资料，避免标题退化为 "User"。
- 仅当 D1 用户资料稀疏（缺失且解析结果齐全）时，于建话题路径用 `updateUserState` 原子部分更新回填，避免覆盖并发状态操作。
- 话题标题仅在占位（缺失或为 "User"）时通过 `editForumTopic` 修复，无定时或最小间隔更新。

## 持久化投递与定时恢复

相册和验证通过后的待发消息先把 Telegram 源消息引用写入 D1，随后原子认领。相册按源 ID 排序以保留 Telegram 原始相册分组。收到部分复制结果时保留失败状态，不按不完整的返回数组写入消息映射。普通消息明确收到限流拒绝时持久化重试，并按 `retry_after` 等待。验证回放和普通消息重试共用按来源会话和源消息 ID 建立的任务键。

网络超时、响应无法解析、相册部分复制、已发送但映射保存失败以及认领中断均按结果未知处理。后台补发重新校验当前会话绑定和私聊用户的验证状态。动态群管理员的补发和编辑通知实时查询 Telegram 权限。Topic 已失效且后台任务无法安全交接时，记录失败并提示重发。已处理投递任务保留 7 天。每分钟 Cron 最多认领查询结果中的 10 个到期任务，独立的每日 Cron 即使投递配置异常也继续执行 D1 保留期清理。

## Scheduled 保留期清理

`runRetentionCleanup()` 默认删除：

- 7 天前的 Telegram Update 幂等记录
- 30 天前的消息映射
- 90 天前的管理员审计

不会删除用户、Topic、规则、管理员或其他主数据。
