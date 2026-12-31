# Connecting ChatGPT to Brain MCP (Remote HTTPS + OAuth 2.1 / Bearer)

Because ChatGPT runs in OpenAI's cloud, it requires a **public HTTPS URL** pointing to your Brain server's Streamable HTTP endpoint (`https://<your-domain>/mcp`). Brain natively implements **OAuth 2.1 with Dynamic Client Registration (RFC 7591), Authorization Server Metadata (RFC 8414), Protected Resource Metadata (RFC 9728), and PKCE `S256`**, as well as Bearer API keys.

---

## Step 1 — Expose Brain Over HTTPS (Pick One)

### Option A: Cloudflare Tunnel (Zero Open Firewall Ports — Recommended)

1. In the Cloudflare Zero Trust Dashboard, create a Tunnel and point a public hostname (e.g., `brain.yourdomain.com`) to `http://brain:8787`.
2. Edit `.env` in your Brain repository root:
   ```env
   AUTH_MODE=secured
   ADMIN_PASSCODE=choose-a-strong-passcode
   PUBLIC_URL=https://brain.yourdomain.com
   CLOUDFLARE_TUNNEL_TOKEN=eyJ...your-tunnel-token...
   ```
3. Start Brain + Cloudflare Tunnel:
   ```bash
   docker compose --profile tunnel up -d --build
   ```

### Option B: Caddy Automatic TLS (VPS / Public IP with Ports 80 & 443)

1. Point an `A`/`AAAA` DNS record for `brain.yourdomain.com` to your server.
2. Edit `.env`:
   ```env
   AUTH_MODE=secured
   ADMIN_PASSCODE=choose-a-strong-passcode
   BRAIN_DOMAIN=brain.yourdomain.com
   PUBLIC_URL=https://brain.yourdomain.com
   ```
3. Start Brain + Caddy:
   ```bash
   docker compose --profile caddy up -d --build
   ```

Verify discovery endpoints before connecting ChatGPT:
```bash
curl -s https://brain.yourdomain.com/.well-known/oauth-protected-resource | jq .
curl -s https://brain.yourdomain.com/.well-known/oauth-authorization-server | jq .
curl -s https://brain.yourdomain.com/api/health | jq .
```

---

## Step 2 — Add Brain as a Custom MCP Connector in ChatGPT

1. Open **ChatGPT** → **Settings → Apps & Connectors → Advanced settings** and enable **Developer Mode** (available on ChatGPT Plus / Pro / Team / Enterprise / Edu plans).
2. Click **Create** (or **New Connector**):
   - **Name**: `Brain Memory`
   - **Description**: `Shared cross-agent long-term memory and knowledge graph`
   - **MCP Server URL**: `https://brain.yourdomain.com/mcp`
   - **Authentication**:
     - **OAuth (Recommended)**: Select **OAuth**. ChatGPT automatically discovers `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, calls `POST /oauth/register`, and opens Brain's dark-mode consent screen at `/oauth/authorize`. Enter your `ADMIN_PASSCODE` and click **Approve**.
     - **Bearer Token (Alternative)**: If your connector UI supports static headers, create an API key in Brain Web UI (**Agent Setup Hub → API Keys**) and set `Authorization: Bearer <BRAIN_API_KEY>`.
3. Save the connector and confirm ChatGPT discovers all **7 Brain MCP tools** (`memory_recall`, `memory_resume`, `memory_store_turn`, `memory_update_handoff`, `memory_graph_query`, `memory_list_timeline`, `memory_manage`).

---

## Step 3 — Install Custom Instructions

Copy the prompt from [`integrations/chatgpt/custom-instructions.md`](./custom-instructions.md) into **ChatGPT → Settings → Personalization → Custom Instructions** so ChatGPT automatically runs the 3-phase memory loop (`source_agent: "chatgpt"`).

---

## Step 4 — Verify Cross-Agent Continuity

1. Start a chat in ChatGPT with the Brain connector enabled and say:
   > *"Resume my latest thread from Brain, or start a new topic `architecture-notes` and store a test decision."*
2. Open **Brain Web UI** (`https://brain.yourdomain.com`) → **Timeline** or **Knowledge Graph** and confirm the turn appears with the emerald **`chatgpt`** badge.
3. Jump to **Antigravity** or **Claude Code** and say:
   > *"Continue what I was just discussing in ChatGPT."*
   It will call `memory_resume` and pick up right where ChatGPT left off!
