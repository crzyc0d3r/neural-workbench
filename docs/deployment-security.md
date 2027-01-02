# Deployment, OAuth 2.1, and security

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

The default [Compose stack](../docker-compose.yml) publishes Brain on `127.0.0.1:8787`. **Anyone who can reach a `local_open` server can act as an admin**, including running shell steps, managing connectors and exporting memory. Enable `secured` before sharing access. Brain serves one shared installation. Use separate installations if people, clients or projects require isolation.

For upgrades, monitoring, a PostgreSQL restore drill and recovery procedures, see [Operating Neural Workbench](operations.md).

### Decide who can share a server

| Situation | Starting point |
| --- | --- |
| One trusted operator on one machine | Loopback binding. Treat local programs and containers on the Compose network as potential clients. |
| Several trusted clients sharing the same memory | Secured mode over an encrypted path, one revocable key per integration, and a separate admin session for configuration. |
| Clients need independent secrets, private workspaces or strictly read-only access | Separate installations and databases for each trust boundary. See the [credential table](#security-model-in-auth_modesecured) before connecting an agent. |

A project is an organizational boundary. A credential can reach across projects, and a client requesting private results can receive data omitted from ordinary searches. Before connecting a new tool, consider which repositories, historical files, provider records and workflow outputs the agent can read or change.

## Deployment modes

For a new shared deployment, start with the proxy or tunnel stopped and restrict inbound traffic. Run `docker compose config --quiet`, then `docker compose up -d --build db brain` and [verify access at the origin](#check-access-before-connecting-agents). The table gives the commands for the full deployment after that check. For an existing installation, follow the [upgrade procedure](operations.md#upgrade-the-application).

| Mode | Settings | Compose command |
| --- | --- | --- |
| **Localhost only** | `BRAIN_BIND_HOST=127.0.0.1`, `AUTH_MODE=local_open` | `docker compose up -d --build` |
| **LAN / Tailscale** | `AUTH_MODE=secured`, `ADMIN_PASSCODE`, the intended interface address in `BRAIN_BIND_HOST` and a reachable `PUBLIC_URL` | `docker compose up -d --build` |
| **Cloudflare Tunnel** | Secured mode, public HTTPS URL and `CLOUDFLARE_TUNNEL_TOKEN`. Keep Brain on loopback. | `docker compose --profile tunnel up -d --build` |
| **Caddy** | Secured mode, public HTTPS URL and `BRAIN_DOMAIN`. Keep Brain on loopback. | `docker compose --profile caddy up -d --build` |

### Prepare the host

1. Copy [`.env.example`](../.env.example) to `.env`. Choose a unique `POSTGRES_PASSWORD` before initializing a fresh database. For Compose, use a URL-safe random password such as a value from `openssl rand -hex 32`. Leave `DATABASE_URL` unset so Compose derives it, or supply a matching URL with properly encoded credentials. The database hostname on the Compose network is `db`, on port 5432 regardless of `POSTGRES_PORT` on the host. Changing the initialization settings on an existing volume does not rotate its database password.
2. Set `AUTH_MODE=secured` and a strong, unique `ADMIN_PASSCODE`. The server rejects a missing passcode or fewer than 12 characters after trimming in secured mode. Use `PUBLIC_URL=https://brain.example.com` with your actual hostname and no `/mcp` suffix. Check the spelling of `AUTH_MODE` carefully. [The configuration parser](../backend/src/config.rs) falls back to `local_open` for unrecognized values.
3. Review the `brain` volume mounts. Compose shares the host's `.local` and `/usr/local/bin` read-only, plus `.claude` and `.claude.json` with write access. Check the resolved home directory and use a dedicated account for any CLI credentials accessible to workflows. If host CLI integration is unnecessary, remove those bind mounts from your deployment. A missing host file such as `.claude.json` can become a directory with the short volume syntax. Inspect the host paths before starting. [Docker bind mounts](https://docs.docker.com/engine/storage/bind-mounts/)
4. Choose the network path. For direct access, restrict the published address and firewall to the intended clients. Use an encrypted connection for credentials. For [Cloudflare Tunnel](../cloudflared/README.md), point the tunnel at `http://brain:8787`. For [Caddy](../caddy/Caddyfile), point DNS at the host and make ports 80 and 443 reachable for the proxy.

**Keep client keys separate.** An exported `BRAIN_API_KEY` in your deployment shell can override the Compose environment and become an admin key on startup. Use a separate client shell or set the variable only for one command. Leave the server value empty unless you intend to provision an admin key.

`BRAIN_BIND_HOST` selects the host interface for the published port. `BRAIN_PORT` selects the host port. Containers on the same Compose network can still reach `brain:8787` directly. The optional proxy profiles publish the entire application, including the REST API, file downloads and WebSocket route. When you run the Rust binary directly it listens on `0.0.0.0`. The server allows browser origins for `PUBLIC_URL`, local loopback on the server port and port 5173, and any additional origins in `CORS_ALLOW_ORIGINS`. Use a comma-separated list of exact origins. CORS governs browser access and leaves command-line clients unaffected.

### Pass connector settings to Docker

Compose reads `.env` to substitute variables in the Compose file. The stock file leaves four [server options](reference.md#environment-variables) out of the application container. To pass these options, create a local override such as `compose.connectors.yaml` containing only the references below. Keep any values in your private environment. An empty Google or Microsoft value leaves Brain's normal defaults in effect.

```yaml
services:
  brain:
    environment:
      CONNECTOR_SYNC_INTERVAL_SECS: ${CONNECTOR_SYNC_INTERVAL_SECS:-300}
      M365_CLIENT_ID: ${M365_CLIENT_ID:-}
      GOOGLE_CLIENT_ID: ${GOOGLE_CLIENT_ID:-}
      GOOGLE_CLIENT_SECRET: ${GOOGLE_CLIENT_SECRET:-}
```

Use the same file list for every command, including upgrades. If your installation uses `docker-compose.gpu.yml`, include it with another `-f` before the connector override. Pass the proxy profile when starting a proxy.

```sh
docker compose -f docker-compose.yml -f compose.connectors.yaml config --quiet
docker compose -f docker-compose.yml -f compose.connectors.yaml up -d --build
```

Set `CONNECTOR_SYNC_INTERVAL_SECS=0` to disable automatic connector polling. Manual imports and the workflow scheduler are independent. See [Connectors](connectors.md) for provider permissions and retention options.

### Check access before connecting agents

First test the origin while the proxy is stopped. Use the actual published port. If publishing to a particular LAN address, perform the equivalent check behind a firewall on that address. Then repeat through the selected network path by replacing the first line with the public HTTPS origin. The anonymous checks use curl's [default configuration bypass](https://curl.se/docs/manpage.html#-q) so a saved header cannot silently authenticate them.

```sh
export BRAIN_URL=http://127.0.0.1:8787
curl -qfsS "$BRAIN_URL/api/health"
curl -qfsS "$BRAIN_URL/api/auth/me"
curl -qsS -o /dev/null -w 'REST %{http_code}\n' "$BRAIN_URL/api/status"
curl -qsS -o /dev/null -w 'MCP POST %{http_code}\n' -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' "$BRAIN_URL/mcp"
curl -qsS -o /dev/null -w 'MCP GET %{http_code}\n' "$BRAIN_URL/mcp"
curl -qsS --max-time 3 -o /dev/null -w 'MCP SSE %{http_code}\n' \
  -H 'Accept: text/event-stream' "$BRAIN_URL/mcp"
curl -qfsS "$BRAIN_URL/.well-known/oauth-protected-resource"
```

Expect `db: "connected"` and `pgvectorscale: true` with the bundled database, then `auth_mode: "secured"` and `authenticated: false`. The advertised resource should use your public HTTPS host and end in `/mcp`. A public health check only establishes database connectivity.

In secured mode, expect `401` at Brain for REST status, MCP POST and both MCP GET requests. The same MCP access policy covers JSON guidance and the event stream. If any of these four anonymous requests returns `200`, take the public route offline and recheck the effective settings. A redirect to an upstream login page requires a separate check at the origin.

Next use **Agent Setup** to create a normal client key with `mcp` and `api` only. Load it privately into `BRAIN_CLIENT_TOKEN` in a separate shell, set `BRAIN_URL` to the trusted origin, and run the following commands from the repository root with shell tracing off.

```sh
for endpoint in status auth/keys
do
  printf 'Authorization: Bearer %s\n' "${BRAIN_CLIENT_TOKEN:?Load a client key first}" |
    curl -qsS -H @- -o /dev/null -w "$endpoint %{http_code}\n" "$BRAIN_URL/api/$endpoint"
done
BRAIN_API_KEY="$BRAIN_CLIENT_TOKEN" node scripts/check-brain.mjs --url "$BRAIN_URL"
```

Expect `status 200`, `auth/keys 403` and successful MCP discovery. A `401` indicates an absent, invalid or expired credential. A `403` means Brain recognized the credential but denied this operation. If listing keys succeeds with the proposed client credential, investigate its scopes and the access mode before distributing it.

Use the same client key for the [time-limited GET probes](mcp-protocol.md#check-the-mcp-transport). Expect JSON guidance by default and keepalive comments only when requesting SSE. Verify tools with the POST discovery check above. Live Workbench events use the separate `/ws` route.

## Security model in `AUTH_MODE=secured`

| Credential | Access |
| --- | --- |
| Admin session | `POST /api/auth/login` exchanges the passcode for a 30-day Bearer session. Changing the server passcode invalidates prior sessions. |
| API key | **Agent Setup** requests `mcp` and `api`. If issuing keys with `POST /api/auth/keys`, supply `scopes` explicitly. Omitting them grants `mcp`, `api` and `admin`. The creation response includes the secret once. |
| OAuth access token | An access token with `mcp`, `read` or `write` passes the MCP scope check. These scopes do not separate individual read and write tools. Even `read` can call ordinary write tools such as `memory_manage`. OAuth tokens lack admin privileges. |
| WebSocket ticket | `POST /api/auth/ws-ticket` issues a single-use ticket valid for 30 seconds. Connect to `/ws?ticket=…` and request a new ticket for each reconnect. |

Most [REST handlers](reference.md#rest-api-endpoints) accept any valid Bearer token, including an OAuth token. The [authentication code](../backend/src/auth.rs) checks specific scopes for MCP and admin operations. Treat each client as a trusted participant across projects. In particular, ordinary credentials can push workspace files, read historical file versions, attach files and use import routes. Giving a token only the `api` scope excludes it from MCP but still permits authenticated REST writes.

**Private files and memories.** The private flag filters default results. Authorized API clients can request private data and [direct thread and handoff requests](../backend/src/api.rs) can return private turns by ID. [Attachment listings and downloads](../backend/src/attachments.rs) check the parent thread, memory and any retained private-origin marker from a thread merge. Each request needs its own `include_private=true` to include protected files. The server stores original content in the shared database. Anyone with sufficient application or database access can read it. Keep secrets out of agent uploads and treat the entire database as sensitive.

**Admin operations** include key management, `/api/export`, `/api/restore`, connector configuration and manual sync, live MCP ingestion, Plaud OAuth start and exchange, applying a semantic rename, deleting an attachment link directly, and changes to workflow model profiles or database connections. Removing a parent memory or thread can also remove its attachments. Review the impact of ordinary write tools before granting access. The authenticated `/api/import` route also accepts Brain JSON and can update existing records. Only import snapshots you trust. Keep the user approval step for [rename previews](code-graph.md#rename-a-symbol) even when the caller has admin credentials.

### Rotate access without losing track of clients

- **Normal client key.** Record the client name and key ID, issue a replacement with explicit scopes and run the two access checks above. Update the client, reconnect it and revoke the old key in **Agent Setup**. Verify the old key now receives `401` on `/api/status`. Repeat for any local hooks or scheduled clients using that key.
- **Server-provisioned key.** A server-side `BRAIN_API_KEY` seeds an admin key at startup. [Database initialization](../backend/src/db.rs) reactivates the matching key and grants it admin privileges whenever the setting remains present. To retire it, remove or replace the server setting, [recreate the service safely](operations.md#upgrade-the-application) and revoke the old database entry. Check local workflow MCP steps before removing the key.
- **Admin session.** Changing the configured passcode and recreating the service invalidates prior admin sessions. API keys and OAuth credentials have separate lifetimes. If a credential may have leaked, restrict access immediately, revoke affected credentials and review external provider access and workflow history. A restored backup may reinstate credentials revoked since its capture.

### Workflows and connectors

- **Execution.** Shell commands, external CLI agents and related schedules require admin privileges. Test Step executes the selected node. Check commands, provider destinations and input data before running a template or enabling a schedule.
- **Delegated credentials.** A [local MCP workflow step](../backend/src/taskgraph.rs) can fall back to the server's configured admin key when the step provides no token. Its effective authority can differ from the operator's browser session. Review stored tool arguments and destinations as carefully as scheduled commands.
- **Database access.** The [SQL checks](../backend/src/workflow_providers.rs) restrict write mode, inline connection strings and certain internal tables to admins. Use read-only database credentials where possible. Authenticated users can run permitted queries against saved connections.
- **Secrets.** List responses mask configured secret fields. The database still contains provider credentials, connection strings and connector configuration needed at runtime. Protect database dumps, host mounts, `.env`, copied setup snippets and workflow output.
- **Files.** Review a workspace upload before confirming it. Recursive imports can include ignored secrets. A newer snapshot can remove a current path while older snapshots still retain its contents. [Source extraction](code-graph.md#connect-documents-and-media) keeps text and provenance. Uploading an original via the file routes retains the bytes separately. **Keep original attachments** is opt-in for provider sync. Disable it to stop future retention and review existing files separately.
- **Data transfers.** Remote embedding, enrichment, model and search providers receive the input needed for their requests. Background enrichment and embedding can process private text. Optional vision descriptions send images to the configured vision server. Enabled connectors can sync in the background. Review the [environment settings](reference.md#environment-variables) before loading sensitive material.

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
| Transfer memories and graph data | Brain JSON with topics, threads, turns, visible conversation and memory attachments, graph nodes, edges and memory-to-node links. The worker rebuilds embeddings for new or changed content. |
| Recover the full installation | A [PostgreSQL backup of the entire database](operations.md#back-up-the-database), deployment settings and any external files or credentials you depend on. The `brain_pgdata` volume holds database state. `brain_models` caches model files. |

**Review exports before sharing.** By default the [export handler](../backend/src/import_export.rs) filters private threads and turns. JSON still includes all topics, graph nodes and graph edges. Setting `include_private=true` includes private conversation text and private attachments. Markdown omits attachments. JSON includes base64 originals, and [restore](../backend/src/attachments.rs) validates file names, ownership fields and SHA-256 hashes. An invalid attachment can abort the transaction.

Brain JSON omits project and workspace records, workspace files and snapshots, extracted project sources, workflows, schedules, connectors, credentials and run history. Some memories reference connector, project or workspace IDs. Restoring them to a database missing those records can fail a foreign-key check.

For a secured server, set `BRAIN_URL` to the base URL and load an admin Bearer token into `BRAIN_ADMIN_TOKEN` in the current shell. The example deliberately includes private material. Run the commands from a private backup directory outside the repository.

```sh
set -eu
umask 077
archive="brain-export-$(date -u +%Y%m%dT%H%M%SZ)-$$.json"
printf 'Authorization: Bearer %s\n' "${BRAIN_ADMIN_TOKEN:?Load an admin token first}" |
  curl -qfsS -H @- "$BRAIN_URL/api/export?format=json&include_private=true" \
    -o "$archive.partial"
mv "$archive.partial" "$archive"
wc -c "$archive"
```

Test recovery in an isolated instance first. Verify `RESTORE_URL` and use a separate token for that target. Restore merges records by identity and can overwrite matching turns or handoffs. Back up the target before applying a snapshot. Compare the uncompressed JSON file size with the target's `IMPORT_MAX_BODY_MB` and any proxy limits. Use database recovery for very large installations. Keep `archive` set to the verified file in the same shell. The check below catches an identical URL. Different URLs can still reach the same database, so [verify the target independently](operations.md#identify-the-running-database).

```sh
set -eu
test -s "$archive"
test "${RESTORE_URL:?Choose a separate target}" != "${BRAIN_URL:?Set the original source URL}"
printf 'Authorization: Bearer %s\n' "${RESTORE_ADMIN_TOKEN:?Load the target token}" |
  curl -qfsS -H @- -H 'Content-Type: application/json' --data-binary "@$archive" \
    "$RESTORE_URL/api/restore"
```

Check the response counts, inspect a known thread and graph link, then watch `GET /api/status` until the embedding queue drains. Download one original attachment and verify its SHA-256 against the exported hash. For an instance-level check, follow the [isolated recovery drill](operations.md#rehearse-recovery-in-isolation).
