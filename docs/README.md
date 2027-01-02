# Neural Workbench documentation

[Home](../README.md) · [Install locally](../README.md#quick-start) · [Screenshots in both themes](gallery.md) · [HTTP and CLI reference](reference.md) · [Troubleshooting](reference.md#troubleshooting)

## Pick a starting point

| What you have | First task | How to tell it worked |
| --- | --- | --- |
| A browser and a running server | [Save a decision and attach its evidence](tutorial.md#1-keep-the-policy-with-the-decision) | Search for `550`, open the thread and download the fare policy. |
| Two AI clients | [Set up a client](agents.md#connect-one-client) and [pass the same thread ID](agents.md#verify-a-handoff) | The second client can name the original author, current decision and next step. |
| A checkout on another machine | [Review a complete baseline](code-graph.md#build-a-usable-index) and [inspect its callers](code-graph.md#find-the-impact-of-a-change) | The expected file count, branch and symbol definition match your checkout. |
| A project you can experiment with | [Try the five-file transit exercise](tutorial.md) | Recover the exact snapshot in a separate directory and run both tests. |
| A feed or archive | [Choose a connector](connectors.md) or [import existing conversations](agents.md#backfilling-existing-conversations) | Replay a test item. Check its ID, original bytes and the skipped count. |
| An application to integrate | [Write a retryable record](reference.md#retry-a-delivery-without-duplicating-it) and [read its handoff over MCP](mcp-protocol.md#read-a-handoff-from-node) | You see one stored record after two requests. The handoff names the expected writer. |
| A recurring report | [Build a two-step workflow](workflows.md#build-a-two-step-report) | Compare the query result with the formatted output before scheduling it. |
| A server with existing data | [Identify the database](operations.md#identify-the-running-database), [verify a backup](operations.md#rehearse-recovery-in-isolation) and [review the upgrade procedure](operations.md#upgrade-the-application) | Your isolated restore passes count, reference and byte checks. |

## Follow a record across the system

A **topic** groups related discussions. A **thread** preserves one conversation and its latest handoff. A **memory** is an individual stored item, such as a turn, note or imported message. One request containing a user message and an answer can create two memories. A **handoff** summarizes the current goal, decisions and next steps. Use the messages and files to verify it.

A **project** contains one or more **workspaces**. A workspace tracks the files you push from a machine or checkout. A **snapshot** fixes the file set at a point in time. The code graph uses the current workspace. A historical snapshot can recover prior bytes even after a path has changed or disappeared.

| Identifier to keep | Why it matters | Where to use it |
| --- | --- | --- |
| `thread_id` | Two discussions can share a topic. | Exact [MCP resume](mcp-protocol.md#example-handoff) and thread attachments |
| `memory_id` and `attachment_id` | One conversation can have many messages and files with the same name. | [File listing, download and byte paging](reference.md#file-attachments) |
| `workspace_id` and relative path | The same project may be checked out on several machines. | [Code queries and file sync](agents.md#build-a-workspace-from-a-checkout) |
| `snapshot_id` and `blob_hash` | The first identifies a revision. The second identifies the exact original bytes. | [Recover a specific revision](tutorial.md#5-reproduce-the-result-in-another-checkout) |
| Connector ID and upstream item ID | A stable source identity makes delivery retries safe. A changed revision may need a new ID. | [Custom ingestion](connectors.md#receive-json-from-another-application) |
| Workflow ID and run ID | A definition can change between executions. | [Run output, skipped steps and side effects](workflows.md#diagnose-a-run) |

## Choose what leaves a machine

- An MCP connection exposes tools. [Installed instructions, hooks and imports](agents.md#decide-what-to-capture) determine what reaches Brain. Check each profile before turning capture on.
- A local Git impact check sends changed paths. A snapshot push sends the selected contents. A full scan can include ignored files. [Inspect the preview first](code-graph.md#check-local-git-changes).
- A provider connector can store selected messages and optionally original files. [Retention settings](connectors.md#keep-original-files) differ from explicit attachment submissions.
- A local embedding provider keeps inference on the server. Hosted clients, remote model steps, command steps and external connectors have their own destinations. [Review access and deployment](deployment-security.md) before connecting them.
- A Brain JSON export covers conversations, eligible attachments and graph data. [Back up PostgreSQL and deployment settings](operations.md#back-up-the-database) to recover the entire installation.

## Find a missing result

| Symptom | First check | Next step |
| --- | --- | --- |
| Another agent resumes the wrong task | Compare both base URLs and specify `thread_id`. | [Check the client and capture policy](agents.md#verify-a-handoff). |
| Search misses a saved note | Reset filters, choose all kinds and search by a distinctive term. | [Check embeddings independently of storage](operations.md#distinguish-a-saved-turn-from-a-searchable-turn). |
| A file appears in Git but is absent in Projects | Compare the machine, snapshot and file count. | [Create a complete reviewed baseline](code-graph.md#build-a-usable-index). |
| A dependency looks missing | Inspect the file itself, skipped paths and graph limits. | [Compare file and symbol impact](code-graph.md#find-the-impact-of-a-change) and run tests. |
| The server appears empty after an update | Pause further writes. Confirm the Compose project and database volume. | [Check the installation before restoring anything](operations.md#troubleshoot-by-symptom). |

## Reference and design

[All 11 views](workbench.md) · [MCP tools and examples](mcp-protocol.md) · [HTTP endpoints](reference.md#rest-api-endpoints) · [Command line](reference.md#command-line) · [Environment](reference.md#environment-variables) · [Architecture](architecture.md) · [Benchmark results](../benchmarks/baseline.md) · [Development](../CONTRIBUTING.md)

The [proposed upgrade and migration plan](upgrade-plan.html) describes future changes. Download the HTML and open it locally to use the rehearsal checklist. For an upgrade supported by the current release, use the [operations runbook](operations.md) instead.
