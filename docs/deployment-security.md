# Deployment, OAuth 2.1, and security

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

The default [Compose stack](../docker-compose.yml) publishes Brain on `127.0.0.1:8787`. **Anyone who can reach a `local_open` server can act as an admin**, including running shell steps, managing connectors and exporting memory. Enable `secured` before sharing access.

## Deployment modes

| Mode | Settings | Compose command |
| --- | --- | --- |
| **Localhost only** | `BRAIN_BIND_HOST=127.0.0.1`, `AUTH_MODE=local_open` | `docker compose up -d --build` |
| **LAN / Tailscale** | `AUTH_MODE=secured`, `ADMIN_PASSCODE`, the intended interface address in `BRAIN_BIND_HOST` and a reachable `PUBLIC_URL` | `docker compose up -d --build` |
| **Cloudflare Tunnel** | Secured mode, public HTTPS URL and `CLOUDFLARE_TUNNEL_TOKEN`. Keep Brain on loopback. | `docker compose --profile tunnel up -d --build` |
| **Caddy** | Secured mode, public HTTPS URL and `BRAIN_DOMAIN`. Keep Brain on loopback. | `docker compose --profile caddy up -d --build` |

### Prepare the host

1. Copy [`.env.example`](../.env.example) to `.env`. Choose a unique `POSTGRES_PASSWORD` before initializing a fresh database. Keep `DATABASE_URL` consistent or remove that assignment to use the URL Compose builds. Changing the initialization settings on an existing volume does not rotate its database password.
2. Set `AUTH_MODE=secured` and a strong, unique `ADMIN_PASSCODE`. The server rejects a missing passcode or fewer than 12 characters after trimming in secured mode. Use `PUBLIC_URL=https://brain.example.com` with your actual hostname and no `/mcp` suffix.
3. Review the `brain` volume mounts. Compose shares the host's `.local` and `/usr/local/bin` read-only, plus `.claude` and `.claude.json` with write access. Check the resolved home directory and use a dedicated account for any CLI credentials accessible to workflows.
4. Choose the network path. For direct access, restrict the published address and firewall to the intended clients. Use an encrypted connection for credentials. For [Cloudflare Tunnel](../cloudflared/README.md), point the tunnel at `http://brain:8787`. For [Caddy](../caddy/Caddyfile), point DNS at the host and make ports 80 and 443 reachable for the proxy.

`BRAIN_BIND_HOST` controls the host port published by Compose. When you run the Rust binary directly it listens on `0.0.0.0`. The server allows browser origins for `PUBLIC_URL`, local loopback on the server port and port 5173, and any additional origins in `CORS_ALLOW_ORIGINS`. Use a comma-separated list of exact origins. CORS governs browser access and leaves command-line clients unaffected.

### Check access before connecting agents

After starting the selected profile, run these checks without a token. Substitute your public URL.

```sh
curl -fsS https://brain.example.com/api/health
curl -fsS https://brain.example.com/api/auth/me
curl -sS -o /dev/null -w '%{http_code}\n' https://brain.example.com/api/status
curl -fsS https://brain.example.com/.well-known/oauth-protected-resource
```

Expect `db: "connected"` and `pgvectorscale: true`, then `auth_mode: "secured"` and `authenticated: false`. The status request should return `401`. The advertised resource should use your public HTTPS host and end in `/mcp`. A successful health check alone proves only that the public health endpoint can query PostgreSQL.

## Security model in `AUTH_MODE=secured`

| Credential | Access |
| --- | --- |
| Admin session | `POST /api/auth/login` exchanges the passcode for a 30-day Bearer session. Changing the server passcode invalidates prior sessions. |
| API key | **Agent Setup** requests `mcp` and `api`. If issuing keys with `POST /api/auth/keys`, supply `scopes` explicitly. Omitting them grants `mcp`, `api` and `admin`. The creation response includes the secret once. |
| OAuth access token | An access token with `mcp`, `read` or `write` passes the MCP scope check. These scopes do not separate individual read and write tools. An OAuth token cannot act as an admin. |
| WebSocket ticket | `POST /api/auth/ws-ticket` issues a single-use ticket valid for 30 seconds. Connect to `/ws?ticket=…` and request a new ticket for each reconnect. |

