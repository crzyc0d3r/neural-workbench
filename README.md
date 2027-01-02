# Neural Workbench

**A self-hosted workspace where people and AI agents share decisions, files, code and repeatable tasks.** Start a design discussion in ChatGPT, bring the decision into Claude Code, then ask Codex which tests a change could break. Each client can pick up the same conversation, inspect the same project snapshot and leave a handoff for the next person or agent.

[Quick start](#quick-start) · [Try the example project](docs/tutorial.md) · [Connect an agent](docs/agents.md) · [Tour the UI](docs/workbench.md) · [Run a server](docs/deployment-security.md) · [All guides](#guides)

**Brain** is the service behind the Workbench. It keeps the original messages, who contributed them, the files you chose to save and a running summary of unfinished work. You can use it from the browser, from an editor or AI client through the Model Context Protocol (MCP), or from scripts over HTTP. One installation can serve several tools and machines.

![A fare review in Conversations. Three agents share a decision, an attached policy, a current goal and the next test to run.](docs/screens/threads-handoff.png)

## What you can do

| When you need to… | What to open | What you get |
| --- | --- | --- |
| Resume work in another AI client | [Conversations](docs/workbench.md#3-conversations) | A thread with the original turns, agent history, attached files, decisions, current goal and next steps. Copy a handoff or resume by ID. |
| Find out why something changed | [Search, Timeline and Knowledge Graph](docs/workbench.md#2-search) | Search by exact terms, meaning or relationships. Filter by date, source, topic or kind and open the supporting messages. |
| Review work across machines | [Projects](docs/workbench.md#6-projects) | A folder tree, symbol search, file previews, binary downloads and before/after comparisons of versioned snapshots, including uncommitted work. |
| Decide what to test before an edit | [Code graph](docs/code-graph.md) | Follow callers, dependencies and execution paths. See affected tests and risk factors, preview a rename, or link a PDF, diagram or recording to source code. |
| Collect evidence from other tools | [Connectors](docs/connectors.md) | Bring in mail, meeting notes, MCP resources and custom JSON records. Map fields, choose whether to retain original attachments and inspect sync results. |
| Repeat a task on a schedule | [Workflows & Agents](docs/workflows.md) | Connect retrieval, SQL, models, CLI agents and transformations on a canvas. Test a step, run branches in parallel, inspect outputs and save a result to memory. |
| See what the system is doing | [Analytics](docs/workbench.md#10-analytics) | Watch MCP calls arrive, investigate errors and latency, check PostgreSQL and indexing queues, and track storage and memory activity by source. |

## How the pieces fit together

Suppose a transit team wants to cap the price of long journeys. The product discussion says that a two-zone ticket must still cost 550 cents. A coding agent needs the policy, the function that calculates fares and a way to check its work.

1. **Keep the decision.** Save the discussion as a thread and attach the fare policy. The next agent reads the goal and follows the original messages when it needs the reasoning.
2. **Check the code.** Sync a workspace, select `calculateFare` and inspect its incoming links. The example finds the caller `planJourney`, the policy document and the journey tests.
3. **Review the result.** Compare snapshots, run the affected tests in a checkout and leave the result in the handoff. If the team repeats this review, build a workflow for it.

[Run this example end to end](docs/tutorial.md) with the [five files included in the repository](examples/atlas-transit). It needs no model API key and never requires uploading your own repository.

![Impact analysis for calculateFare with direct references, an indirect test and the source paths to inspect](docs/screens/fare-impact.png)

The **knowledge graph** connects memories, people, projects and concepts. The **code graph** describes a particular workspace snapshot. A thread can refer to a project across many revisions. For an impact report, check the selected machine and snapshot first. Static analysis can miss dynamic calls, and a suggested test still needs to run.

## Quick start

Use Docker with the Compose plugin and Git. The container builds the browser app and Rust server. The default local embedding model can run on the CPU. A GPU and a paid AI account are optional. Install Node.js 22 or newer on your host for the setup, history and sync scripts.

### 1. Prepare a local installation

```sh
git clone https://github.com/crzyc0d3r/neural-workbench.git
cd neural-workbench
cp .env.example .env
```

Start from a shell without client credentials. Compose forwards `BRAIN_API_KEY` to the server, which grants that key administrator privileges at startup.

Set `POSTGRES_PASSWORD` in `.env` to a unique URL-safe value **before the first start**. For example, use the output of `openssl rand -hex 32`. Leave `DATABASE_URL` unset so Compose builds it from the database settings. If you already have data, follow the [upgrade and backup procedure](docs/operations.md) first.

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

1. Open [Neural Workbench](http://127.0.0.1:8787/). Choose **New note**, give it the topic `fares` and enter *Keep the two-zone fare at 550 cents.* Choose **Save Memory**.
2. Press **Ctrl+K** or **⌘K**. Choose **Keyword FTS**, search for `fare` and choose **Open Thread**. Try a differently worded question in **Semantic Vector** once indexing finishes.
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
| A record from another system | Enable **Keep original attachments** for the relevant provider or supply files explicitly with an incoming record. Provider retention is opt-in and does not backfill earlier mail. |
| A source for code analysis | Use **Index synced file** to keep both the original and its extracted evidence. A direct **Sources** upload stores the extraction. Save the original separately when you need it later. |

Direct file uploads accept up to **64 MiB** each, subject to the configured request limit. An inline MCP turn accepts up to **1 MiB total**. Graph extraction has [separate limits by format](docs/code-graph.md). Agents can page through file content or use the [raw HTTP endpoints](docs/reference.md#file-attachments) for larger transfers.

## Architecture and data ownership

The Rust service hosts the React app, REST API, WebSocket stream and MCP endpoint. PostgreSQL 17 stores conversations, graph links, snapshots, attachment bytes and workflow state. Background workers build embeddings for vector search. Hybrid search combines text, vector and graph matches.

![Architecture of a self-hosted Brain installation](docs/architecture.svg)

Local embeddings work without sending text to an external provider. Connecting external models, hosted clients or remote services can send them the inputs you choose. **Private** filters visibility within this shared installation. Treat database users, agents and anyone with server access as trusted.

Brain JSON exports include visible conversation attachments. For complete recovery, back up PostgreSQL and the deployment configuration as described in [Operations](docs/operations.md).

## Guides

| For | Start here |
| --- | --- |
| First-time users | [Guided example](docs/tutorial.md) · [All 11 views](docs/workbench.md) |
| Agent users | [Client setup, history and skills](docs/agents.md) · [MCP tools and handoffs](docs/mcp-protocol.md) |
| Developers reviewing code | [Code graph, impact, renaming and source extraction](docs/code-graph.md) |
| Integrators | [Connectors and custom records](docs/connectors.md) · [Workflows and scheduled agents](docs/workflows.md) |
| Operators | [Deployment and security](docs/deployment-security.md) · [Monitoring, upgrades and recovery](docs/operations.md) |
| Contributors | [Architecture and storage](docs/architecture.md) · [API, environment, tests and troubleshooting](docs/reference.md) · [Development guide](CONTRIBUTING.md) |

[MIT license](LICENSE) · Copyright © 2026 crzyc0d3r
