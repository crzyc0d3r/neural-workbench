# Neural Workbench

**Keep a project’s decisions, conversations, files and code history together across AI tools.** Neural Workbench is a self-hosted application with a browser interface, an MCP server for AI clients and an HTTP API for your own integrations.

[Install locally](#quick-start) · [Use an existing server](docs/agents.md#connect-one-client) · [Follow a real example](docs/tutorial.md) · [Light and dark screenshots](docs/gallery.md) · [Documentation](docs/README.md)

Suppose you agree on a pricing rule in ChatGPT, review the code in Claude Code and ask Codex to run the tests. Each client can resume the same thread, read the policy you attached and see which checkout and revision you reviewed. The next person can inspect where the decision came from before acting on it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screens/threads-handoff.png">
  <img src="docs/screens/light/threads-handoff.png" width="100%" alt="A fare review shared by three agents. The original policy, current goal, decisions and next action are visible above the conversation.">
</picture>

*One thread in Conversations.* [Light](docs/screens/light/threads-handoff.png) · [Dark](docs/screens/threads-handoff.png) · [Explore all 11 views](docs/workbench.md)

## What you can do

**Brain** is the server behind the Workbench. It stores the records you submit in PostgreSQL. Connect one client, several agents or just use the browser. A local embedding model handles semantic search. You can add external models, mailboxes and other services when a task calls for them.

| What you want to do | How it works |
| --- | --- |
| [Continue work in another client](docs/agents.md#verify-a-handoff) | Save the exchange with its author, original files and next steps. Pass the thread ID to the next agent, or copy a handoff into a client without MCP. |
| [Recover the reasoning behind a decision](docs/workbench.md#2-search) | Search words, meaning or linked concepts. Filter by author and date, explore a neighborhood in the knowledge graph and open the original conversation. |
| [Compare work across machines](docs/workbench.md#6-projects) | Give each checkout a workspace. Browse folders, preview code, compare two snapshots and recover an earlier file, including binary assets and uncommitted edits. |
| [Review the impact of a change](docs/code-graph.md) | Follow callers, imports and possible execution paths. Inspect suggested tests, preview a semantic rename and trace references in documents, diagrams or recordings. |
| [Bring in external records](docs/connectors.md) | Connect a mailbox, Plaud account or MCP server. Map incoming JSON fields and choose which original files to retain. |
| [Import older records and follow changes](docs/connectors.md#import-older-records) | Scan a date range or the full source in batches. Pause and resume, inspect skipped records, follow updates or rebuild embeddings from retained text. |
| [Automate repeatable work](docs/workflows.md) | Connect searches, SQL, models, local commands and transformations. Run independent branches in parallel, schedule a workflow and inspect each step’s output. |
| [Check the running system](docs/workbench.md#10-analytics) | Watch live MCP requests and errors. Check database health, indexing queues, file storage, workflow failures and activity by source. |

**You control capture.** An MCP connection gives the client tools. Its instructions, hooks and [history imports](docs/agents.md#backfilling-existing-conversations) determine what gets saved. Registering a local folder does not upload its contents. A snapshot changes when you push or edit files in Brain. Git branches, commits and your local working tree remain separate.

## How the pieces fit together

The [Atlas Transit tutorial](docs/tutorial.md) walks through one decision from discussion to verification. Everything you need is in the [five example files](examples/atlas-transit). You can follow it without connecting a paid model or uploading your own code.

| Step | What to do | What to verify |
| --- | --- | --- |
| 1. Preserve the rule | Attach the fare policy and record that a two-zone ride costs 550 cents. | A second client can retrieve the policy and repeat the decision from the same thread. |
| 2. Inspect the code | Push the example, open `src/fares.js` and ask what depends on `calculateFare`. | The graph reaches `planJourney`, the policy and the journey test. |
| 3. Check the revision | Preview a rename and retrieve the original snapshot into a separate directory. | Both included tests pass. You can recover the original policy even after a later edit. |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screens/fare-impact.png">
  <img src="docs/screens/light/fare-impact.png" width="100%" alt="Upstream dependencies of calculateFare, including the journey planner, the policy document and the journey test.">
</picture>

*The knowledge graph connects topics, people and concepts. The code graph follows files and symbols in one workspace.* [Open both themes](docs/gallery.md#inspect-a-change) · [Understand the limits of static analysis](docs/code-graph.md#find-the-impact-of-a-change)

## Quick start

**Already running Brain?** [Identify and back up the current database](docs/operations.md#identify-the-running-database) before an upgrade. [Connect a new client](docs/agents.md#connect-one-client) to the same server to keep working with existing data.

For a new installation, use Docker with the Compose plugin and Git. The container builds the browser app and Rust server. The default local embedding model can run on the CPU. A GPU and a paid AI account are optional. Install Node.js 22 or newer on your host for the setup, history and sync scripts.

### 1. Prepare a fresh installation

```sh
git clone https://github.com/crzyc0d3r/neural-workbench.git
cd neural-workbench
cp .env.example .env
```

Start from a shell without client credentials. Compose forwards `BRAIN_API_KEY` to the server, which grants that key administrator privileges at startup.

Set `POSTGRES_PASSWORD` in `.env` to a unique URL-safe value **before the first start**. For example, use the output of `openssl rand -hex 32`. Leave `DATABASE_URL` unset so Compose builds it from the database settings.

> [!IMPORTANT]
> The default Compose setup publishes the app on loopback. In `local_open` mode **every caller who can reach Brain has administrator access**. The supplied [Compose file](docker-compose.yml) also mounts local CLI directories, including writable Claude settings. Review or remove those mounts before starting. Configure [secured access and HTTPS](docs/deployment-security.md) before sharing the server, enabling a tunnel or using a hosted client.

### 2. Start and verify

```sh
docker compose up -d --build --wait
docker compose ps
curl -fsS http://127.0.0.1:8787/api/health
```

The first build compiles Rust and prepares the document and speech tools. Brain caches its local embedding model on first use. Both `db` and `brain` should be healthy. The [health endpoint](http://127.0.0.1:8787/api/health) should return the following on the default stack.

```json
{"db":"connected","pgvectorscale":true,"status":"ok"}
```

### 3. Save something you can find again

1. Open [Neural Workbench](http://127.0.0.1:8787/). Choose **New note**, set **Topic** to `fares`, **Conversation Title** to `Atlas fare review` and enter *Keep the two-zone fare at 550 cents.* Choose **Save Memory**.
2. Press **Ctrl+K** or **⌘K**. Choose **Keyword FTS**, search for `550` and choose **Open Thread**. Try a differently worded question in **Semantic Vector** once indexing finishes.
3. In **Conversations**, attach the [example fare policy](examples/atlas-transit/fare-policy.md) or edit the handoff. Continue with the [guided project exercise](docs/tutorial.md).

If startup fails, check `docker compose logs --tail=80 db brain` and the [troubleshooting guide](docs/reference.md#troubleshooting). Use `docker compose stop` to stop the services while keeping their data.

## Connect your agents

Open **Agent Setup** for 13 client profiles or **Other MCP client**. Local HTTP clients connect to `http://127.0.0.1:8787/mcp`. For a client that starts a local subprocess, use the [stdio bridge](scripts/brain-mcp-stdio.mjs). Point every client at the same Brain installation.

```sh
node scripts/check-brain.mjs --url http://127.0.0.1:8787
node scripts/brain-connect.mjs --agent list
node scripts/brain-connect.mjs --agent codex --url http://127.0.0.1:8787 --dry-run
```

The diagnostic checks the 14 tools, seven code graph modes, file support, prompts and guide without reading conversations. Review the installer preview, then replace `--dry-run` with `--apply` for the client you selected. Reconnect clients that cache their tool list. The [agent guide](docs/agents.md) covers supported clients, existing history, hooks, skills and the downloadable Windows and WSL kit.

### Switch between agents mid-conversation

Ask the first agent to call `memory_store_turn` with the decision and next steps. Give the returned `thread_id` to a second agent and ask it to call `memory_resume`. Check the handoff and recent messages before proceeding. Without MCP, use **Copy Handoff Prompt** in the conversation.

Connecting a client gives it tools. What gets captured depends on the client's instructions, hooks and any history imports you run. Review [what each integration captures](docs/agents.md) before connecting sensitive projects.

## Sync uncommitted code across machines

A **project** groups **workspaces**, usually one per checkout or machine. Each push saves a snapshot on Brain. You choose when to send code and when to bring it back into a local directory.

- **First snapshot.** A normal `brain-sync.mjs push` inside a Git checkout sends changed and untracked paths. A clean checkout can send nothing. Use a reviewed full snapshot for a complete baseline. `--all` and non-Git scans can include ignored files such as `.env` and replace the stored file set.
- **Before an edit.** Run `impact` against a symbol or local Git changes. A local impact request sends changed paths and uses the graph already on the server. Push new code to refresh that graph.
- **After a review.** A semantic rename in Brain updates the workspace snapshot. Pull into a separate directory to inspect it before updating your checkout. Pull can overwrite files and apply deletions. Git commits and branches remain under your control.

[Follow the sync commands](docs/agents.md#build-a-workspace-from-a-checkout) · [Understand impact and rename](docs/code-graph.md)

## Store and retrieve files

| Where the original belongs | How to save it |
| --- | --- |
| A particular version of a project | **Projects → Files → Upload file** or `brain-sync.mjs blob put`. Download current or historical bytes, including binary files. |
| A conversation or one message | **Attach file** on the thread or the paperclip on a memory. The file follows its owner's visibility. |
| A record from another system | Enable **Keep original attachments** for the relevant provider or supply files explicitly with an incoming record. Retention is opt-in. Only records actually fetched again can acquire previously omitted files. |
| A source for code analysis | Use **Index synced file** to keep both the original and its extracted evidence. A direct **Sources** upload stores the extraction. Save the original separately when you need it later. |

Direct file uploads accept up to **64 MiB** each, subject to the configured request limit. An inline MCP turn accepts up to **1 MiB total**. Graph extraction has [separate limits by format](docs/code-graph.md). Agents can page through file content or use the [raw HTTP endpoints](docs/reference.md#file-attachments) for larger transfers.

## Architecture and data ownership

One Rust service hosts the React workbench, the Model Context Protocol (MCP) endpoint, the REST API and a WebSocket event stream. PostgreSQL 17 holds messages, graph links, original files, revisions and execution state. A successful write can return before the embedding worker finishes. Verify an acknowledged record by ID while semantic indexing catches up.

![An installation with browser, agent and API clients, a Rust server, indexing workers and one PostgreSQL database](docs/architecture.svg)

- **Access.** The installation is a shared trust boundary. The private flag filters results. Clients with access can explicitly request private data. [Review permissions](docs/deployment-security.md) before connecting remote services or people.
- **External processing.** Local embeddings run on the server. A hosted agent, remote model, command step or connector can receive the inputs you send it. Review those routes separately.
- **Recovery.** Brain JSON exports include eligible conversation attachments and graph data. Restoring an entire instance requires a [verified database backup and deployment configuration](docs/operations.md#back-up-the-database).

## What the benchmarks found

Nine suites compare the running server with alternative designs. On the standard synthetic history, incremental sync cut upload bytes by **71%** when few assets changed. File-level impact found **90 of 90** affected tests with six extra suggestions. Symbol-level analysis missed 12. In the independent search collection, combining BM25 and vector rankings outscored the current hybrid ranker. Replaying saved rankings measures result quality only.

[Read the findings and caveats](benchmarks/baseline.md) · [Reproduce the experiments](benchmarks/README.md) · [Download the report and raw evidence](benchmarks/evidence/681a9e9.zip)

Extract the archive and open `standard-1729/report.html`. The report works offline. The [proposed upgrade and data migration plan](docs/upgrade-plan.html) explains how to test improvements while keeping the current records and read paths available. Download the HTML to use the checklist. For an upgrade today, use the [current operating procedure](docs/operations.md#upgrade-the-application).

## Guides

[Browse by task, identifier or symptom](docs/README.md) · [Compare the light and dark interfaces](docs/gallery.md)

| For | Start here |
| --- | --- |
| First-time users | [Guided example](docs/tutorial.md) · [All 11 views](docs/workbench.md) |
| Agent users | [Client setup, history and skills](docs/agents.md) · [MCP tools and handoffs](docs/mcp-protocol.md) |
| Developers reviewing code | [Code graph, impact, renaming and source extraction](docs/code-graph.md) |
| Integrators | [Connectors and custom records](docs/connectors.md) · [Workflows and scheduled agents](docs/workflows.md) |
| Operators | [Deployment and security](docs/deployment-security.md) · [Monitoring, upgrades and recovery](docs/operations.md) |
| Contributors | [Architecture and storage](docs/architecture.md) · [API, environment, tests and troubleshooting](docs/reference.md) · [Development guide](CONTRIBUTING.md) |

[MIT license](LICENSE) · Copyright © 2026 crzyc0d3r
