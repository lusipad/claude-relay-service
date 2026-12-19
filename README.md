# Claude / Codex Relay

本分支基于 [Wei-Shaw/claude-relay-service v1.1.316](https://github.com/Wei-Shaw/claude-relay-service/tree/71117dda85eb49c218bfc0809dc39451ebe64fac)，保留 Claude Code 与 Codex 两条 HTTP 转发链路。管理端、账户调度、API Key、费用统计和队列沿用原有结构。[English](README_EN.md) · [性能数据和复现步骤](docs/performance.md) · [MIT 许可](LICENSE)

| 使用场景 | 账户 | 主要入口 |
| --- | --- | --- |
| Claude Code | Claude 官方 OAuth、Claude Console | `POST /api/v1/messages`、`POST /api/v1/messages/count_tokens`。也可用 `/claude` 前缀 |
| Codex | Codex OAuth、OpenAI Responses | `POST /openai/responses`、`POST /openai/responses/compact`。支持在 responses 前加 `v1/`，也可用 `/api` 前缀 |
| 兼容客户端 | 按模型名分流，仍检查 Key 的平台权限 | `POST /api/v1/chat/completions`、`POST /api/v1/completions`。也可用 `/openai` 前缀 |
| 模型列表 | 按权限过滤 | `GET /api/v1/models`、`GET /openai/v1/models` |

Claude 支持 `claude-*` 和 opus、sonnet、haiku 系列别名。Codex 通道沿用内部平台名 `openai`，接受 `codex`、`codex-*`、以 `gpt-` 加数字或 `o` 加数字开头的模型。实际可用模型取决于账户授权。通用路由对缺少模型或未知系列返回 400。已移除其他供应商的转发和管理入口，以及独立图片生成入口。这里提供 HTTP 和 SSE 服务，未增加 WebSocket 端点。

## Linux 原生安装

需要 Git、Bash、tar、gzip、Node.js 18 以上、npm 和支持 Lua 的单机 Redis。验证环境为 Debian 13、Node.js 24.24.0、Redis 7.2.7。推荐使用仍受维护的 Node.js 24。以下命令用于新部署，已有实例请先看下方迁移说明。

### 1. 准备运行环境

以下示例适合使用 apt 和 systemd 的 Debian 或 Ubuntu。如果已经安装 Node.js 和 Redis，只需核对版本及连接。

```bash
sudo apt-get update
sudo apt-get install -y git nodejs npm redis-server tar gzip
sudo systemctl enable --now redis-server
node --version
redis-cli ping
```

检查 Node.js 主版本至少为 18，Redis 应返回 `PONG`。如果发行版提供的 Node.js 较旧，先安装 [Node.js 24](https://nodejs.org/en/download)。默认连接 `127.0.0.1:6379` 的 DB 0，首次安装只使用空库。不要清空其他应用的数据库。如需指定连接，先准备项目根目录的 `.env`，填写 `REDIS_HOST`、`REDIS_PORT`、`REDIS_DB` 和必要的 `REDIS_PASSWORD`，同时设置两组独立的随机 `JWT_SECRET` 和 `ENCRYPTION_KEY`。可用 `node -p "require('node:crypto').randomBytes(32).toString('hex')"` 分别生成。

### 2. 安装并启动

使用普通 Linux 用户执行。请保留安装目录，服务在该目录读取配置、写入日志和管理员信息。

```bash
git clone --depth 1 --branch perf/claude-codex https://github.com/lusipad/claude-relay-service.git
cd claude-relay-service
bash scripts/install-linux.sh
cat data/init.json
```

安装脚本安装后端生产依赖，检测 Redis，释放预构建管理端，首次生成 `.env` 及管理员登录信息，然后在后台启动并检查 `/health`。它不会在目标机上运行 Vite。它会保留已有的配置与凭据。运行中请先停止服务再更新依赖。**请勿公开 `.env`、`data/init.json` 或日志。**

### 3. 登录并添加上游

默认只监听 `127.0.0.1:3000`。若部署在远端服务器，在本地电脑另开终端，替换 SSH 用户和地址后执行并保持连接。

```bash
ssh -N -L 3000:127.0.0.1:3000 user@server
```

打开 [管理员登录](http://127.0.0.1:3000/admin-next/login)，输入 `data/init.json` 中的 `adminUsername` 和 `adminPassword`。然后在「账户管理 → 添加账户」选择自己有权使用的上游。

| 上游 | 账户选项 | API Key 方式填写的地址 |
| --- | --- | --- |
| Claude | Claude Console | `https://api.anthropic.com` |
| OpenAI | OpenAI → Responses | `https://api.openai.com/v1` |

也可以通过 Claude Code 或 OpenAI → Codex Cli 进行 OAuth 授权。请使用有相应模型权限的账户。在「API Keys → 创建新 Key」为客户端签发中转 Key，授予对应平台权限。上游凭据留在服务端。

### 4. 接入客户端

以下示例在客户端所在的 Bash 里执行。通过 SSH 隧道访问时同样使用回环地址。根据需要选择一种。命令提示粘贴时输入新创建的中转 Key。

**Claude Code**

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:3000/api"
read -rsp 'Claude 中转 Key > ' ANTHROPIC_AUTH_TOKEN
echo
export ANTHROPIC_AUTH_TOKEN
claude
```

**Codex CLI**（使用独立配置文件的版本）

将仓库中的 [crs-local.config.toml](config/crs-local.config.toml) 放到客户端的 Codex 用户配置目录。以下命令从客户端的本仓库根目录执行。若客户端没有检出仓库，直接下载该文件放入相同位置即可。详细说明见 [Codex 配置文档](https://learn.chatgpt.com/docs/config-file/config-advanced)。

```bash
mkdir -p "${CODEX_HOME:-$HOME/.codex}"
cp -n config/crs-local.config.toml "${CODEX_HOME:-$HOME/.codex}/crs-local.config.toml"
read -rsp 'Codex 中转 Key > ' CRS_API_KEY
echo
export CRS_API_KEY
codex --profile crs-local
```

按需通过 `--model` 指定该上游账户实际支持的模型。已有同名配置时，先核对其地址。配置文件不包含密钥，直接运行 `codex` 仍使用原有默认配置。向客户端发送「只回复 OK」，然后在中转端查看用量或请求记录，可核对真实转发是否成功。

### 日常管理

在服务器安装目录执行以下命令。

```bash
node scripts/manage.js status
node scripts/manage.js stop
node scripts/manage.js start -d
```

默认后台进程可以在退出 SSH 后继续运行，不会自动配置开机启动。需要交给进程管理器时，使用 `bash scripts/install-linux.sh --no-start`，设置工作目录为仓库根目录，前台命令为 `node src/app.js`。日志位于 `logs/service.log` 和 `logs/service-error.log`。

### 重新生成管理端资源

安装包中的 `resources/admin-spa.tar.gz` 来自本分支的前端代码。在开发机修改管理端后，使用以下命令更新预构建包，再部署到目标机。

```bash
npm ci --prefix web/admin-spa
npm run build:web
tar --format=ustar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -czf resources/admin-spa.tar.gz -C web/admin-spa dist
```

若在部署目录自行构建过管理端，安装脚本会保留该自定义版本。其他安装方式及升级时请先备份配置、Redis 和运行数据。

## 从原版迁移

1. 备份原有 Redis、`.env`、`config/config.js`、`data/` 及部署配置。先在副本上验证，避免两套服务同时处理同一份生产数据。
2. 沿用原有 `ENCRYPTION_KEY` 和 `JWT_SECRET`，对照示例合并自定义配置。不要重新初始化旧部署。原生安装通过 `HOST` 选择监听地址。默认只监听本机。
3. 检查已绑定下线平台的 Key、分组、模型限制及客户端限制。按需重新分配授权。此分支没有批量清除旧账户或历史用量的操作，部分历史统计和计价数据仍含旧平台名称。
4. 从本代码构建并在副本上验证鉴权、流式请求、专属账户、限额、费用及管理员登录。切换前保留原镜像和配置。回滚时暂停流量，核对切换后的新增用量，再恢复原程序和必要的数据。
5. 避免直接运行原版一键安装、更新脚本或下载上游 `web-dist` 产物，这些操作可能覆盖本分支的改动。

## 开发环境验证

在独立的开发目录安装完整依赖，再使用本机临时 Redis。生产部署只安装运行时依赖。

```sh
npm ci
export REDIS_SERVER_BIN="$(command -v redis-server)"
npm test -- --runInBand --testTimeout=30000 --forceExit
npm run bench:relay -- claude
npm run bench:relay -- codex
```

压测使用临时 Redis 和本地模拟上游，无需真实账户。未设置 `REDIS_SERVER_BIN` 时，部分集成测试会跳过。建议先完成管理端构建，再运行测试以覆盖 SPA 路由。[完整方法与限制](docs/performance.md)
