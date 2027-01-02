# A tour of Neural Workbench

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Open [the local workbench](http://127.0.0.1:8787/) to follow this tour. Use the sidebar to navigate between the 11 views. A fresh installation starts in **Light** mode. Change themes using the control beside **New note**. The screenshots use fictional projects. To recreate the fare review, follow the [Atlas Transit exercise](tutorial.md).

| Sidebar group | Views |
| --- | --- |
| Overview | [Dashboard](#1-dashboard) · [Analytics](#10-analytics) · [Search](#2-search) |
| Memory | [Conversations](#3-conversations) · [Timeline](#4-timeline) · [Knowledge Graph](#5-knowledge-graph) |
| Build | [Projects](#6-projects) · [Workflows & Agents](#7-workflows--agents) |
| Integrations | [Connectors](#8-connectors) · [Import & Backup](#9-import--backup) · [Agent Setup](#11-agent-setup) |

## 1. Dashboard

Start in **Recent conversations**. A card shows the last summary, the contributing agents and a **Resume** link. Open the conversation to see the messages behind a decision. **Goals and next steps** and **Recent decisions** bring together handoffs from different threads.

Use **New note** from any screen. Give the note a topic, write the content and choose **Save Memory**. Add a title, tags or a summary to make it easier to find later. A saved note can appear in keyword search while its embedding is still pending.

![Dashboard showing goals, recent conversations and decisions about offline journeys](screens/dashboard.png)

## 2. Search

Press **Ctrl+K** or **⌘K** to open Search. Enter `offline route` and press **Enter**. Choose **Open Thread** on a result to read the surrounding messages.

| Mode | When to use it |
| --- | --- |
| **Hybrid RRF** | Start here when both the wording and the meaning matter. Compare the vector, keyword and graph scores under each match. |
| **Semantic Vector** | Find a similar idea expressed in different words, such as *riding without a signal*. |
| **Keyword FTS** | Find a distinctive word such as *timetable* using full-text search. |
| **Graph** | Look for messages linked to matching entities and their neighbors. |

Use **Filters** to narrow the results by agent, topic, kind, date or pin status. **Private** includes private records. Use **Reset** to remove the filters.

![Search results for offline route, showing score bars and matched graph entities](screens/hybrid-search.png)

## 3. Conversations

Select a thread to see who contributed and what to do next. The sample fare review starts in ChatGPT, continues in Claude Code and ends with a test plan from Codex. Each turn records its own source. Switching agents prepares a handoff, leaving the next client to resume it.

Use **Attach file** in a conversation or the paperclip on a message to keep a file with that memory. Choose **Show 1 memory file** or the equivalent count to expand the attachments on individual turns. Open a file to inspect its size, preview supported formats or download the original. A preview is available only for supported content. Removing a link requires admin access. Private attachments require the **Private** filter. A conversation file is independent of versioned project files. See [storage choices](../README.md#store-and-retrieve-files).

1. Choose **Edit Handoff** to update the goal, summary, decisions or next steps. Choose **Save**.
2. Select the next agent. **Switch Agent** opens the handoff for review. **Copy Handoff Prompt** copies a continuation prompt for you to paste into that client.
3. Pin an important message in the turn stream or adjust its privacy. Use **Merge** in the thread list only when the conversations belong together.

![Two-zone fare review with the attached policy, agent history, handoff and linked concepts](screens/threads-handoff.png)

Clients with MCP can [resume the thread directly](mcp-protocol.md#example-handoff). Use the thread ID to distinguish two conversations about the same topic.

## 4. Timeline

Use the 24-week UTC heatmap when you remember *when* something happened. Select a day to narrow the list, then follow **date → topic → conversation**. Select the same day again to clear the filter. The badges on each card show which agents worked on the thread.

![Timeline with a 24-week heatmap and conversations about pricing and journey planning](screens/timeline.png)

## 5. Knowledge Graph

Start with **All** or narrow the canvas to **Memories** or **Code**. Use **Filters** to narrow the graph by workspace, agent, topic, date or node type. In the **Code** view, select **Open code graph** and a workspace to trace dependencies. The same action in a file or symbol inspector opens that node in Projects. On an empty graph, **Load Sample Cross-Agent Memory** adds example records to the current database.

Drag the background to pan. Use the zoom buttons and **Fit** to frame the graph. Open **Layout** to adjust **Node Spread**, **Link Distance**, **Link Pull**, **Cluster Gravity** and **Spacing**. **Reset** restores the layout settings.

![Knowledge Graph linking Atlas Transit, agents, concepts and implementation decisions](screens/knowledge-graph.png)

Search for a node by name and press **Enter**. The inspector shows its description, neighbors and supporting messages. For an indexed code node it can also show a source preview and symbols. Choose one to three hops and **Focus Neighborhood** to explore nearby links. **Expand Neighbors** adds connections to the current view. Use **Back to Full Graph** to leave the focused view.

![Offline routes selected in the graph, with labeled links and the neighborhood inspector open](screens/graph-inspector.png)

## 6. Projects

Choose a project and a machine workspace using the two selectors. **Files** shows the latest [synced snapshot](../README.md#sync-uncommitted-code-across-machines). Expand folders, filter by path or language, or choose **Symbols** and search for a function such as `calculateFare` to jump to its definition. If a file is missing, check the selected machine and push the latest changes from that checkout.

On a new installation, choose **New project**, register a workspace and [push a baseline](agents.md#build-a-workspace-from-a-checkout). Entering a local path alone leaves the file tree empty.

Use **Upload file** to add a local file up to 64 MiB. Review the relative destination before confirming a replacement. A successful upload creates an incremental snapshot. Binary files and text over 2 MiB show file details and a download action. Previews load on demand. In **Changes**, download either available version of a file.

![Atlas Transit folder tree with src/fares.js open and five added files](screens/workspaces.png)

**Changes** compares the latest snapshot with its parent. Use **From** and **To** to compare any two snapshots in this workspace. Select an added, modified or deleted path to review the line diff or its full **Before** and **After** versions. The first snapshot uses an empty workspace as its baseline. A workspace can contain only the files pushed to Brain, so these differences may diverge from a local Git diff.

Choose **Analyze impact** when the destination is the latest snapshot. The report shows affected callers and tests, references to removed code and the reasons for its risk rating.

**Code graph** maps the current workspace. Choose a file or symbol to inspect its neighbors, follow dependencies or trace a path to a second node. Select the source path to return to **Files**. See [code analysis](mcp-protocol.md#code-analysis) for the supported relationships, inference rules and result limits.

![Code graph with the workspace map and inspection tools](screens/code-graph.png)

Select a JavaScript, TypeScript or Python symbol and choose **Rename** to preview edits. **Sources** adds documents and recordings. See [Working with the code graph](code-graph.md) for examples and coverage limits.

**Push file** accepts pasted text to update one path in the current workspace. **Upload file** sends the selected local file, including binary data. **Sync** copies another workspace in the same project into the selected one, removing stored paths absent from the source. Verify the destination before syncing.

## 7. Workflows & Agents

Choose **New Workflow** or **Browse Template Gallery**. For an existing workflow, select **Open Canvas**. The palette on the left contains the steps. Select a step on the canvas to configure its inputs in the inspector on the right.

The [two-step workflow tutorial](workflows.md#build-a-two-step-report) counts saved workflows with a read-only query and formats the result as text. It needs no external model. **Test Step** executes a real action, so review the selected step first. Open **Schedules & Runs** to configure a trigger, run an agent once or inspect run history.

![Workflow canvas with a SQL Query connected to a Transform step and the query inspector open](screens/workflows.png)

## 8. Connectors

Use **Add connector** to browse the catalog. Choose a provider, an MCP server or **Custom JSON** for data sent by another application. The [connectors guide](connectors.md) walks through mapping nested fields and delivering records over HTTP.

Search **Your connectors** by name or topic, or use **Needs attention** to find failed runs and unfinished sign-ins. Expand a connector to inspect **Run history**, compare imported and skipped counts, and pause automatic sync or incoming records. Set **Keep original attachments** before syncing a supported provider if you need to download originals in **Conversations**. Review [which files each source supplies](connectors.md#keep-original-files). For a one-time upload, choose **Import data** and select MBOX, EML, Plaud JSON or MCP JSON.

![Connector catalog and run history for a fictional transit project](screens/connectors.png)

## 9. Import & Backup

Choose **ChatGPT**, **Claude**, **Grok**, **Markdown** or **Brain JSON**. Drop a file or paste content, check the selected format, and set a default topic or source agent if needed. Choose **Run Import** and inspect the reported counts. The default request limit is 512 MiB in Compose and 100 MiB for the standalone server.

Use **Export Markdown** for reading and **Export Brain JSON** for a restorable snapshot of conversations, included attachments and graph data. Markdown omits original file bytes. **Include private memories in export** starts unchecked. Even with it off, the JSON contains topics and graph nodes and edges. Keep the file private.

![Import and backup view with a Markdown field test note ready to import and private export disabled](screens/import-backup.png)

**Restore Snapshot** can update matching records. Test it on an isolated instance first. For workspace files, workflows, schedules, credentials and connector settings, see [backups and disaster recovery](deployment-security.md#backups-and-disaster-recovery).

## 10. Analytics

**Overview** shows MCP volume, errors and mean latency for the current minute and the previous 14, 29 or 59 minutes. Choose **MCP traffic** to filter the last 120 requests by client, operation or errors. **Pause** freezes the list while monitoring continues. Tool failures count as errors even if the HTTP response is successful. Known client labels come from the MCP initialization handshake and can be missing or self-reported.

The server streams request metadata over the existing WebSocket. It keeps a bounded history in memory per server process. Restarting clears that history and the per-operation totals. The monitor excludes arguments, results, session identifiers and raw errors. Existing memory and activity records have their own retention rules.

**Infrastructure** checks PostgreSQL connectivity, lock waits, connection pool use, cache hits, actual vector indexes, worker queues, workflows and connectors. **File storage** measures the file and attachment tables including indexes and database overhead. It can differ from the sum of uploaded file sizes. Probe latency includes pool wait. PostgreSQL counters such as deadlocks accumulate since the last database statistics reset. Process memory and thread counts need Linux procfs. The database probe runs every 10 seconds while the page is visible.

**Memory** compares daily activity across the latest 60 active dates by turns or estimated tokens. It also shows source totals, top topics and recent activity. The aggregate queries run once a minute while visible. Choose **Refresh** for current results.

![Analytics overview showing MCP activity, requests, storage and PostgreSQL health on an isolated test server](screens/analytics.png)

## 11. Agent Setup

Choose **Local** or **Remote HTTPS**, check the displayed `/mcp` endpoint and select a client tab. Copy the relevant configuration and instructions. If the server requires a key, use **API keys → Create Key** and save the secret when it appears. Configuration examples use placeholders. To update existing skills and hook scripts on another machine, use **Download brain-agents.zip** and follow the [refresh instructions](agents.md#refresh-installed-agents).

![Agent Setup showing the skills download, local MCP endpoint and Codex CLI configuration](screens/setup-hub.png)

Run `node scripts/check-brain.mjs` against your chosen server to verify capabilities. After refreshing a client, reconnect it to pick up changed tool schemas.

The [agent guide](agents.md) covers the 13 client profiles, generic MCP setup, history imports and [testing a handoff](agents.md#verify-a-handoff).
