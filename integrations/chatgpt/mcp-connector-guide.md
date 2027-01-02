# Connecting ChatGPT to Brain MCP

[Home](../../README.md) · [Connecting agents](../../docs/agents.md) · [MCP protocol](../../docs/mcp-protocol.md)

Use the remote connector when your ChatGPT workspace allows custom MCP servers. The connector needs an HTTPS address reachable from the client. The installer prints the settings and instructions for ChatGPT without modifying local files.

## 1. Check the Brain endpoint

Follow [Deployment and security](../../docs/deployment-security.md) to configure a secured Brain server behind Caddy or Cloudflare Tunnel. Set `PUBLIC_URL` to the HTTPS base URL, without `/mcp`. Substitute your own host in these checks.

```sh
curl -fsS https://brain.example.com/api/health
curl -fsS https://brain.example.com/.well-known/oauth-protected-resource
curl -fsS https://brain.example.com/.well-known/oauth-authorization-server
```

The protected resource should end in `/mcp`. Check that the authorization server, registration and token URLs all point to your Brain domain.

## 2. Connect the client

1. In the Workbench, open [Agent Setup](../../docs/screens/setup-hub.png) → **Remote HTTPS** → **ChatGPT**. Enter the public base URL. You can also preview the connection instructions with `node scripts/brain-connect.mjs --agent chatgpt --url https://brain.example.com`.
2. In the client’s custom MCP settings, name the connection **Brain Memory** and enter `https://brain.example.com/mcp` as the server URL. Select OAuth when available. Brain supports dynamic client registration and PKCE with `S256`.
3. On Brain’s **Authorize MCP Client** page, verify the domain, client and redirect URI. Enter the admin passcode only on your own Brain server, then choose **Approve Access**.
4. Enable the connection in a conversation. Ask for `memory_list_timeline` with `limit: 1` to verify access. Brain advertises [seven memory and seven workspace tools](../../docs/mcp-protocol.md#mcp-tools). Client settings can limit which tools appear.

If the client accepts static authorization headers, a dedicated key from **Agent Setup** → **Bearer API Key Manager** can supply `Authorization: Bearer <key>`. Keep the key out of prompts and instructions. MCP access includes tools that change or delete stored data.

## 3. Verify cross-agent continuity

Copy the instruction block from [ChatGPT Custom Instructions](custom-instructions.md) to the relevant client or project instructions. It uses `source_agent: "chatgpt"`.

For the full [agent guide](../universal-skill.md), read `brain://guide` or request the `brain-loop` prompt if the client exposes these features. To check workspace access without changing code, ask ChatGPT to select a machine with `workspace_list`, verify the snapshot with `workspace_sync_status` and run `code_graph_query` in `overview` mode. See [code analysis](../../docs/code-graph.md) for impact, source evidence and rename previews.

1. Ask ChatGPT to store a test decision on the topic `demo-map` using `memory_store_turn`.
2. Open [Conversations](../../docs/screens/threads-handoff.png) in the Workbench. Check that the decision and ChatGPT badge appear.
3. Ask another connected agent to call `memory_resume` for `demo-map`. Verify the same decision in its handoff.

Without a remote connector, select the conversation in the Workbench, choose `chatgpt` as the target and use **Copy Handoff Prompt**. Review the copied text before pasting it into a chat.
