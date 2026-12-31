# Neural Memory Workbench UI

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Open [the local workbench](http://127.0.0.1:8787/) to follow this tour. The 11 views below follow the sidebar order. The screenshots show the **Dark** theme with fictional data from Atlas Transit, a team working on offline journey planning. A fresh installation starts in **Light** mode.

| Sidebar group | Views |
| --- | --- |
| Overview | [Dashboard](#1-dashboard) · [Search](#2-search) |
| Memory | [Conversations](#3-conversations) · [Timeline](#4-timeline) · [Knowledge Graph](#5-knowledge-graph) |
| Build & Automate | [Workspaces & Code](#6-workspaces--code) · [Workflows & Agents](#7-workflows--agents) |
| Integrations | [Email & Connectors](#8-email--connectors) · [Import & Backup](#9-import--backup) · [Analytics](#10-analytics) · [Agent Setup](#11-agent-setup) |

## 1. Dashboard

Start in **Continue Where You Left Off**. A card shows the last summary, the contributing agents and a **Resume** link. Open the conversation to see the messages behind a decision. **Active Goals & Next Steps** and **Key Decisions Log** bring together handoffs from different threads.

Use **New Note** from any screen. Give the note a topic, write the content and choose **Save Memory**. Add a title, tags or a summary to make it easier to find later. A saved note can appear in keyword search while its embedding is still pending.

![Dashboard showing goals, recent conversations and decisions about offline journeys](screens/dashboard.png)

## 2. Search

Press **Ctrl+K** or **⌘K** to open Search. Enter `offline route` and press **Enter**. Choose **Open Thread** on a result to read the surrounding messages.

| Mode | When to use it |
| --- | --- |
| **Hybrid RRF** | Start here when both the wording and the meaning matter. Compare the vector, keyword and graph scores under each match. |
| **Semantic Vector** | Find a similar idea expressed in different words, such as *riding without a signal*. |
| **Keyword FTS** | Find a distinctive word such as *timetable* using full-text search. |
| **Graph** | Look for messages linked to matching entities and their neighbors. |

Narrow the results by agent, topic, kind, date or pin status. **Private** includes private records. If conversations disappear after filtering, switch back to **All Kinds**. The current Search, Timeline and Conversations filters send `turn` for chats, while the server saves ordinary messages as `conversation` by default.

![Search results for offline route, showing score bars and matched graph entities](screens/hybrid-search.png)

## 3. Conversations

Select a thread to see who contributed and what to do next. The sample thread starts with ChatGPT, continues in Claude Code and ends with a test plan from Codex.

1. Choose **Edit Handoff** to update the goal, summary, decisions or next steps. Choose **Save**.
2. Select the next agent. **Switch Agent** opens the handoff for review. **Copy Handoff Prompt** copies a continuation prompt for you to paste into that client.
3. Pin an important message in the turn stream or adjust its privacy. Use **Merge** in the thread list only when the conversations belong together.

![Offline route planning with the agent trail, rolling handoff, linked entities and turn history](screens/threads-handoff.png)

Clients with MCP can [resume the thread directly](mcp-protocol.md#example-handoff). Use the thread ID to distinguish two conversations about the same topic.

## 4. Timeline

Use the 24-week UTC heatmap when you remember *when* something happened. Select a day to narrow the list, then follow **date → topic → conversation**. Select the same day again to clear the filter. The badges on each card show which agents worked on the thread.

![Timeline showing a 24-week activity heatmap and three threads grouped by topic](screens/timeline.png)

## 5. Knowledge Graph

Start with **All** or narrow the canvas to **Memories** or **Code**. Use **Filters** to narrow the graph by workspace, agent, topic, date or node type. On an empty graph, **Load Sample Cross-Agent Memory** adds example records to the current database.

Drag the background to pan. Use the zoom buttons and **Fit** to frame the graph. Open **Layout** to adjust **Node Spread**, **Link Distance**, **Link Pull**, **Cluster Gravity** and **Spacing**. **Reset** restores the layout settings.

![Knowledge Graph linking Atlas Transit, agents, concepts and implementation decisions](screens/knowledge-graph.png)

Search for a node by name and press **Enter**. The inspector shows its description, neighbors and supporting messages. For an indexed code node it can also show a source preview and symbols. Choose one to three hops and **Focus Neighborhood** to explore nearby links. **Expand Neighbors** adds connections to the current view. Use **Back to Full Graph** to leave the focused view.

![Offline routes selected in the graph, with labeled links and the neighborhood inspector open](screens/graph-inspector.png)

## 6. Workspaces & Code

In **Projects & Machine Workspaces**, select a project and the machine workspace that holds your changes. After a [workspace push](../README.md#sync-uncommitted-code-across-machines), check the latest snapshot and open a file from the **Uncommitted File Tree**.

**Code Browser & AST Symbols** shows the synced file, its indexed symbols and source ranges. Search for a function such as `saveRoute`, or open a file from the workspace list. If the source looks stale, check the selected workspace and push the latest changes from the originating machine.

![Code browser showing the synced cache.ts file and indexed TypeScript symbols](screens/workspaces.png)

## 7. Workflows & Agents

Choose **New Workflow** or **Browse Template Gallery**. For an existing workflow, select **Open Canvas**. The palette on the left contains the steps. Select a step on the canvas to configure its inputs in the inspector on the right.

The [two-step workflow tutorial](workflows.md#build-a-two-step-report) counts saved workflows with a read-only query and formats the result as text. It needs no external model. **Test Step** executes a real action, so review the selected step first. Open **Schedules & Runs** to configure a trigger, run an agent once or inspect run history.

![Workflow canvas with a SQL Query connected to a Transform step and the query inspector open](screens/workflows.png)

## 8. Email & Connectors

Select a source for Microsoft 365, Gmail, IMAP, Plaud or an external MCP server. Review the account, source and topic before authorizing access. In **Connected Accounts**, select a source to see **Sync History**. Compare the number checked with the counts imported and skipped. **Sync Now** starts an import for that source.

For a file you already have, open **Import Local Email Archive or Transcript File**. Choose an MBOX or EML archive, Plaud JSON or MCP JSON. Use **Search → All Kinds** to narrow results to **Emails**, **Plaud Voice** or **MCP Items**. Review [connector settings and credential handling](deployment-security.md#workflows-and-connectors) before connecting a live account.

![Three fictional connected sources and recent sync results for Transit updates](screens/connectors.png)

## 9. Import & Backup

Choose **ChatGPT**, **Claude**, **Grok**, **Markdown** or **Brain JSON**. Drop a file or paste content, check the selected format, and set a default topic or source agent if needed. Choose **Run Import** and inspect the reported counts. The default request limit is 512 MiB in Compose and 100 MiB for the standalone server.

Use **Export Markdown** for reading and **Export Brain JSON** for a restorable snapshot of conversations and graph data. **Include private memories in export** starts unchecked. Even with it off, the JSON contains topics and graph nodes and edges. Keep the file private.

![Import and backup view with a Markdown field test note ready to import and private export disabled](screens/import-backup.png)

**Restore Snapshot** can update matching records. Test it on an isolated instance first. For workspace files, workflows, schedules, credentials and connector settings, see [backups and disaster recovery](deployment-security.md#backups-and-disaster-recovery).

## 10. Analytics

Check **Embeddings** for the active model, device and pending memories. Compare **Daily Memory Activity** with **Turns & Tokens by Source**, then use the **Live Activity Feed** to check for new events. If the queue stops draining, compare `GET /api/status` with the [troubleshooting guide](reference.md#troubleshooting).

![Analytics showing memory counts, CPU indexing, daily activity, source totals and recent events](screens/analytics.png)

## 11. Agent Setup

Choose **Local** or **Remote HTTPS**, check the displayed `/mcp` endpoint and select a client tab. Copy the relevant configuration and instructions. If the server requires a key, use **Bearer API Key Manager → Create Key** and save the secret when it appears. The page can insert it into snippets, so keep those snippets private.

![Agent Setup showing the local MCP endpoint, empty key manager and Codex CLI configuration](screens/setup-hub.png)

The [agent guide](agents.md) covers the nine tabs, two additional installer targets, history imports and [testing a handoff](agents.md#verify-a-handoff).
