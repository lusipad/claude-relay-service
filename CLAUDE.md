# 维护说明

本分支支持 Claude 官方、Claude Console、Codex OAuth 和 OpenAI Responses。内部权限名为 `claude` 和 `openai`。平台定义、客户端校验、账户调度和管理端表单应同步修改。

## 代码入口

| 位置 | 职责 |
| --- | --- |
| `src/app.js`、`src/routes/` | Express 中间件、鉴权、原生及兼容接口、管理端静态资源 |
| `src/services/modelService.js`、`config/models.js` | 模型分流和前后端共用的模型目录 |
| `src/services/scheduler/`、`src/services/account/` | 专属、分组和共享账户调度。批量读取元数据后再获取目标凭据 |
| `src/services/relay/` | 上游请求、流式背压、断连取消和用量提取 |
| `src/models/`、`src/services/apiKeyService.js` | Redis 访问、限额和记账 |
| `web/admin-spa/` | Vue 管理端及浏览器模拟测试 |

## 改动后检查

- 按 [README](README.md) 安装并生成本地配置。不要提交凭据、日志或运行数据。
- 使用 `REDIS_SERVER_BIN` 指向本机的 Redis 可执行文件，执行 `npm test -- --runInBand --testTimeout=30000 --forceExit`。包含后台计时器的集成测试使用独立进程退出。
- 前端需执行 `npm run build:web`。在 `web/admin-spa` 中准备 Playwright Chromium 并执行 `node tests/relay-ui.mjs`。
- 修改计费或调度后复跑 [性能与一致性验证](docs/performance.md)。保留流式终止事件、Key 权限变更、专属账户边界、限流并发和旧版统计字段的覆盖。
