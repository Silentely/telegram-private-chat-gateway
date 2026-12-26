# Telegram Private Chat Gateway

> 部署在 Cloudflare Workers 上的 Telegram 私聊安全接入与双向会话网关。

![GitHub stars](https://img.shields.io/github/stars/Silentely/telegram-private-chat-gateway?style=social)
![License](https://img.shields.io/badge/License-MIT-blue.svg)

[English](README_EN.md) | [简体中文](README.md)

**项目地址：** <https://github.com/Silentely/telegram-private-chat-gateway>

Telegram Private Chat Gateway 将机器人收到的私聊安全地接入 Telegram Forum Topic。每位用户拥有独立会话，管理员可以在群组内统一回复、管理用户状态并审计关键操作，而无需维护服务器。

## 为什么使用

- **集中处理私聊**：每位用户自动对应一个 Forum Topic，避免消息混在普通群聊中。
- **降低骚扰风险**：支持人机验证、关键词、链接、重复消息和动态规则策略。
- **控制管理权限**：Owner、Operator 和 Rules Manager 使用明确的角色权限。
- **保持消息可追踪**：D1 保存用户、Topic、消息映射、规则、管理员和审计记录。
- **无服务器运行**：部署在 Cloudflare Workers，KV 保存短期状态，Cron 恢复待投递消息并清理过期数据。

## 核心能力

| 能力 | 说明 |
|------|------|
| 双向会话 | 私聊消息进入独立 Forum Topic，单条消息支持双向引用回复 |
| 安全 Webhook | 校验 Telegram Secret Token、JSON Content-Type 和 1 MiB 请求体限制 |
| 幂等处理 | 同一个 Telegram Update 只处理一次，失败任务可按状态重试 |
| 人机验证 | 支持 Cloudflare Turnstile，并可在未配置时使用本地题库 |
| 内容策略 | 支持屏蔽词、链接限制、重复消息检测和 D1 动态规则 |
| 用户管理 | 支持信任、封禁、关闭会话、静音和资料卡状态查看 |
| 角色权限 | 支持恢复 Owner、Operator 和 Rules Manager 权限模型 |
| 数据与审计 | D1 保存长期状态，管理员关键操作写入审计记录 |
| 可观测性 | 结构化 JSON 日志自动脱敏正文、凭据和验证挑战标识 |
| 定时维护 | 每分钟恢复到期投递，按保留期清理幂等记录、消息映射和管理员审计 |

## 工作流程

```mermaid
flowchart LR
    U[Telegram 私聊用户] --> W[Cloudflare Worker]
    W --> A{Webhook 与幂等校验}
    A --> V{验证与内容策略}
    V --> T[用户专属 Forum Topic]
    T --> M[管理员回复或执行操作]
    M --> W
    W --> U
    W --> D[(D1 长期状态)]
    W --> K[(KV 短期状态)]
```

1. Telegram 使用带 Secret Token 的 Webhook 将 Update 发送到 Worker。
2. Worker 完成请求校验、幂等声明、验证状态和内容策略检查。
3. 合法消息被复制到对应用户的 Forum Topic；不存在 Topic 时通过并发锁安全创建。
4. 管理员在 Topic 中回复用户，或通过资料卡执行授权操作。
5. D1 保存长期状态和审计，KV 保存验证、速率限制和短期缓存。

## 五分钟快速部署

官方方式：**打包 `dist/worker.single.js` → Cloudflare 控制台粘贴 Deploy → Dashboard 配置绑定与变量**。  
不使用 `wrangler deploy` / Git 连接自动部署。

### 1. 获取项目并安装依赖

```bash
git clone https://github.com/Silentely/telegram-private-chat-gateway.git
cd telegram-private-chat-gateway
pnpm install
```

### 2. 确认单文件产物

仓库已包含 `dist/worker.single.js`。修改源码后可手动重建（提交时 pre-commit 也会自动构建）：

```bash
pnpm run build:single
```

### 3. 粘贴到 Cloudflare Worker

1. Dashboard → **Workers & Pages** → 创建或打开 Worker  
2. **Edit code** → 粘贴 `dist/worker.single.js` 全文 → **Deploy**  

### 4. 在 Dashboard 配置资源（只做一次）

| 配置 | 要求 |
|------|------|
| Binding `TOPIC_MAP` | **KV Namespace** |
| Binding `TG_BOT_DB` | **D1 Database**（不是 Text 变量） |
| Secret `BOT_TOKEN` / `WEBHOOK_SECRET` | Secret；后者至少 32 字节 |
| Text `BOT_USERNAME` | 可选，填机器人用户名（如 `ExampleSupportBot`），验证页可直接返回对话 |
| Text `SUPERGROUP_ID` | 必须以 `-100` 开头 |
| Text `OWNER_IDS` | 恢复 Owner，强烈建议配置 |
| Cron | 建议 `* * * * *` 和 `0 3 * * *` |

变量名不要有前导空格。完整说明见[配置参考](docs/configuration.md)。

### 5. 设置 Telegram Webhook

```text
https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=<WORKER_URL>&secret_token=<WEBHOOK_SECRET>&allowed_updates=%5B%22message%22,%22edited_message%22,%22callback_query%22%5D
```

完整步骤与验收清单见[部署指南](docs/deployment.md)。

## 架构概览

项目使用 ES Modules，并将入口、安全守卫、会话、策略、Telegram API、存储和维护职责拆分为独立模块：

- `worker.js`：Telegram 业务编排和 Worker 导出入口。
- `src/app.js`：HTTP 请求校验、幂等路由和 Scheduled 入口。
- `src/conversation-service.js`：编辑消息映射查询与修改通知。
- `src/admin-service.js`：角色授权、资料卡操作、规则管理和审计。
- `src/admin-actions.js`：用户状态操作、词库管理和批量清理。
- `src/verification.js` / `media-group.js` / `blocked-words.js` / `daily-stats.js`：人机验证、媒体组、屏蔽词库与日统计子模块。
- `src/message-policy.js`：内容分类、规则校验和消息策略评估。
- `src/storage/`：D1、KV、短期状态和 Schema migrations。
- `src/telegram-client.js`：Telegram API 超时、重试和错误分类。

详细模块边界和数据流请查看[系统架构](docs/architecture.md)。

## 管理命令速览

群内使用（发送者须为群主/管理员、`ADMIN_IDS` 或 `OWNER_IDS`）。完整说明见[运维指南](docs/operations.md)。

| 入口 | 作用 |
|------|------|
| `/menu` | 按钮首页，显示待回复人数 |
| `/pending` | 等待最久的会话排在前面，点姓名跳到首条待回复消息 |
| `/sysinfo` | 系统分页：概览 / 存储 / 错误 / 今日 / 活跃 |
| `/stats` | 今日统计（CST 日切、较昨日、近 7 日趋势与峰值日、热力） |
| `/rank` | 今日活跃排行 + CST 小时热力，可点进用户面板 |
| `/find 词` | 按 UID / 用户名 / 姓名查找 |
| `/notes` · `/notes 关键词` · `/notes uid:123456` | 列出备注、搜索备注正文、按用户 ID 精确查找 |
| `/panel` `/info` | 用户话题内：快捷面板与资料 |
| `/note 词` | 用户话题内：写/看备注 |
| `/ban` `/close` `/reset` | 需二次确认；另有 mute / open / trust 等 |
| `/cleanup` | 清理无效话题（需二次确认） |
| `/synccommands` | Owner 同步 Bot 斜杠命令菜单 |

管理员在话题里用 Telegram 的「回复」选中访客的问题，访客会看到回复指向自己的原消息。访客也能这样回复客服。找不到对应消息时会按普通消息投递。

私聊出现「已排队」时请等待系统自动重试。「已转交客服」表示已转交到客服话题。客服在话题中看到排队提示后，可在同一条回执查看补发结果。

日切与热力展示使用 **中国时间 CST（UTC+8）**。私聊用户仅 `/start` `/help`（及验证流程）。

部署新 `dist/worker.single.js` 后，Owner 建议再执行一次 `/synccommands`。

## 文档导航

- [完整部署](docs/deployment.md)
- [配置参考](docs/configuration.md)
- [系统架构](docs/architecture.md)
- [运维指南](docs/operations.md)
- [开发指南](docs/development.md)
- [安全设计](docs/security.md)
- [更新历史](CHANGELOG.md)

## 安全提示

- 在 Cloudflare Dashboard 的 **Variables and Secrets** 中保存 `BOT_TOKEN`、`WEBHOOK_SECRET` 和 Turnstile Secret。
- `WEBHOOK_SECRET` 必须是至少 32 字节的高熵随机值。
- 不要在仓库、日志、Issue 或聊天记录中提交真实凭据。
- 不要将 Vitest UI 或本地开发服务直接暴露到公网。
- 发布前在预发布 Worker 验证真实 Telegram Bot 权限、Cloudflare Bindings 和 Cron，再阅读[安全设计](docs/security.md)并完成[运维检查清单](docs/operations.md)。

## License

本项目基于 [MIT License](LICENSE) 发布。
