# Deployment, OAuth 2.1, and security

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Neural Workbench is designed to run zero-friction on localhost while hardening cleanly with a single mode toggle when exposed over a LAN, Tailnet, or the public internet for ChatGPT and Grok connectors.

## Deployment modes

| Mode | `.env` settings | Compose command | Best for |
| --- | --- | --- | --- |
| **Localhost only** | Defaults (`AUTH_MODE=local_open`, `BRAIN_BIND_HOST=127.0.0.1`) | `docker compose up -d --build` | Local Antigravity, Claude Code, Codex, Cursor, Claude Desktop |
| **LAN / Tailscale** | `BRAIN_BIND_HOST=0.0.0.0`, `PUBLIC_URL=http://<host>:8787`, `CORS_ALLOW_ORIGINS=...` | `docker compose up -d` | Sharing one Brain server across multiple workstations on a private network |
| **Remote HTTPS (Cloudflare Tunnel)** | `AUTH_MODE=secured`, `ADMIN_PASSCODE=...`, `PUBLIC_URL=https://brain.example.com`, `CLOUDFLARE_TUNNEL_TOKEN=...` | `docker compose --profile tunnel up -d --build` | ChatGPT & Grok remote MCP connectors with zero inbound ports |
| **Remote HTTPS (Caddy)** | `AUTH_MODE=secured`, `ADMIN_PASSCODE=...`, `BRAIN_DOMAIN=brain.example.com`, `PUBLIC_URL=https://brain.example.com` | `docker compose --profile caddy up -d --build` | Self-hosted VPS with automatic Let's Encrypt TLS |

## Security model in `AUTH_MODE=secured`

- **Fail-closed startup:** When `AUTH_MODE=secured`, `brain-server` refuses to start unless `ADMIN_PASSCODE` is set and at least 12 characters long. There is no hardcoded default passcode.
- **Constant-time verification:** Passcode login, OAuth `client_secret`, and PKCE `S256` verification use constant-time SHA-256 comparison.
- **Structured `AuthPrincipal` and scope enforcement:**
  - `AdminSession` (from `POST /api/auth/login`) and API keys carrying the `admin` scope may manage `/api/auth/keys*`, `/api/export`, and `/api/restore`.
  - Delegated OAuth 2.1 `mcp`-only tokens can call `/mcp` tools/prompts/resources and read/write memories, but receive `403 Forbidden` on `/api/auth/keys*`, `/api/export`, and `/api/restore`—preventing credential escalation or bulk database exfiltration.
- **Explicit CORS allowlist:** Cross-origin browser access is restricted to `PUBLIC_URL`, local loopback ports, and `CORS_ALLOW_ORIGINS`.
- **Single-use WebSocket tickets:** In secured mode, the Web UI calls `POST /api/auth/ws-ticket` to obtain a 30-second single-use ticket for `/ws?ticket=...`, keeping long-lived Bearer tokens out of URLs and HTTP access logs.

## Built-in OAuth 2.1 server (ChatGPT, Grok, Claude connectors)

The server implements the full MCP authorization specification out of the box:

| Endpoint | Standard | Behavior |
| --- | --- | --- |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 | Advertises resource URL, authorization server, and Bearer support |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 | Advertises authorization, token, and DCR endpoints (`S256` PKCE) |
| `POST /oauth/register` | RFC 7591 | Dynamic Client Registration with strict `redirect_uri` validation (`https://` or loopback `http://`, no fragments or scriptable schemes) |
| `GET/POST /oauth/authorize` | OAuth 2.1 | Dark consent screen displaying HTML-escaped client name, scope, and `redirect_uri`; requires `ADMIN_PASSCODE` in secured mode and explicit approval |
| `POST /oauth/token` | OAuth 2.1 | Atomic single-use redemption of authorization codes and rotated refresh tokens inside PostgreSQL transactions; enforces `client_id`, `redirect_uri`, `S256` PKCE, and `client_secret` for confidential clients |

## Backups and disaster recovery

- **Logical snapshot (portable across hosts):**
  ```sh
  curl -fsS "http://127.0.0.1:8787/api/export?format=json&include_private=true" -o brain-backup.json
  ```
- **Idempotent restore:**
  ```sh
  curl -fsS -X POST http://127.0.0.1:8787/api/restore \
    -H "Content-Type: application/json" --data-binary @brain-backup.json
  ```
- **Database volume backup:** PostgreSQL data persists in the `brain_pgdata` Docker volume and cached ONNX models persist in `brain_models`.
