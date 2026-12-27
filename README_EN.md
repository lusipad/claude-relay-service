# CC Relay

<div align="center">

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-18+-green.svg)](https://nodejs.org/)
[![Redis](https://img.shields.io/badge/Redis-6+-red.svg)](https://redis.io/)
[![Release Pipeline](https://github.com/lusipad/cc-relay/actions/workflows/auto-release-pipeline.yml/badge.svg)](https://github.com/lusipad/cc-relay/actions/workflows/auto-release-pipeline.yml)
[![GHCR](https://img.shields.io/badge/GHCR-ghcr.io%2Flusipad%2Fcc--relay-blue)](https://github.com/lusipad/cc-relay/pkgs/container/cc-relay)

**Ultra-lightweight, zero-copy pure native pass-through relay for Claude Code & OpenAI Codex**

[简体中文](README.md) • [Releases](https://github.com/lusipad/cc-relay/releases) • [Issues](https://github.com/lusipad/cc-relay/issues)

</div>

---

## Overview

**CC Relay** is a streamlined, high-throughput native API relay built specifically for **Claude Code** and **OpenAI Codex CLI**:

- **Pure Native Pass-Through**: Zero protocol conversion, zero system-prompt injection, zero tool-definition renaming, and zero parameter truncation. Upstream behavior and native Prompt Caching work identically to direct official connections.
- **Focused Two-Ecosystem Scope**: Exclusively supports **Claude** (`claude` Official OAuth & `claude-console` Console API) and **OpenAI** (`openai` ChatGPT/Codex OAuth & `openai-responses` Responses API), removing legacy multi-provider bloat.
- **10× Hot-Path Performance**: Delivers **`>10.9×`** end-to-end throughput on realistic 250 KB+ multi-turn agent payloads (**`>22×`** faster than legacy CRS), cutting JavaScript CPU usage by **`12.4×`** (`~1.56 ms/req`) and Redis round-trips by **`98%`** (`~2.5 RTTs/req`).

> [!WARNING]
> **Disclaimer**: This project is provided strictly for educational and internal research purposes. Review Anthropic's and OpenAI's Terms of Service before use; you assume full responsibility for account and compliance risks.

---

## Key Architecture & Performance Highlights

- **Zero-Parse `Buffer` Envelope Scanner (`fastJsonEnvelope`)**: Relay routes bypass eager `express.json()` parsing and extract top-level routing fields (`model`, `stream`, `service_tier`) directly from the raw `Buffer` via SIMD `Buffer#indexOf`. Shared-account `metadata.user_id` alignment and Codex `store: false` injection use byte-level `Buffer.concat` splicing — **`0` `JSON.parse` and `0` `JSON.stringify` calls on the hot path**.
- **Native Streaming with Zero Payload Retention**: Uses native Node.js `http`/`https.request` with LIFO Keep-Alive socket pools and `pause`/`drain` backpressure (no `axios` or `compression` overhead on streaming routes). Request `rawBody` buffers are released immediately on upstream HTTP `200 OK`, keeping **`0 MB` of request payload retained during long SSE streams**.
- **0-RTT L1 Micro-Caches & Delta-Folding Redis Batcher**: Sticky sessions, API key lookups, and valid OAuth tokens use write-through in-memory caches (`hotPathCache`), while concurrent `HINCRBY`/`HINCRBYFLOAT` usage and cost counters fold in memory per `(hashKey, field)` and flush asynchronously in a single Redis pipeline after `res.end()`.
- **Multi-Account Scheduling & Cost Governance**: Session-sticky routing for maximum prompt-cache reuse, automatic `429`/`529` cooldown isolation, zero-timer lease-wheel concurrency queueing, per-key quotas/blacklists, and a streamlined Vue 3 + Tailwind CSS admin SPA.

---

## Supported Channels & Native Endpoints

| Channel                   | Account Type       | Upstream Target                            | Native Pass-Through Endpoints                                                                                                                                                                                                                  |
| :------------------------ | :----------------- | :----------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Claude Official OAuth** | `claude`           | Claude Pro / Max OAuth                     | `POST /api/v1/messages` (aliases: `/claude/v1/messages`, `/v1/messages`)<br>`POST /api/v1/messages/count_tokens`<br>`GET /api/v1/models`                                                                                                       |
| **Claude Console API**    | `claude-console`   | Anthropic Console API / Compatible         | Same as above (routed via unified Claude scheduler)                                                                                                                                                                                            |
| **OpenAI Codex OAuth**    | `openai`           | ChatGPT Plus / Pro Codex OAuth             | `POST /openai/responses` (alias: `/openai/v1/responses`, incl. native `image_generation` tool)<br>`POST /openai/responses/compact` (alias: `/openai/v1/responses/compact`)<br>`POST /openai/transcribe` & `POST /openai/v1/images/generations` |
| **OpenAI Responses API**  | `openai-responses` | OpenAI Platform Responses API / Compatible | All above + `POST /openai/v1/audio/{transcriptions,translations,speech}`<br>`POST /openai/v1/images/{generations,edits}`<br>`WSS /openai/v1/realtime` (server-proxied Realtime WS with lease/duration/quota guardrails; WebRTC blocked)        |

---

## Quick Start

**Requirements**: 1 vCPU / 512 MB RAM (1 GB+ recommended), Node.js `18+`, Redis `6+`.

### Option 1: Docker Compose (Recommended)

Multi-arch images (`linux/amd64`, `linux/arm64`) are published automatically to GitHub Container Registry:

```bash
git clone https://github.com/lusipad/cc-relay.git
cd cc-relay

export JWT_SECRET=$(openssl rand -hex 32)
export ENCRYPTION_KEY=$(openssl rand -hex 16)

docker compose pull
docker compose up -d
```

- Initial admin credentials are written to `./data/init.json` (or preset via `ADMIN_USERNAME` / `ADMIN_PASSWORD`).
- Admin Web UI: `http://<YOUR_SERVER_IP>:3000/web`

### Option 2: One-Line Management Script (Linux / macOS)

```bash
curl -fsSL https://raw.githubusercontent.com/lusipad/cc-relay/main/scripts/manage.sh -o manage.sh
chmod +x manage.sh
./manage.sh install
```

### Option 3: Manual Source Deployment

```bash
git clone https://github.com/lusipad/cc-relay.git
cd cc-relay

npm ci
cp config/config.example.js config/config.js
cp .env.example .env
# Edit .env and set JWT_SECRET, ENCRYPTION_KEY, and REDIS_* variables

npm run setup
npm run install:web
npm run build:web
npm start
```

### Production Nginx Reverse-Proxy Snippet

When running behind Nginx, enable `underscores_in_headers on` (preserves Codex's `session_id` header for sticky prompt caching), disable `proxy_buffering` (zero-latency SSE & audio streaming), and forward WebSocket `Upgrade` headers (for `/openai/v1/realtime`):

```nginx
# Inside http {}: map $http_upgrade $connection_upgrade { default upgrade; '' close; }
server {
    listen 443 ssl http2;
    server_name your-relay.example.com;

    underscores_in_headers on;
    client_max_body_size 60m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }
}
```

---

## Client Configuration

Issue a `cr_` API key in the Admin UI and point official clients directly to the native endpoints:

### Claude Code

```bash
export ANTHROPIC_BASE_URL="https://your-relay.example.com/api"
export ANTHROPIC_AUTH_TOKEN="cr_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
claude
```

### OpenAI Codex CLI

Configure `~/.codex/config.toml`:

```toml
model_provider = "crs"

[model_providers.crs]
name = "CC Relay (OpenAI Responses)"
base_url = "https://your-relay.example.com/openai"
env_key = "CRS_OPENAI_API_KEY"
wire_api = "responses"
```

Then export your key and launch Codex:

```bash
export CRS_OPENAI_API_KEY="cr_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
codex
```

---

## Development & Benchmarking

```bash
npm run dev                                    # Start dev server with nodemon
npm test                                       # Run all Jest test suites
npm run lint:check                             # Run ESLint verification
npm run format:check                           # Run Prettier verification
node --expose-gc scripts/bench-hotpath.js      # Run end-to-end 10x hot-path benchmark
```

---

## License

Released under the [MIT License](LICENSE).
