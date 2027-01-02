# A tour of Neural Workbench

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Open [the local workbench](http://127.0.0.1:8787/) to follow this tour. Use the sidebar to navigate between the 11 views. A fresh installation starts in **Light** mode. Change themes using the control beside **New note**. The screenshots use fictional projects. [Compare each view in light and dark mode](gallery.md). To recreate the fare review, follow the [Atlas Transit exercise](tutorial.md).

## Start with one decision

1. Choose **New note**. Enter `fares` for **Topic**, `Atlas fare review` for **Conversation Title** and *Keep the two-zone fare at 550 cents.* for **Content**. Pick the correct **Source Agent** and choose **Save Memory**.
2. Open **Search**, choose **Keyword FTS**, enter `550` and press **Enter**. Choose **Open Thread** on the Atlas result. You should see the original message with its source and date. This works before semantic indexing finishes.
3. Choose **Edit Handoff**. Add the price to **Key Decisions**, press **Enter**, then choose **Save**. Reopen the conversation to check that the price appears in **Rolling Handoff State**.

You now have both a historical record and a current decision that another agent can resume. A topic groups related conversations. A thread keeps the ordered turns and handoff for one conversation. A workspace holds versioned project files. To attach the policy, analyze a change or reproduce the reviewed version, continue the [guided exercise](tutorial.md#1-keep-the-policy-with-the-decision).

## Find the right view

| Sidebar group | Views |
| --- | --- |
| Overview | [Dashboard](#1-dashboard) · [Analytics](#10-analytics) · [Search](#2-search) |
| Memory | [Conversations](#3-conversations) · [Timeline](#4-timeline) · [Knowledge Graph](#5-knowledge-graph) |
| Build | [Projects](#6-projects) · [Workflows & Agents](#7-workflows--agents) |
| Integrations | [Connectors](#8-connectors) · [Import & Backup](#9-import--backup) · [Agent Setup](#11-agent-setup) |

## 1. Dashboard

Start in **Recent conversations**. A card shows the last summary, the contributing agents and a **Resume** link. Open the conversation to see the messages behind a decision. **Goals and next steps** and **Recent decisions** bring together handoffs from different threads.

Use **New note** from any screen. Give the note a topic, write the content and choose **Save Memory**. Without a title, Brain can add your note to the most recently updated thread with the same topic, date and privacy setting. A supplied title can also reuse an existing match. Use a distinct title for separate work. To add a note to one specific thread, open it in **Conversations** and choose **Append Turn**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/dashboard.png">
  <img src="screens/light/dashboard.png" width="100%" alt="Dashboard showing goals, recent conversations and decisions about offline journeys">
</picture>

## 2. Search

Press **Ctrl+K** or **⌘K** to open Search. Enter a phrase from your own records, such as `550` for the note above, and press **Enter**. The screenshots use a larger collection. Choose **Open Thread** on a result to read the surrounding messages.

| Mode | When to use it |
| --- | --- |
| **Hybrid RRF** | Start here when both the wording and the meaning matter. Compare the vector, keyword and graph scores under each match. |
| **Semantic Vector** | Find a similar idea expressed in different words, such as *riding without a signal*. |
| **Keyword FTS** | Find a distinctive word such as *timetable* using full-text search. |
| **Graph** | Look for messages linked to matching entities and their neighbors. |

Use **Filters** to narrow the results by agent, topic, kind, date or pin status. **Private** includes private records. After the initial search, changing a mode or filter reruns the query. The view requests up to 25 matches. Score bars show the contribution of different signals relative to the current results. A high score does not guarantee the decision is still current. Check later messages and the handoff before acting.

**Can't find a note you just saved?** Choose **Reset** if filters are active and try **Keyword FTS** with a distinctive term. Quick Capture's **Kind** sets the turn's role. Its default storage type is conversation, so the **Notes** search filter may hide that turn. Try **All Kinds** or **Conversations**. If keyword works but semantic results are missing, check **Analytics → Infrastructure** for pending or failed embeddings.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/hybrid-search.png">
  <img src="screens/light/hybrid-search.png" width="100%" alt="Search results for offline route, showing score bars and matched graph entities">
</picture>

## 3. Conversations

Select a thread to see who contributed and what to do next. The sample fare review starts in ChatGPT, continues in Claude Code and ends with a test plan from Codex. Each turn records its own source. Use **Append Manual Turn** to add a result, choose its author and role, then select **Append Turn**. Record a test result there even if the next step later changes.

Use **Attach file** in a conversation or the paperclip on a message to keep a file with that memory. Choose **Show 1 memory file** or the equivalent count to expand the attachments on individual turns. Open a file to inspect its size, preview supported formats or download the original. A preview is available only for supported content. Removing a link requires admin access. Private attachments require the **Private** filter. A conversation file is independent of versioned project files. See [storage choices](../README.md#store-and-retrieve-files).

### Hand off the current state

1. Choose **Edit Handoff**. Give the next person a concrete goal, a short summary of what happened and a list of decisions still in force. Add one next step at a time. Press **Enter** or **+** to add each item before choosing **Save**. Saving replaces the lists. Keep any earlier decisions that still apply.
2. Review the source messages and privacy settings. **Both handoff buttons attempt to copy the brief to the clipboard.** A generated brief can include private turns even if the **Private** filter hides them on screen. For sensitive discussions, prepare a separate approved summary. See [how private records are handled](deployment-security.md#security-model-in-auth_modesecured).
3. Select the next agent. **Switch Agent** displays the brief as well as attempting to copy it. **Copy Handoff Prompt** attempts to copy it directly. If clipboard access fails, use the displayed brief. Check the thread ID, decisions and remaining questions before pasting into a trusted client. Neither button starts a remote agent.
4. Ask the receiving client to repeat the open goal and one constraint. If it resumes another discussion, use the exact **Thread ID** shown in the brief. When a decision changes, append the reason as a new turn and revise the handoff so future readers get the latest rule.

Pin an important message in the turn stream or adjust its privacy. A thread's privacy control and individual turn controls are separate. **Merge** combines selected conversations into the **first one you select**. Check the target and source threads before confirming.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/threads-handoff.png">
  <img src="screens/light/threads-handoff.png" width="100%" alt="Two-zone fare review with the attached policy, agent history, handoff and linked concepts">
</picture>

Clients with MCP can [resume the thread directly](mcp-protocol.md#example-handoff). Use the thread ID to distinguish two conversations about the same topic.

## 4. Timeline

Use the 24-week UTC heatmap when you remember *when* something happened. Select a day to narrow the list, then follow **date → topic → conversation**. Select the same day again to clear the filter. The badges on each card show which agents worked on the thread.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/timeline.png">
  <img src="screens/light/timeline.png" width="100%" alt="Timeline with a 24-week heatmap and conversations about pricing and journey planning">
</picture>

## 5. Knowledge Graph

Start with **All** or narrow the canvas to **Memories** or **Code**. Use **Filters** to narrow the graph by workspace, agent, topic, date or node type. In the **Code** view, select **Open code graph** and a workspace to trace dependencies. The same action in a file or symbol inspector opens that node in Projects. On an empty graph, **Load Sample Cross-Agent Memory** adds example records to the current database.

Drag the background to pan. Use the zoom buttons and **Fit** to frame the graph. Open **Layout** to adjust **Node Spread**, **Link Distance**, **Link Pull**, **Cluster Gravity** and **Spacing**. **Reset** restores the layout settings.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/knowledge-graph.png">
  <img src="screens/light/knowledge-graph.png" width="100%" alt="Knowledge graph of transit topics, agents, concepts and decisions">
</picture>

Search for a node by name and press **Enter**. The inspector shows its description, neighbors and supporting messages. For an indexed code node it can also show a source preview and symbols. Choose one to three hops and **Focus Neighborhood** to explore nearby links. **Expand Neighbors** adds connections to the current view. Use **Back to Full Graph** to leave the focused view.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/graph-inspector.png">
  <img src="screens/light/graph-inspector.png" width="100%" alt="Offline routes selected in the graph, with labeled links and the neighborhood inspector open">
</picture>

## 6. Projects

Choose a project and a machine workspace using the two selectors. **Files** shows the latest [synced snapshot](../README.md#sync-uncommitted-code-across-machines). Expand folders, filter by path or language, or choose **Symbols** and search for a function such as `calculateFare` to jump to its definition. If a path is missing, check the selected machine, clear the filters and look at **Changes** for a deletion before pushing anything.

On a new installation, choose **New project**, then **New workspace**. Register the machine and [push a baseline](agents.md#build-a-workspace-from-a-checkout). Entering a local path alone leaves the file tree empty. Use a separate workspace for each checkout whose changes you want to track independently.

Use **Upload file** to add a local file up to 64 MiB. Review the relative destination before confirming a replacement. A successful upload creates an incremental snapshot. Binary files and text over 2 MiB show file details and a download action. Previews load on demand. In **Changes**, download either available version of a file.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/workspaces.png">
  <img src="screens/light/workspaces.png" width="100%" alt="Atlas Transit folder tree with src/fares.js open and five added files">
</picture>

**Changes** compares the latest snapshot with its parent. Use **From** and **To** to compare any two snapshots in this workspace. Select an added, modified or deleted path to review the line diff or its full **Before** and **After** versions. The first snapshot uses an empty workspace as its baseline. A workspace can contain only the files pushed to Brain, so these differences may diverge from a local Git diff.

### Recover an earlier file

1. Open **Changes**. Set **From** to a revision containing the wanted file and **To** to a later one where the path changed or disappeared. Use **Load older** if the revision is missing from the list. The list contains only changed paths.
2. Select the path. Choose **Before** for the copy from **From** or **After** for the copy from **To**. Check the version and byte count, then choose **Download before** or **Download after**. A deleted path has only the earlier version. An added path has only the later one.
3. Inspect the download separately. For an unchanged path, use the [single-file CLI download](agents.md#download-or-upload-a-workspace-file) with the full snapshot UUID. For an entire revision, [pull to an empty directory](tutorial.md#verify-the-complete-snapshot) and test it there.
4. To make the recovered file current on Brain, recheck the latest revision before **Upload file**. For a shared workspace, prefer the CLI's `--expected-snapshot` guard with the current head UUID. Restoring one path this way creates a new revision and keeps intervening history. Local working copies still require a separate update.

### Review a change

Choose **Analyze impact** when **To** is the latest snapshot and the comparison has changes. Read direct callers first, then indirect users and suggested test files. Check references to removed code and the reasons for the risk rating. Treat partial or ambiguous paths as unresolved. Try file-level analysis alongside symbol results when a caller uses an alias or callback. [The example impact report](tutorial.md#3-ask-what-a-change-would-affect) shows how to turn the findings into test choices.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/changes.png">
  <img src="screens/light/changes.png" width="100%" alt="A comparison of the parent snapshot and a new boundary test">
</picture>

**Code graph** maps the current workspace. Choose a file or symbol to inspect its neighbors, follow dependencies or trace a path to a second node. Select the source path to return to **Files**. See [code analysis](mcp-protocol.md#code-analysis) for the supported relationships, inference rules and result limits.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/code-graph.png">
  <img src="screens/light/code-graph.png" width="100%" alt="Code graph with the workspace map and inspection tools">
</picture>

Select a JavaScript, TypeScript or Python symbol and choose **Rename** to preview edits. **Sources** adds documents and recordings. See [Working with the code graph](code-graph.md) for examples and coverage limits.

**Push file** accepts pasted text to update one path in the current workspace. **Upload file** sends the selected local file, including binary data. **Sync** appears when another workspace exists in the same project. The workspace currently open is the **destination**. Sync replaces its stored files with the source workspace's files, removing paths absent from the source. Verify both machine names first. No files on either machine's disk change during this server operation.

## 7. Workflows & Agents

Choose **New Workflow** or **Browse Template Gallery**. For an existing workflow, select **Open Canvas**. The palette on the left contains the steps. Select a step on the canvas to configure its inputs in the inspector on the right.

The [two-step workflow tutorial](workflows.md#build-a-two-step-report) counts saved workflows with a read-only query and formats the result as text. It needs no external model. **Test Step** executes a real action, so review the selected step first. Open **Schedules & Runs** to configure a trigger, run an agent once or inspect run history.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/workflows.png">
  <img src="screens/light/workflows.png" width="100%" alt="Workflow canvas connecting a read-only count query to a formatting step">
</picture>

## 8. Connectors

Use **Add connector** to browse the catalog. Choose a provider, an MCP server or **Custom JSON** for data sent by another application. The [connectors guide](connectors.md) walks through mapping nested fields and delivering records over HTTP.

Search **Your connectors** by name or topic, or use **Needs attention** to find failed runs and unfinished sign-ins. Expand a connector to inspect **Run history**, compare imported and skipped counts, and pause automatic sync or incoming records. Set **Keep original attachments** before syncing a supported provider if you need to download originals in **Conversations**. Review [which files each source supplies](connectors.md#keep-original-files). For a one-time upload, choose **Import data** and select MBOX, EML, Plaud JSON or MCP JSON.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/connectors.png">
  <img src="screens/light/connectors.png" width="100%" alt="Connector catalog and run history for a fictional transit project">
</picture>

## 9. Import & Backup

Choose **ChatGPT**, **Claude**, **Grok**, **Markdown** or **Brain JSON**. Drop a file or paste content, check the selected format, and set a default topic or source agent if needed. Choose **Run Import** and inspect the reported counts. The default request limit is 512 MiB in Compose and 100 MiB for the standalone server.

Use **Export Markdown** for reading and **Export Brain JSON** for a restorable snapshot of conversations, included attachments and graph data. Markdown omits original file bytes. **Include private memories in export** starts unchecked. Even with it off, the JSON contains topics and graph nodes and edges. Keep the file private.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/import-backup.png">
  <img src="screens/light/import-backup.png" width="100%" alt="Import and backup view with a Markdown field test note ready to import and private export disabled">
</picture>

**Restore Snapshot** can update matching records. Test it on an isolated instance first. Reopen a known conversation, compare the decision list and download a known attachment. Check that its SHA-256 matches the original. Some records refer to projects, workspaces or connectors that must already exist on the destination. For full recovery including files, workflows, schedules, credentials and connector settings, follow the [database recovery rehearsal](operations.md#rehearse-recovery-in-isolation) and [backup coverage guide](deployment-security.md#backups-and-disaster-recovery).

## 10. Analytics

**Overview** shows MCP volume, errors and mean latency for the current minute and the previous 14, 29 or 59 minutes. Choose **MCP traffic** to filter the last 120 requests by client, operation or errors. **Pause** freezes the list while monitoring continues. Tool failures count as errors even if the HTTP response is successful. Known client labels come from the MCP initialization handshake and can be missing or self-reported.

The server streams request metadata over the existing WebSocket. It keeps a bounded history in memory per server process. Restarting clears that history and the per-operation totals. The monitor excludes arguments, results, session identifiers and raw errors. Existing memory and activity records have their own retention rules.

**Infrastructure** checks PostgreSQL connectivity, lock waits, connection pool use, cache hits, actual vector indexes, worker queues, workflows and connectors. **File storage** measures the file and attachment tables including indexes and database overhead. It can differ from the sum of uploaded file sizes. Probe latency includes pool wait. PostgreSQL counters such as deadlocks accumulate since the last database statistics reset. Process memory and thread counts need Linux procfs. The database probe runs every 10 seconds while the page is visible.

**Memory** compares daily activity across the latest 60 active dates by turns or estimated tokens. It also shows source totals, top topics and recent activity. The aggregate queries run once a minute while visible. Choose **Refresh** for current results.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/analytics.png">
  <img src="screens/light/analytics.png" width="100%" alt="Analytics overview showing MCP activity, requests, storage and PostgreSQL health on an isolated test server">
</picture>

### Diagnose a missing agent turn

| Observation | What to check next |
| --- | --- |
| No request appeared | Choose **Resume** if the list is paused. Clear the client filter and **Errors only**. Check the client's server address, then make a fresh tool call. A normal browser save uses REST and won't appear as an MCP request. |
| Discovery succeeded but there is no `memory_store_turn` | Discovery lists capabilities. Verify the client invoked a write and check [which hooks capture history](agents.md#what-the-hooks-capture). Some integrations write through REST. |
| The tool call failed | Check the error in the calling client. The traffic panel omits raw errors. Check the client key and **Infrastructure** for connectivity or lock waits. |
| The call succeeded but search looks empty | Confirm the returned thread ID, reset filters and try keyword search. Check whether an existing external ID caused a replay to be skipped. Review the [indexing queue](operations.md#distinguish-a-saved-turn-from-a-searchable-turn) before submitting the same data again. |

## 11. Agent Setup

Choose **Local** or **Remote HTTPS**, check the displayed `/mcp` endpoint and select a client tab. Copy the relevant configuration and instructions. If the server requires a key, use **API keys → Create Key** and save the secret when it appears. Configuration examples use placeholders. To update existing skills and hook scripts on another machine, use **Download brain-agents.zip** and follow the [refresh instructions](agents.md#refresh-installed-agents).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/setup-hub.png">
  <img src="screens/light/setup-hub.png" width="100%" alt="Agent Setup showing the skills download, local MCP endpoint and Codex CLI configuration">
</picture>

Run `node scripts/check-brain.mjs` against your chosen server to verify capabilities. After refreshing a client, reconnect it to pick up changed tool schemas.

The [agent guide](agents.md) covers the 13 client profiles, generic MCP setup, history imports and [testing a handoff](agents.md#verify-a-handoff).
