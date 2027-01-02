# Connecting Grok to Brain MCP

[Home](../../README.md) · [Connecting agents](../../docs/agents.md) · [MCP protocol](../../docs/mcp-protocol.md)

Choose the CLI for a local connection or the remote MCP endpoint for a hosted client. Both use `grok` as the agent ID.

## 1. Connect Grok CLI

From the repository root, preview the installer changes with Node 22+.

```sh
node scripts/brain-connect.mjs --agent grok --url http://127.0.0.1:8787 --dry-run
```

Review the Brain section of `~/.grok/config.toml`, the [skill](SKILL.md) and the [always-on rule](always-on-rule.md). For a secured server, supply a dedicated `BRAIN_API_KEY` to the installer. The generated HTTP config includes the Bearer header, so keep the preview, config and backups private.

Repeat the command with `--apply` in place of `--dry-run` to install the files. Restart the client and ask it to call `memory_list_timeline` with `limit: 1`.

## 2. Connect a remote client

If the client supports remote MCP, follow [Deployment and security](../../docs/deployment-security.md) to make a secured HTTPS endpoint available. In [Agent Setup](../../docs/screens/setup-hub.png), choose **Remote HTTPS** and **Grok**. Set the public base URL and use the following connection details in the client or API integration.

| Setting | Value |
| --- | --- |
| Name | `Brain Memory` |
| MCP server URL | `https://brain.example.com/mcp` with your own domain |
| OAuth discovery | `https://brain.example.com/.well-known/oauth-protected-resource` |
| OAuth authorization | Check the client and redirect URI on your Brain domain before choosing **Approve Access**. |
| Static header, if supported | `Authorization: Bearer <key>` from **Agent Setup** → **Bearer API Key Manager** → **Create Key** |

Copy the [Grok Custom Instructions](custom-instructions.md) into the client or system prompt. Keep credentials out of prompts. Verify the connection with a read before allowing writes. Brain exposes [all 14 MCP tools](../../docs/mcp-protocol.md#mcp-tools) through the same endpoint.

For the full [agent guide](SKILL.md), read `brain://guide` or request the `brain-loop` prompt if the client exposes these features. To check workspace access without changing code, ask Grok to select a machine with `workspace_list`, verify the snapshot with `workspace_sync_status` and run `code_graph_query` in `overview` mode. See [code analysis](../../docs/code-graph.md) for impact, source evidence and rename previews.

## 3. Continue a conversation

Ask Grok to call `memory_resume` with an existing topic and `target_agent: "grok"`. Check the returned goal and next step against the [Conversations](../../docs/screens/threads-handoff.png) view. When storing the next turn, reuse the thread ID and set `source_agent: "grok"`.

If your client has no MCP support, open **Conversations**, select the thread, choose `grok` as the target and click **Copy Handoff Prompt**. Review the text before sharing it. To bring the conversation back, choose **Import & Backup** and select **Grok** for an export JSON file or **Markdown** for a transcript.
