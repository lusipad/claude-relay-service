# Claude / Codex Relay

本分支基于 [Wei-Shaw/claude-relay-service v1.1.316](https://github.com/Wei-Shaw/claude-relay-service/tree/71117dda85eb49c218bfc0809dc39451ebe64fac)，保留 Claude Code 与 Codex 两条 HTTP 转发链路。管理端、账户调度、API Key、费用统计和队列沿用原有结构。[English](README_EN.md) · [性能数据和复现步骤](docs/performance.md) · [MIT 许可](LICENSE)

| 使用场景 | 账户 | 主要入口 |
| --- | --- | --- |
| Claude Code | Claude 官方 OAuth、Claude Console | `POST /api/v1/messages`、`POST /api/v1/messages/count_tokens`。也可用 `/claude` 前缀 |
| Codex | Codex OAuth、OpenAI Responses | `POST /openai/responses`、`POST /openai/responses/compact`。支持在 responses 前加 `v1/`，也可用 `/api` 前缀 |
| 兼容客户端 | 按模型名分流，仍检查 Key 的平台权限 | `POST /api/v1/chat/completions`、`POST /api/v1/completions`。也可用 `/openai` 前缀 |
| 模型列表 | 按权限过滤 | `GET /api/v1/models`、`GET /openai/v1/models` |

Claude 支持 `claude-*` 和 opus、sonnet、haiku 系列别名。Codex 通道沿用内部平台名 `openai`，接受 `codex`、`codex-*`、以 `gpt-` 加数字或 `o` 加数字开头的模型。实际可用模型取决于账户授权。通用路由对缺少模型或未知系列返回 400。已移除其他供应商的转发和管理入口，以及独立图片生成入口。这里提供 HTTP 和 SSE 服务，未增加 WebSocket 端点。

## 全新安装

### 直接运行

建议使用 Node.js 24、npm 和独立的 Redis 7 实例。Redis 需要支持 Lua 脚本和多键操作。优先在本机回环地址测试。不要把真实凭据写入版本库。

```sh
cp config/config.example.js config/config.js
npm ci
npm run setup
```

若不存在 `.env`，初始化脚本会复制示例并生成随机密钥。检查 `.env` 中的 Redis 地址、端口、数据库编号及密码，按实际环境调整。妥善保管首次输出的管理员凭据及 `data/init.json`。已有环境请直接阅读下方迁移步骤。

```sh
# 源码部署时构建管理端。若解压包中已有 web/admin-spa/dist/index.html，可跳过这两行
npm ci --prefix web/admin-spa
npm run build:web
npm start
```

### Docker Compose

在新目录执行 `cp .env.example .env`，替换其中的 `JWT_SECRET` 和 `ENCRYPTION_KEY`。可分别运行一次 `openssl rand -hex 32` 生成两组独立的随机值。保持 `BIND_HOST=127.0.0.1` 即可仅供本机使用。内置 Redis 仅在容器网络中提供服务，默认未设置密码，保持 `REDIS_PASSWORD` 为空。此部署从当前目录构建本地镜像。

```sh
docker compose up -d --build claude-relay
docker compose ps
```

### 开始使用

访问 [健康检查](http://127.0.0.1:3000/health) 和 [管理界面](http://127.0.0.1:3000/admin-next/)。管理员初始信息保存在 `data/init.json`。登录后添加授权账户，创建对应权限的中转 Key，再配置客户端。对外开放前应配置 HTTPS、访问控制和反向代理的流式转发，避免代理缓冲 SSE。

Claude Code 的环境变量示例

```sh
export ANTHROPIC_BASE_URL="http://127.0.0.1:3000/api"
export ANTHROPIC_AUTH_TOKEN="<Claude 中转 Key>"
```

Codex 可将中转 Key 放在环境变量 `CRS_API_KEY` 中，再合并以下配置到客户端的 `config.toml`。保留已有的可用模型设置。

```toml
model_provider = "crs"

[model_providers.crs]
name = "Claude Codex Relay"
base_url = "http://127.0.0.1:3000/openai"
wire_api = "responses"
env_key = "CRS_API_KEY"
```

## 从原版迁移

1. 备份原有 Redis、`.env`、`config/config.js`、`data/` 及部署配置。先在副本上验证，避免两套服务同时处理同一份生产数据。
2. 沿用原有 `ENCRYPTION_KEY` 和 `JWT_SECRET`，对照示例合并自定义配置。不要重新初始化旧部署。Compose 默认只绑定本机，原有远程访问场景需核实 `BIND_HOST`。容器内服务仍监听所有接口。
3. 检查已绑定下线平台的 Key、分组、模型限制及客户端限制。按需重新分配授权。此分支没有批量清除旧账户或历史用量的操作，部分历史统计和计价数据仍含旧平台名称。
4. 从本代码构建并在副本上验证鉴权、流式请求、专属账户、限额、费用及管理员登录。切换前保留原镜像和配置。回滚时暂停流量，核对切换后的新增用量，再恢复原程序和必要的数据。
5. 避免直接运行原版一键安装、更新脚本或下载上游 `web-dist` 产物，这些操作可能覆盖本分支的改动。

## 验证

```sh
export REDIS_SERVER_BIN="$(command -v redis-server)"
npm test -- --runInBand --testTimeout=30000 --forceExit
npm run bench:relay -- claude
npm run bench:relay -- codex
```

压测使用临时 Redis 和本地模拟上游，无需真实账户。未设置 `REDIS_SERVER_BIN` 时，部分集成测试会跳过。建议先完成管理端构建，再运行测试以覆盖 SPA 路由。[完整方法与限制](docs/performance.md)