Most [REST handlers](reference.md#rest-api-endpoints) accept any valid Bearer token, including an OAuth token. The [authentication code](../backend/src/auth.rs) checks specific scopes for MCP and admin operations. Treat each client as a trusted participant in the same workspace. The private flag controls default filtering. A caller with access to a thread can still retrieve its turns by ID.

**Admin operations** include key management, `/api/export`, `/api/restore`, connector configuration and manual sync, live MCP ingestion, Plaud OAuth start and exchange, and changes to workflow model profiles or database connections. The authenticated `/api/import` route also accepts Brain JSON and can update existing records. Only import snapshots you trust.

**Key rotation.** Revoke individual client keys in **Agent Setup**. A server-side `BRAIN_API_KEY` seeds an admin key at startup. [Database initialization](../backend/src/db.rs) reactivates the matching key if it is still configured. To retire it, remove or replace the server setting, recreate the service and revoke the old database entry.

### Workflows and connectors

- **Execution.** Shell commands, external CLI agents and related schedules require admin privileges. Test Step executes the selected node. Check commands, provider destinations and input data before running a template or enabling a schedule.
- **Database access.** The [SQL checks](../backend/src/workflow_providers.rs) restrict write mode, inline connection strings and certain internal tables to admins. Use read-only database credentials where possible. Authenticated users can run permitted queries against saved connections.
- **Secrets.** List responses mask configured secret fields. The database still contains provider credentials, connection strings and connector configuration needed at runtime. Protect database dumps, host mounts, `.env`, copied setup snippets and workflow output.
- **Data transfers.** Remote embedding, enrichment, model and search providers receive the input needed for their requests. Enabled connectors can sync in the background. Review the [environment settings](reference.md#environment-variables) before loading sensitive material.

## Built-in OAuth 2.1 server

Brain issues tokens for incoming MCP clients. Outbound Microsoft 365, Gmail and Plaud authorization uses separate [connector routes](reference.md#connectors-import-and-backup).

| Endpoint | Behavior |
| --- | --- |
| `GET /.well-known/oauth-protected-resource` | Advertises the MCP resource, authorization server and supported scopes. |
| `GET /.well-known/oauth-authorization-server` | Advertises registration, authorization, token exchange and `S256` PKCE. |
| `POST /oauth/register` | Registers a client with HTTPS or loopback HTTP redirect URIs. Fragments are rejected. |
| `GET/POST /oauth/authorize` | Displays consent and checks the registered redirect URI. Secured mode requires the admin passcode. An authorization code expires after 10 minutes. |
| `POST /oauth/token` | Exchanges the single-use code and PKCE verifier for a 24-hour access token and a 30-day refresh token. Refresh rotates the refresh token. |

Check [`oauth.rs`](../backend/src/oauth.rs) for client authentication and redirect validation. When the configured URL is local, discovery can derive the advertised address from the host and forwarded protocol. Verify the returned URLs through your actual proxy.

## Backups and disaster recovery

| Goal | What to retain |
| --- | --- |
| Readable conversation archive | Markdown export with thread titles, goals, summaries and turn text. |
| Transfer memories and graph data | Brain JSON with topics, threads, turns, graph nodes, edges and memory-to-node links. The worker rebuilds embeddings for new or changed content. |
| Recover the full installation | A PostgreSQL backup of the entire database, deployment settings and any external files or credentials you depend on. The `brain_pgdata` volume holds database state. `brain_models` caches model files. |

**Review exports before sharing.** By default the [export handler](../backend/src/import_export.rs) filters private threads and turns. JSON still includes all topics, graph nodes and graph edges. Setting `include_private=true` includes private conversation text as well.

Brain JSON omits project and workspace records, file blobs, workflows, schedules, connectors, credentials and run history. Some memories reference connector, project or workspace IDs. Restoring them to a database missing those records can fail a foreign-key check.

For a secured server, set `BRAIN_URL` to the base URL and load an admin Bearer token into `BRAIN_ADMIN_TOKEN` in the current shell. Save this example's private snapshot outside the repository.

```sh
curl -fsS -H "Authorization: Bearer $BRAIN_ADMIN_TOKEN" \
  "$BRAIN_URL/api/export?format=json&include_private=true" \
  -o brain-backup.json
```

Test recovery in an isolated instance first. Verify `RESTORE_URL` and use a separate token for that target. Restore merges records by identity and can overwrite matching turns or handoffs. Back up the target before applying a snapshot.

```sh
curl -fsS -H "Authorization: Bearer $RESTORE_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' --data-binary @brain-backup.json \
  "$RESTORE_URL/api/restore"
```

Check the response counts, inspect a known thread and graph link, then watch `GET /api/status` until the embedding queue drains. Confirm workspace files and workflow definitions separately when testing a full database recovery.
