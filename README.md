# CC Relay

<div align="center">

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-18+-green.svg)](https://nodejs.org/)
[![Redis](https://img.shields.io/badge/Redis-6+-red.svg)](https://redis.io/)
[![Release Pipeline](https://github.com/lusipad/cc-relay/actions/workflows/auto-release-pipeline.yml/badge.svg)](https://github.com/lusipad/cc-relay/actions/workflows/auto-release-pipeline.yml)
[![GHCR](https://img.shields.io/badge/GHCR-ghcr.io%2Flusipad%2Fcc--relay-blue)](https://github.com/lusipad/cc-relay/pkgs/container/cc-relay)

**极简、极致性能的 Claude Code & OpenAI Codex 原生零拷贝直通中继服务**

[English](README_EN.md) • [Releases](https://github.com/lusipad/cc-relay/releases) • [Issues](https://github.com/lusipad/cc-relay/issues)

</div>

---

## 项目定位

本项目专注于为 **Claude Code** 与 **OpenAI Codex CLI** 提供**纯粹、超低开销的原生直通中继层（Pure Native Pass-Through Relay）**：

- **零协议转换、零提示词篡改**：不内置任何伪造系统提示词，不改写或重命名客户端工具链（Tools / MCP），不截断推理参数，不做跨模型协议桥接，100% 保持官方客户端原生行为与上游 Prompt Cache 命中率。
- **聚焦两大核心生态**：仅保留 **Claude**（官方 OAuth / Console API）与 **OpenAI**（ChatGPT Codex OAuth / Responses API）原生通道，彻底剔除无关平台冗余依赖。
- **极致性能与超低资源占用**：在 250 KB+ 多轮工具调用真实负载下实现 **`>10.9×`** 热路径吞吐提升（较传统多渠道旧版提升 **`>22×`**），单核即可轻松支撑数百并发流式会话。

> [!WARNING]
> **免责声明**：本项目仅供个人技术学习与团队内部研究使用。请在使用前仔细阅读 Anthropic 与 OpenAI 的服务条款，使用本项目产生的一切账户与合规风险由使用者自行承担。

---

## 核心架构与性能特性

### 1. 10× 零解析热路径（Zero-Parse & Zero-Copy）

- **原始字节级信封扫描（`fastJsonEnvelope`）**：中继路由跳过 `express.json()` 全量反序列化，直接在原始 `Buffer` 上通过 SIMD `Buffer#indexOf` 提取顶层路由字段（`model`、`stream`、`service_tier` 等），并在需要对齐共享账号 `metadata.user_id` 或 Codex `store: false` 时采用 `Buffer.concat` 字节切片直通，**热路径 `0` 次 `JSON.parse`、`0` 次 `JSON.stringify`**。
- **原生流式背压转发**：彻底移除转发层 `axios` 与 `compression` 中间件，基于 Node.js 原生 `http`/`https.request` + LIFO Keep-Alive 连接池实现 `pause`/`drain` 流控直通；上游返回 `200 OK` 瞬间释放请求 `rawBody`，**长时 SSE 流式传输期间请求体内存驻留为 `0 MB`**。
- **0-RTT 微缓存与增量折叠批量计数**：粘性会话、API Key 映射、OAuth Token 采用进程内写穿微缓存；高频 Token 用量与费用计数按 `(hashKey, field)` 在内存折叠累加后通过单次 Pipeline 异步落盘，单请求平均仅需 **`~2.5` 次 Redis RTT**（较传统实现减少 **98%**）。
- **零分配门控日志**：热路径调试日志具备布尔级短路门控（`~18 ns`），文件日志采用 64 KB 缓冲流异步刷盘，消除小包高并发下的磁盘与序列化瓶颈。

### 2. 多账户调度与运营管理

- **会话粘性调度（Sticky Session）**：同一对话自动锁定同一上游账户，最大化利用 Claude / OpenAI 上游 Prompt Caching 降低额度消耗与首字延迟。
- **故障自愈与并发排队**：自动识别上游 `429` / `529` 限流与过载窗口并临时隔离问题账号；基于零定时器共享时间轮的并发租约队列，避免瞬时突发请求直接失败。
- **多租户 API Key 与精准计费**：签发独立 `cr_` 前缀 API Key，支持按日/周/总额度、并发度、模型黑名单与客户端类型精细管控，实时统计缓存创建/命中及官方等价成本。
- **现代化精简管理后台**：内置 Vue 3 + Tailwind CSS 响应式管理面板（支持深色模式），一站式完成 OAuth 授权登录、账号池监控与密钥发卡。

---

## 支持通道与原生端点

| 通道类型                  | 账户类型标识       | 适用上游                                 | 原生直通路由                                                                                                                                                                                                                           |
| :------------------------ | :----------------- | :--------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Claude Official OAuth** | `claude`           | Claude Pro / Max 官方订阅 OAuth          | `POST /api/v1/messages`（兼容 `/claude/v1/messages`、`/v1/messages`）<br>`POST /api/v1/messages/count_tokens`<br>`GET /api/v1/models`                                                                                                  |
| **Claude Console API**    | `claude-console`   | Anthropic Console API / 兼容端点         | 同上（由统一 Claude 调度器按账号池/专属绑定自动路由）                                                                                                                                                                                  |
| **OpenAI Codex OAuth**    | `openai`           | ChatGPT Plus / Pro Codex OAuth           | `POST /openai/responses`（兼容 `/openai/v1/responses`，含原生 `image_generation` 工具）<br>`POST /openai/responses/compact`（兼容 `/openai/v1/responses/compact`）<br>`POST /openai/transcribe` & `POST /openai/v1/images/generations` |
| **OpenAI Responses API**  | `openai-responses` | OpenAI Platform Responses API / 兼容端点 | 上述全部 + `POST /openai/v1/audio/{transcriptions,translations,speech}`<br>`POST /openai/v1/images/{generations,edits}`<br>`WSS /openai/v1/realtime`（服务端全代理双向语音，内置并发租约/时长保护/实时扣费熔断；拦截 WebRTC 防漏 IP）  |

---

## 快速部署

**最低环境要求**：1 核 CPU / 512 MB 内存（推荐 1 GB+）、Node.js `18+`、Redis `6+`。

### 方式一：Docker Compose 部署（推荐）

镜像由 GitHub Actions 自动构建并发布至 GHCR（原生支持 `linux/amd64` 与 `linux/arm64`）：

```bash
git clone https://github.com/lusipad/cc-relay.git
cd cc-relay

# 配置必填密钥（JWT_SECRET 至少 32 位，ENCRYPTION_KEY 固定 32 位）
export JWT_SECRET=$(openssl rand -hex 32)
export ENCRYPTION_KEY=$(openssl rand -hex 16)

# 拉取预构建 GHCR 镜像并启动服务与 Redis
docker compose pull
docker compose up -d
```

服务启动后：

- 初次生成的管理员账号密码位于 `./data/init.json`（也可通过环境变量 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 预设）。
- 管理面板地址：`http://<服务器IP>:3000/web`

### 方式二：一键脚本部署（Linux / macOS）

```bash
curl -fsSL https://raw.githubusercontent.com/lusipad/cc-relay/main/scripts/manage.sh -o manage.sh
chmod +x manage.sh
./manage.sh install
```

安装后可通过 `crs start | stop | restart | status | update` 快捷管理服务。

### 方式三：手动源码部署

```bash
git clone https://github.com/lusipad/cc-relay.git
cd cc-relay

npm ci
cp config/config.example.js config/config.js
cp .env.example .env
# 编辑 .env 填入 JWT_SECRET、ENCRYPTION_KEY 与 REDIS_* 配置

npm run setup          # 初始化管理员凭据至 data/init.json
npm run install:web    # 安装前端依赖
npm run build:web      # 构建管理面板静态产物
npm start              # 启动服务（默认监听 0.0.0.0:3000）
```

### 生产环境 Nginx 反向代理配置（重要）

若在服务前部署 Nginx / OpenResty，务必开启 `underscores_in_headers on`（保留 Codex `session_id` 头以命中粘性会话缓存）、关闭 `proxy_buffering`（保证 SSE 零缓冲首字输出）并透传 WebSocket `Upgrade` 头（用于 `/openai/v1/realtime` 双向语音）：

```nginx
server {
    listen 443 ssl http2;
    server_name your-relay.example.com;

    # 关键：允许客户端透传带下划线的请求头（如 Codex 的 session_id）
    underscores_in_headers on;
    client_max_body_size 60m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        # WebSocket 支持（Realtime 实时语音）
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # 关键：关闭反代响应缓冲，确保 SSE 与音频流零延迟直通
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }
}
```

（在 `http {}` 块中配置：`map $http_upgrade $connection_upgrade { default upgrade; '' close; }`）

---

## 客户端接入指南

在管理后台创建 `cr_` 开头的 API Key 后，按官方客户端原生方式接入即可：

### 1. Claude Code

```bash
export ANTHROPIC_BASE_URL="https://your-relay.example.com/api"
export ANTHROPIC_AUTH_TOKEN="cr_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
claude
```

或在 `~/.claude/settings.json` 中持久化配置：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://your-relay.example.com/api",
    "ANTHROPIC_AUTH_TOKEN": "cr_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
  }
}
```

### 2. OpenAI Codex CLI

在 `~/.codex/config.toml` 中配置自定义 Provider 指向中继服务的 `/openai` 路径：

```toml
model_provider = "crs"

[model_providers.crs]
name = "CC Relay (OpenAI Responses)"
base_url = "https://your-relay.example.com/openai"
env_key = "CRS_OPENAI_API_KEY"
wire_api = "responses"
```

设置环境变量并启动：

```bash
export CRS_OPENAI_API_KEY="cr_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
codex
```

---

## 常用环境变量

| 变量名                      | 必填 | 默认值               | 说明                                              |
| :-------------------------- | :--: | :------------------- | :------------------------------------------------ |
| `JWT_SECRET`                |  是  | -                    | 管理后台会话签名密钥（建议 ≥ 32 字符随机串）      |
| `ENCRYPTION_KEY`            |  是  | -                    | Redis 敏感凭据 AES 加密密钥（固定 32 字符）       |
| `REDIS_HOST` / `REDIS_PORT` |  否  | `127.0.0.1` / `6379` | Redis 地址与端口（`REDIS_PASSWORD` 可选）         |
| `PORT` / `HOST`             |  否  | `3000` / `0.0.0.0`   | HTTP 监听端口与绑定地址                           |
| `API_KEY_PREFIX`            |  否  | `cr_`                | 客户端 API Key 前缀                               |
| `REQUEST_MAX_SIZE_MB`       |  否  | `60`                 | 单请求最大允许体积（MB）                          |
| `LOG_LEVEL`                 |  否  | `info`               | 日志级别（`error` / `warn` / `info` / `debug`）   |
| `LOG_VERBOSE_API`           |  否  | `false`              | 设为 `true` 时开启逐请求 API / Redis 详细追踪日志 |

更多可选参数详见 [`.env.example`](.env.example)。

---

## 开发、测试与基准压测

```bash
npm run dev                                    # 本地热重载开发模式
npm test                                       # 运行全量 Jest 测试套件
npm run lint:check                             # ESLint 静态检查
npm run format:check                           # Prettier 格式检查
node --expose-gc scripts/bench-hotpath.js      # 运行多轮大包端到端 10× 热路径基准压测
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
