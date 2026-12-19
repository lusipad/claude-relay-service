# Claude / Codex Relay

This fork of [Claude Relay Service v1.1.316](https://github.com/Wei-Shaw/claude-relay-service/tree/71117dda85eb49c218bfc0809dc39451ebe64fac) serves Claude Code and Codex over HTTP and SSE. It retains Claude OAuth, Claude Console, Codex OAuth and OpenAI Responses accounts. Other provider endpoints and standalone image generation have been removed. The Codex permission remains `openai` for compatibility, including GPT and o-series models that the upstream account can use.

## New installation

Use Node.js 24 and standalone Redis 7 with Lua support. From a clean directory run the following commands.

```sh
cp config/config.example.js config/config.js
npm ci
npm run setup
# Review .env and configure the Redis connection.
npm ci --prefix web/admin-spa
npm run build:web
npm start
```

Setup creates random secrets when no .env exists. Keep the credentials in `data/init.json` private. The source archive includes a prebuilt admin UI so its two build steps are optional. Open [the admin UI](http://127.0.0.1:3000/admin-next/) and create an account and a relay API key. Check [service health](http://127.0.0.1:3000/health). Use `/api` as the Claude base URL and `/openai` as the Codex Responses base URL. See the [Chinese guide](README.md) for client snippets and Compose instructions.

## Upgrade

Back up Redis, data, configuration and secrets. Test on a copy with the original encryption and JWT keys. Check provider assignments and client restrictions before switching. The service keeps historical usage data. The example and Compose host binding default to loopback. Build from this checkout to keep the changes, including the admin UI. Avoid upstream installers and auto-updaters.

See the [benchmark notes](docs/performance.md), [raw measurements](docs/bench-results.json) and [MIT license](LICENSE).
