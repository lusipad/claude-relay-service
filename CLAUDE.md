# CLAUDE.md

This file provides architectural and coding guidance for AI coding agents working in this repository.

## 项目概述

Claude Relay Service — **极简极致性能的 Claude Code & OpenAI Codex 原生零拷贝直通中继服务**。
仅支持两大原生生态（共 4 种账户类型）：

- **Claude**：`claude`（官方订阅 OAuth）、`claude-console`（Anthropic Console API / 兼容端点）
- **OpenAI / Codex**：`openai`（ChatGPT / Codex OAuth）、`openai-responses`（OpenAI Responses API / 兼容端点）

**核心架构铁律**：

1. **纯原生直通（Zero Protocol Conversion）**：不做任何跨协议格式转换，不注入内置提示词，不改写或重命名工具链，不截断模型参数。仅处理共享 OAuth 认证头（`Authorization`、`anthropic-beta`、`chatgpt-account-id`）及可选字节级 `metadata.user_id` 对齐 / Codex 非 compact 请求 `store: false`。
2. **零解析 / 零拷贝热路径（Zero-Parse Hot Path）**：中继路由严禁挂载全量 `express.json()` 反序列化或 `compression()` 压缩，统一通过 `src/utils/fastJsonEnvelope.js` 在原始 `Buffer` 上扫描顶层信封字段并暴露惰性 `req.body` getter，使用原生 `http`/`https.request` + LIFO Keep-Alive 连接池 + `pause`/`drain` 背压直通响应流。

## 项目结构

```
src/
├── app.js                                 # Express 入口（按路由分流原始 Buffer 捕获与懒加载管理路由）
├── routes/
│   ├── api.js                             # Claude 原生直通路由 (/api/v1/messages, /v1/messages)
│   ├── openaiRoutes.js                    # OpenAI/Codex Responses 原生直通路由 (/openai/responses)
│   ├── admin/                             # 管理后台子路由（懒加载）
│   ├── apiStats.js, userRoutes.js, web.js, webhook.js
├── middleware/
│   ├── auth.js                            # API Key 认证、单 RTT 窗口限流、共享时间轮并发租约队列
│   └── browserFallback.js
├── services/
│   ├── relay/
│   │   ├── claudeRelayService.js          # Claude OAuth 原生流式/非流式直通转发
│   │   ├── claudeConsoleRelayService.js   # Claude Console 原生流式/非流式直通转发
│   │   └── openaiResponsesRelayService.js # OpenAI Responses 原生流式/非流式直通转发
│   ├── scheduler/
│   │   ├── unifiedClaudeScheduler.js      # Claude 统一调度器（粘性会话 + 0-RTT L1 缓存）
│   │   └── unifiedOpenAIScheduler.js      # OpenAI 统一调度器（粘性会话 + 0-RTT L1 缓存）
│   ├── account/
│   │   ├── claudeAccountService.js
│   │   ├── claudeConsoleAccountService.js
│   │   ├── openaiAccountService.js
│   │   └── openaiResponsesAccountService.js
│   ├── apiKeyService.js                   # API Key 鉴权缓存、异步折叠用量/费用记账
│   └── pricingService.js                  # 紧凑堆内存定价表与缓存单价解析
├── models/redis.js                        # Redis 客户端与 (hashKey, field) 增量折叠批量计数器
├── validators/clients/                    # 纯协议头客户端校验（claudeCodeValidator, codexCliValidator）
└── utils/
    ├── fastJsonEnvelope.js                # 零分配 Buffer 顶层 JSON 扫描器与字节级切片拼接
    ├── hotPathCache.js                    # 进程内写穿微缓存（粘性会话 / API Key / Token / 临时不可用状态）
    ├── sseParser.js                       # IncrementalSSEParser 增量流式事件解析
    ├── proxyHelper.js                     # LIFO Keep-Alive HTTP/HTTPS/SOCKS 代理连接池
    └── logger.js                          # 布尔门控零分配日志与 64 KB 缓冲文件流
config/config.js                           # 主配置（由 config.example.js 复制生成）
scripts/                                   # 运维管理脚本与 bench-hotpath.js 压测工具
cli/                                       # CLI 管理工具
web/admin-spa/                             # Vue 3 + Pinia + Element Plus + Tailwind CSS 管理界面
```

## 核心性能与安全约束

- **禁止回退热路径优化**：
  - 转发层必须使用原生 `http`/`https` 流式请求与 `proxyHelper` 连接池，禁止在热路径重新引入 `axios`。
  - 上游响应 `200 OK` 开始流式传输后必须立即清空 `req.rawBody` 引用以保证 `0 MB` 请求体驻留。
  - 响应流在 `res.end()` 完成后再异步执行 `recordUsage` 与成本落盘，禁止阻塞客户端尾包延迟。
  - `logger.api()` 与 `logger.database()` 默认受 `LOG_LEVEL=debug || LOG_VERBOSE_API=true` 门控，切勿在每请求热路径无条件拼接大字符串日志。
- **安全约束**：
  - OAuth `accessToken`、`refreshToken` 及凭据必须使用 AES 加密存储于 Redis。
  - API Key 必须以 SHA-256 哈希存储，禁止明文落盘；日志输出须经 `tokenMask.js` 脱敏。
  - 客户端断开时必须通过 `AbortController` / 请求销毁钩子释放上游连接与并发租约。

## 开发规范

### 代码风格

- **无分号**、**单引号**、**100 字符行宽**、**尾逗号 `none`**、**箭头函数参数始终加括号**
- 强制 `const`（`no-var`、`prefer-const`）与严格相等（`eqeqeq`），未使用参数以 `_` 前缀命名
- 提交前必须通过 `npm run lint:check` 与 `npm run format:check`

### 常用命令

```bash
npm install && npm run setup                   # 初始化依赖与管理员凭据
npm run dev                                    # 开发模式（nodemon）
npm test                                       # 运行全量 Jest 测试（tests/）
npm test -- <文件名>                            # 运行指定测试套件
npm run lint                                   # ESLint 检查并自动修复
npm run lint:check                             # ESLint 严格检查
npm run format                                 # Prettier 格式化后端代码
npm run format:check                           # Prettier 格式校验
npm run build:web                              # 构建前端管理界面（web/admin-spa/dist）
node --expose-gc scripts/bench-hotpath.js      # 运行端到端热路径吞吐与 CPU/内存基准压测
```
