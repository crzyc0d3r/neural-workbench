# Cloudflare Tunnel Remote Access

Expose your local Brain server over HTTPS without opening inbound firewall ports or managing TLS certificates, so cloud agents (ChatGPT, Grok, Claude Web) can connect via MCP + OAuth 2.1.

## Setup

1. Create a tunnel in the [Cloudflare Zero Trust Dashboard](https://one.dash.cloudflare.com/) (**Networks -> Tunnels -> Create a tunnel -> Cloudflared**).
2. Add a **Public Hostname** (for example `brain.yourdomain.com`) pointing to:
   - Service Type: `HTTP`
   - URL: `brain:8787`
3. Copy the tunnel token and set the following in your `.env`:
   ```env
   AUTH_MODE=secured
   ADMIN_PASSCODE=choose-a-strong-passcode
   PUBLIC_URL=https://brain.yourdomain.com
   CLOUDFLARE_TUNNEL_TOKEN=your-tunnel-token
   ```
4. Start Brain with the `tunnel` profile:
   ```bash
   docker compose --profile tunnel up -d
   ```
5. Connect your cloud agents to `https://brain.yourdomain.com/mcp`.
