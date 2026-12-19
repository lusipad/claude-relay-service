# Claude / Codex 管理端

前端使用 Vue 3 和 Vite。保留 Claude OAuth、Claude Console、Codex OAuth 和 OpenAI Responses 四类账户。部署及迁移参见[项目说明](../../README.md)。

## 本地开发

先在项目根目录启动后端。在 `web/admin-spa` 目录执行以下命令。

```sh
npm ci
npm run dev
```

开发地址默认为 [http://localhost:3001/admin/](http://localhost:3001/admin/)。若后端运行在其他地址，可在 `.env.development.local` 设置 `VITE_API_TARGET`。开发代理会移除 `/webapi` 前缀。

## 构建和验证

```sh
npm run build
npx playwright install chromium
node tests/relay-ui.mjs
node tests/relay-ui.mjs --measure
```

生产文件生成在 `dist/`，由 Express 通过 [http://localhost:3000/admin-next/](http://localhost:3000/admin-next/) 提供。浏览器测试会拦截请求并返回模拟数据。指定 `CHROMIUM_PATH` 可使用已安装的 Chromium。测量模式可在 `--measure` 后传入另一份已经构建的 `web/admin-spa` 目录，用同一组数据复测旧版。
