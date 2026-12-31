# Connecting Grok to Brain MCP (Remote HTTPS + OAuth 2.1 / Bearer)

Grok supports remote Streamable HTTP MCP servers via **xAI Responses API (`mcp` tool)**, **Grok MCP Connectors**, and MCP-enabled desktop/CLI clients. Because Grok runs remotely, expose Brain over HTTPS first.

---

## Step 1 — Expose Brain Over HTTPS

Use either **Cloudflare Tunnel** (`docker compose --profile tunnel up -d --build`) or **Caddy** (`docker compose --profile caddy up -d --build`) with `AUTH_MODE=secured`, `ADMIN_PASSCODE`, and `PUBLIC_URL=https://brain.yourdomain.com` in `.env`.

Create a dedicated Bearer API key for Grok in Brain Web UI (**Agent Setup Hub → API Keys → Create Key**, e.g. named `grok`) or use OAuth 2.1 where supported.

Verify your remote endpoint:
```bash
curl -s https://brain.yourdomain.com/api/health
```

---

## Step 2 — Connect Grok to Brain

### Option A: Grok Web / App MCP Connector (When Available on Your Account)
1. Open **Grok → Settings → Connectors / Tools → Add MCP Server**.
2. Configure:
   - **Name**: `Brain Memory`
   - **Server URL**: `https://brain.yourdomain.com/mcp`
   - **Auth**: Choose **OAuth 2.1** (approve via `/oauth/authorize` with your `ADMIN_PASSCODE`) or **Bearer Token** (`Authorization: Bearer <BRAIN_API_KEY>`).

### Option B: xAI API / Grok SDK Remote MCP Tool
Pass Brain as a remote MCP server in xAI Responses API requests:
```json
{
  "model": "grok-4",
  "tools": [
    {
      "type": "mcp",
      "server_label": "brain",
      "server_url": "https://brain.yourdomain.com/mcp",
      "authorization": "Bearer YOUR_BRAIN_API_KEY"
    }
  ]
}
```

### Option C: Zero-Connector Handoff Fallback (Grok Web Free / Mobile)
If you are using a Grok surface where custom MCP connectors are not enabled yet:
1. Open **Brain Web UI → Threads → Copy Handoff Prompt** (select target agent `grok`) and paste it into Grok to continue instantly with full goal/decision/next-step context.
2. When done, paste or export your Grok chat into **Brain Web UI → Import / Export** (`format: "grok"` or `"markdown"`).

---

## Step 3 — Install Custom Instructions

Copy the prompt from [`integrations/grok/custom-instructions.md`](./custom-instructions.md) into **Grok → Settings → Customize Grok** so Grok tags all writes with `source_agent: "grok"` and respects `"off the record"` / `"[private]"`.
