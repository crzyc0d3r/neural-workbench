# Workflows & Agents

[Home](../README.md) · [Atlas Transit tutorial](tutorial.md) · [Workflow API](reference.md#workflows-agents-and-schedules)

Open **Workflows & Agents** to build a workflow, run a single agent, or schedule a repeatable task. A workflow is a directed acyclic graph (DAG). A step can use the output of an earlier step, and independent steps can run in parallel.

| Goal | Starting point |
| --- | --- |
| Verify the runner without calling a model | [Build a two-step report](#build-a-two-step-report) |
| Draft a review with several specialists | [Start from a template](#start-from-a-template) and select a provider for each model step |
| Check a proposed code change | [Run an impact check](#run-an-impact-check) against a synced workspace |
| Ask one question about a workspace | [Launch a remote agent](#launch-a-remote-agent) |
| Repeat work on a cadence | [Schedule and inspect runs](#schedule-and-inspect-runs) |

The **workflow** is the editable definition. A **run** records the inputs, status, outputs and logs of an execution. A **schedule** dispatches a saved workflow or a prompt. Running is a real server action, including when you test a single step. Review data destinations, costs and expected side effects first.

## Build a two-step report

Count the workflows saved in Brain and turn the result into a sentence. This example uses the built-in database connection and needs no model, provider key, or code workspace.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/workflows.png">
  <img src="screens/light/workflows.png" width="100%" alt="Workflow canvas connecting a read-only count query to a formatting step">
</picture>

1. Choose **New Workflow**, select the starter **AI Analyst** step and press **Delete**. If the library is empty, **Start Blank Canvas** also works. Name the workflow `Workflow count` and choose the **Database** category.
2. In the **Step Palette**, click **+** beside **SQL Query**. In the inspector, set the title to `Count workflows` and the key below it to `count`. Keep **Brain Postgres (Read-Only)** selected and replace the sample SQL with `SELECT count(*)::int AS total FROM workflows`.
3. Select **Test Step** in the inspector, then click **Test Step** at the bottom. Look for one row with a `total` field. A new installation can return zero here.
4. With **Count workflows** still selected, click **+** beside **Transform / Template**. The canvas connects the two steps. Name the new step `Format the count` and set its key to `format`. In **Configure**, choose **Render Template** and enter `Saved workflows — {{previous.rows.0.total}}` under **Markdown / Text template**.
5. Choose **Save**, then **Run Workflow**. In the run console, select the transform step and open **Formatted Output**. If this is your first saved workflow, the result is **Saved workflows — 1**. The count includes the report itself.

**Test Step** runs the selected step with sample or editable upstream data. The step itself executes on the server. A provider can charge for a call, a command can change files, and **Store Memory** can create a real memory. Review the configuration before testing a template.

## Wire steps and pass data

![Workflow count passes a SQL result to a template. An optional Store Memory step makes the report searchable.](workflows.svg)

Click **+** with a step selected to add a successor. To lay out independent steps, drag them from the palette, then drag an output port to the next step. A wire establishes a dependency. A placeholder alone does not enforce execution order. The server rejects cycles and duplicate step keys. In the inspector use keys starting with a letter and containing only letters, digits and underscores.

| Expression | Value |
| --- | --- |
| `{{previous.output}}` | Output of the first upstream step. Use this for a single incoming wire. |
| `{{count.rows.0.total}}` | The `total` field in the first row from the `count` step. Use explicit keys when branches meet. |
| `{{prompt}}` and `{{input.query}}` | The run prompt and a field from the run's JSON input. |
| `{{steps.count.rows}}` | The full array of rows. A field containing just one placeholder can preserve an array, object, number or boolean. Mixed text renders a string. |
| `{{item}}` and `{{index}}` | Current item and zero-based index inside **Parallel Map**. Use `{{item.title}}` for a field in an object. |
| `{{now}}` | Current UTC timestamp. Avoid step names such as `now` or `previous` that shadow special bindings. |

**Run Workflow** saves pending edits and sends the project and workspace selection. It leaves the run prompt and input empty. For a template that expects them, set concrete values in the steps or pass a body like `{"prompt":"Review the parser","input":{"query":"imports"}}` to `POST /api/workflows/{id}/run`. The workflow goal is descriptive. Missing references can produce empty text, so check **Execution Logs** for unresolved placeholders.

The runner executes up to four ready steps at a time per run. **Condition Router** has separate **True** and **False** ports. A step with no active incoming branch is skipped. A join can still run after the chosen branch completes. A failed dependency skips its downstream steps. To combine parallel results into one predictable final output, connect them to a single **Transform / Template** or **Agent Synthesizer**.

**Parallel Map** accepts an array, a reference such as `{{fetch.items}}`, or a list of lines. Choose a template, HTTP request or model call per item. The runner preserves item order and defaults to 25 items and four concurrent operations. The maximums are 200 items and eight concurrent operations. A partial success can produce a completed step with failed items. Check `failed` and each entry's `ok` and `error` in `results` before using the output. If every item fails, the step fails.

## Start from a template

Choose **Browse Template Gallery** → **Preview** → **Load into Canvas**. The 24 built-in templates include **Parallel Architecture Review Pipeline**, **Code Graph Refactor Planner**, and **Brain Database Health Report**. Check every step's inputs, model, database, connector, and commands before running. Use **Save as Template** to make your own version available under **My Custom Templates**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/workflow-templates.png">
  <img src="screens/light/workflow-templates.png" width="100%" alt="Workflow Template Gallery with category and capability filters, step previews, and Load into Canvas buttons">
</picture>

| I want to… | Steps to use |
| --- | --- |
| Read indexed context or imported records | **Brain Graph Query**, **Connector Fetch**, **SQL Query** |
| Collect material from external services | **Web Search**, **Web Fetch**, **HTTP Request**, **MCP Tool** |
| Analyze or combine results | **AI Agent**, **Brain Graph Agent**, **CLI Agent**, **Agent Synthesizer** |
| Branch, process a list, or format output | **Condition Router**, **Parallel Map**, **Transform / Template** |
| Run a server command or save a result for later recall | **Shell Command**, **Store Memory** |

**Connector Fetch** searches records already imported into Brain. It does not start a provider sync. In **Source filter**, **All** covers email, Plaud and external MCP memories. The server returns up to 200 records, newest first, with a default of 20. Scope the step to a connector or topic. For [Custom JSON](connectors.md#receive-json-from-another-application) notes, use a **Local Brain MCP** step with `memory_recall` and arguments such as `{"query":"platform","topic":"service-alerts","memory_type":"note"}`.

**SQL Query** returns structured rows and a shorter Markdown preview. Inspect `rows`, `row_count` and `truncated` when a report looks incomplete. The server's default is 100 rows and the upper bound is 10,000. Keep input from external records out of SQL text, shell commands and credential fields. Template substitution happens before execution.

## Run an impact check

**Brain Graph Query** finds indexed context with a query, symbol or file filter. The server limits that step to three hops and 100 results. For the [full impact report](code-graph.md#find-the-impact-of-a-change), use the **MCP Tool** step. This example needs the [Atlas Transit workspace](tutorial.md) and no model.

1. Add **MCP Tool**, set its step key to `review`, choose **Local Brain MCP** and enter `code_graph_query` as **Tool Name**. In secured mode the local step can use the server's configured `BRAIN_API_KEY`. The user's browser session does not supply the workflow's MCP credentials.
2. Under **Arguments (JSON)**, replace the UUID in this example with the Atlas workspace UUID. The MCP arguments need their own workspace ID even when the workflow has a selected workspace.

```json
{
  "workspace_id": "<workspace UUID>",
  "mode": "impact",
  "file_path": "src/fares.js",
  "symbol_name": "calculateFare",
  "depth": 3
}
```

3. Choose **Test Step**. Check the returned snapshot, the selected symbol and the relationship to `planJourney`. If the response reports ambiguity, use the exact graph `node_id` in place of the path and symbol.
4. Connect **Transform / Template** and enter `Risk {{review.json.impact.risk}} · {{review.json.impact.direct}} direct dependents`. Run both steps and compare the report to **Projects → Code graph → Impact**. For a change report, use `"mode":"changes"` and remove the symbol and path. The comparison then uses the latest snapshot and its parent.

Inspect the [step catalog and template definitions](../frontend/src/lib/workflowCatalog.ts) for additional examples. Local and external MCP calls can also invoke write tools. Review their arguments and permissions before testing or scheduling them.

## Choose a model, CLI, or database

Open **Models, CLIs & DBs** in the library. These settings belong to the server, so a local model or CLI must be reachable from the machine or container running `brain-server`.

| Tab | What to configure |
| --- | --- |
| **Cloud & Custom Models** | Choose **Add Provider**, enter the provider settings and model ID, then use **Discover & Test Models**. Custom OpenAI-compatible endpoints are supported. |
| **Local Models & CLIs** | Check detected Ollama, vLLM, LM Studio, and llama.cpp servers and installed command-line agents. **Register CLI** adds a custom profile. |
| **Databases** | Use Brain Postgres or add a PostgreSQL connection or server-side SQLite file. Use read-only credentials for reports. |

Set a workflow default in the canvas toolbar or select **Cloud**, **Local**, or **Agent CLI** under a step's **Executor Assignment**. With no explicit selection, automatic model resolution checks the enabled default provider, server API keys, local Ollama, then the Claude CLI. Choose an explicit provider when the destination matters. A **Brain Graph Agent** can also call a model.

For code tasks, sync a project in **Projects**. Select it and its workspace in the workflow library before creating the workflow. Shell commands, explicit CLI steps, SQL writes and inline database connection strings require admin access. The server also restricts sensitive Brain SQL objects. Keep provider secrets out of workflow text, templates, outputs and logs.

**Check the execution directory before running commands.** The [runner](../backend/src/taskgraph.rs) can use the registered path directly if the server sees it, then checks a configured `BRAIN_HOST_WORKSPACE_ROOT` mapping. Changes in these directories persist. Otherwise it materializes active synced files, including binary files, in a temporary directory for the run. That copy can lack Git metadata, installed dependencies and executable permissions. Changes in it disappear after the run. A run with no workspace starts with an empty temporary directory when it needs a working directory.

## Launch a remote agent

1. Select the intended project and workspace, then open **Schedules & Runs → Quick Remote Agent**.
2. Choose **Brain Graph Agent** and ask a focused question, such as *Where does the planner call calculateFare?* Enter `src/fares.js, src/trip.js` under **Focus File Paths**.
3. Leave disk fallback off to use indexed context. When enabled, the server can try missing requested paths in the working directory. This setting controls context retrieval. A selected CLI or shell command can still access the server's filesystem.
4. Choose **Launch Agent**. Inspect **Run History** for the result. Check the execution logs to see which model ran. An implicit provider failure can produce a deterministic graph summary instead. For deterministic indexing questions without a model call, use **Brain Graph Query** or a read-only local MCP tool.

## Schedule and inspect runs

1. Open **Schedules & Runs** → **Schedules**. Choose **Run a Workflow** for a saved graph or **Run an AI Prompt** for a graph agent task. For a one-off agent run, use **Quick Remote Agent** instead.
2. Choose a cadence and select **Create Schedule**. To reproduce **Friday inventory** below, select **Workflow count** and use **Custom cron** with `0 9 * * 5` for Fridays at 09:00 UTC. Interval presets run every 15 minutes or every hour. **Once at a date & time** takes local time.
3. The scheduler checks for due work every ten seconds while the server is running. Each scheduled workflow uses the saved definition at dispatch. **Run now** adds an immediate run and keeps the next scheduled time. **Pause** stops future automatic starts.
4. Open **Run History**, expand a run, and choose **Open in Canvas** for the saved workflow. Compare **Raw JSON Input/Output** with **Execution Logs** to find the first failed step. **Cancel Run** requests cancellation of active work. Side effects already performed remain in place.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screens/workflow-schedules.png">
  <img src="screens/light/workflow-schedules.png" width="100%" alt="Schedules and Runs panel for a workflow inventory">
</picture>

Cron uses five numeric UTC fields in minute, hour, day of month, month and day of week order. Sunday is 0 or 7. When day of month and day of week are both restricted, either can match. The scheduler takes up to ten due schedules per poll. One-time schedules disable themselves after dispatch. Overdue recurring jobs start once and compute the next time from dispatch. Do not assume every missed interval will be replayed.

Runs retain their results and logs in PostgreSQL. On server restart, queued and running jobs are marked failed with `server_restarted`. Check what completed before rerunning them.

To make the report searchable, connect **Store Memory** after **Format the count** and set **Content** to `{{format.output}}`. This creates a non-private `agent_run` memory that can also include the prompt and upstream summaries. Review the data before saving it to shared memory.

### Decide which steps to parallelize

Run independent, read-only branches together when they spend time waiting on different inputs. Keep steps ordered if they modify the same record or depend on the effect of an earlier command. Give a retry a stable event ID when the destination supports it. Inspect the original run for completed side effects before retrying an entire workflow.

The [workflow comparison](../benchmarks/baseline.md#workflow-execution) found a large benefit for eight artificial waits and almost no difference for eight small local transformations. For your workflow compare the same inputs, final output, retry count and wall time in both layouts.

## Diagnose a run

| Symptom | Check |
| --- | --- |
| The run request returned HTTP 201, but the report is missing | Creation queues work. Look up the returned ID with `GET /api/runs/{id}` and inspect the run and node statuses. |
| A step is skipped | Look for a failed prerequisite or an inactive router branch. Check that its wire starts at the intended port. |
| A field renders blank | Inspect the upstream node's raw output, check the step key and wire, and confirm that the prompt or input was supplied. |
| A CLI or model works on the laptop only | Check discovery and authentication from the server or container. A local URL refers to the execution environment. Check quota and timeout errors in the logs. |
| The schedule fired twice | Compare automatic dispatch with **Run now**. Allow for overlapping runs if a task takes longer than its interval. Make writes safe to repeat. |

[Architecture and storage engine](architecture.md) · [API and configuration](reference.md) · [Deployment and security](deployment-security.md)
