# Security Policy

## Supported Versions

Security fixes are released on the rolling `main` branch and tagged `v1.1.x` releases. Always run the latest release image (`ghcr.io/lusipad/claude-relay-service:latest`).

| Version                  | Supported |
| :----------------------- | :-------: |
| Latest `v1.1.x` (`main`) |    ✅     |
| Older snapshots          |    ❌     |

## Security Practices

- Keep `JWT_SECRET` (≥ 32 random bytes) and `ENCRYPTION_KEY` (exact 32 bytes) private and never commit `.env` or `config/config.js`.
- Do not expose Redis (`6379`) to public networks; bind the relay behind TLS (Nginx / Caddy / Cloudflare) in production.

## Reporting a Vulnerability

Please report security vulnerabilities privately via [GitHub Security Advisories](https://github.com/lusipad/claude-relay-service/security/advisories/new) rather than opening a public issue.
