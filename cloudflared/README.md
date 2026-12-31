# Cloudflare Tunnel remote access

[Home](../README.md) · [Deployment and security](../docs/deployment-security.md) · [Connect agents](../docs/agents.md)

The `tunnel` profile connects Cloudflare to the `brain` service over the Compose network. Keep the published Brain port on loopback and enable secured mode before starting the tunnel.

## Setup

1. Create a tunnel in the [Cloudflare Zero Trust dashboard](https://one.dash.cloudflare.com/). Route your public hostname, such as `brain.example.com`, to the HTTP service `http://brain:8787`. Inside the tunnel container, `localhost` points to the tunnel itself.
2. Set `ADMIN_PASSCODE` to a strong secret of at least 12 characters and `CLOUDFLARE_TUNNEL_TOKEN` to the tunnel token in your private `.env` file. Use the same public hostname in the following settings.

   ```env
   AUTH_MODE=secured
   BRAIN_BIND_HOST=127.0.0.1
   PUBLIC_URL=https://brain.example.com
   ```

3. Start the stack from the repository root.

   ```sh
   docker compose --profile tunnel up -d --build
   docker compose --profile tunnel ps
   ```

4. [Check access through the public hostname](../docs/deployment-security.md#check-access-before-connecting-agents). Confirm that an unauthenticated `GET /api/status` returns `401` and OAuth discovery advertises the correct HTTPS URL.
5. Use `https://brain.example.com/mcp` for remote MCP clients and the root URL for the workbench.
