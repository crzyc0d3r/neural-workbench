# Cloudflare Tunnel remote access

[Home](../README.md) · [Deployment and security](../docs/deployment-security.md) · [Connect agents](../docs/agents.md)

The [`tunnel` profile](../docker-compose.yml) starts a Cloudflare connector on Brain's Compose network. A public hostname exposes the Workbench UI, REST API, file routes, OAuth discovery, WebSocket and MCP endpoint together. Only publish a server you intend remote users to reach. **Anyone who reaches a `local_open` instance can act as an admin.**

## Prepare a secured origin

1. [Prepare the host](../docs/deployment-security.md#prepare-the-host). Follow Cloudflare's [dashboard tunnel instructions](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/). Set the public hostname's HTTP service URL to `http://brain:8787`. Docker resolves `brain` on the shared network. Inside the tunnel container, `localhost` points to the tunnel itself.
2. In your private `.env`, set a unique `ADMIN_PASSCODE` of at least 12 characters and set `CLOUDFLARE_TUNNEL_TOKEN` to the tunnel token. Keep both values out of screenshots, Git and pasted Compose output. The profile passes the tunnel token on the container command line. Restrict access to the Docker daemon and process inspection.
3. Set the following values using your own hostname. Keep the public URL at the site root.

   ```env
   AUTH_MODE=secured
   BRAIN_BIND_HOST=127.0.0.1
   PUBLIC_URL=https://brain.example.com
   ```

4. Start just the application and database from the repository root. These checks assume the default host port. If upgrading an existing installation, follow its [upgrade procedure](../docs/operations.md#upgrade-the-application) first.

   ```sh
   docker compose config --quiet
   docker compose up -d --build --wait brain
   curl -fsS http://127.0.0.1:8787/api/auth/me
   curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/api/status
   ```

   Proceed only when the first response says `"auth_mode":"secured"` and `"authenticated":false`, and the second reports `401`.

## Start and verify the tunnel

```sh
docker compose --profile tunnel up -d --no-deps cloudflared
docker compose --profile tunnel ps
```

[Check access through the public hostname](../docs/deployment-security.md#check-access-before-connecting-agents). Confirm that an unauthenticated status request reaches the intended access control and that authorized clients can discover the correct OAuth URLs. An extra access gateway can return its own challenge. Test with the actual client before relying on its support for that challenge.

Use `https://brain.example.com` for the web app and `https://brain.example.com/mcp` for remote MCP clients. With a valid Brain key in `BRAIN_CLIENT_TOKEN`, run `BRAIN_API_KEY="$BRAIN_CLIENT_TOKEN" node scripts/check-brain.mjs --url https://brain.example.com` from the repository or the extracted agent kit. Verify live updates in **Analytics**. If large uploads fail, check the effective request limits at the proxy and [on Brain](../docs/operations.md#troubleshoot-by-symptom).

## Disconnect the tunnel

```sh
docker compose --profile tunnel stop cloudflared
```

This stops the local tunnel connector while Brain and PostgreSQL keep running. Check for other active connectors or public routes to the same installation. To retire access, also remove the hostname route and revoke any credentials that should no longer work.
