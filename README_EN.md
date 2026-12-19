# Claude / Codex Relay

This fork of [Claude Relay Service v1.1.316](https://github.com/Wei-Shaw/claude-relay-service/tree/71117dda85eb49c218bfc0809dc39451ebe64fac) serves Claude Code and Codex over HTTP and SSE. It retains Claude OAuth, Claude Console, Codex OAuth and OpenAI Responses accounts. Other provider endpoints and standalone image generation have been removed. The Codex permission remains `openai` for compatibility, including GPT and o-series models that the upstream account can use.

## Linux installation

Use Node.js 24, npm, Bash, GNU tar, gzip and a standalone Redis 7 database with Lua support. The default destination is an empty DB 0 at 127.0.0.1:6379. From a fresh checkout run the installer as an unprivileged user.

```sh
bash scripts/install-linux.sh
cat data/init.json
```

The installer checks Redis, installs production dependencies, extracts the included admin build and waits for readiness. Keep the credentials and generated .env private. Use `--no-start` to skip background startup. For an external service manager run `node src/app.js` in the repository root. Otherwise use `node scripts/manage.js status`, `node scripts/manage.js stop` and `node scripts/manage.js start -d`.

Open [admin login](http://127.0.0.1:3000/admin-next/login), add an authorized upstream and issue a relay key. Use `/api` for Claude Code and `/openai` for Codex. See the [Linux guide](README.md) for SSH forwarding, the optional Codex profile, credential handling and build instructions.

## Upgrade

Back up Redis, data, configuration and secrets. Test on a copy with the original encryption and JWT keys. Check provider assignments and client restrictions before switching. The service keeps historical usage data. The example and Compose host binding default to loopback. Build from this checkout to keep the changes, including the admin UI. Avoid upstream installers and auto-updaters.

See the [benchmark notes](docs/performance.md), [raw measurements](docs/bench-results.json) and [MIT license](LICENSE).
