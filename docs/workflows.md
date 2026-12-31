# Workflows & Agents

[Home](../README.md) · [Quick start](../README.md#quick-start) · [All guides](../README.md#guides)

Open **Workflows & Agents** to build a workflow, run a single agent, or schedule a repeatable task. A workflow is a directed acyclic graph (DAG). A step can use the output of an earlier step, and independent steps can run in parallel.

## Build a two-step report

Count the workflows saved in Brain and turn the result into a sentence. This example uses the built-in database connection and needs no model, provider key, or code workspace.

![Workflow count on the canvas, with Count workflows connected to Format the count and a read-only SQL query in the inspector](screens/workflows.png)

1. Choose **New Workflow**, select the starter **AI Analyst** step and press **Delete**. If the library is empty, **Start Blank Canvas** also works. Name the workflow `Workflow count` and choose the **Database** category.
2. In the **Step Palette**, click **+** beside **SQL Query**. In the inspector, set the title to `Count workflows` and the key below it to `count`. Keep **Brain Postgres (Read-Only)** selected and replace the sample SQL with `SELECT count(*)::int AS total FROM workflows`.
3. Select **Test Step** in the inspector, then click **Test Step** at the bottom. Look for one row with a `total` field. A new installation can return zero here.
4. With **Count workflows** still selected, click **+** beside **Transform / Template**. The canvas connects the two steps. Name the new step `Format the count` and set its key to `format`. In **Configure**, choose **Render Template** and enter `Saved workflows — {{previous.rows.0.total}}` under **Markdown / Text template**.
5. Choose **Save**, then **Run Workflow**. In the run console, select the transform step and open **Formatted Output**. If this is your first saved workflow, the result is **Saved workflows — 1**. The count includes the report itself.

**Test Step** runs the selected step with sample or editable upstream data. The step itself executes on the server. A provider can charge for a call, a command can change files, and **Store Memory** can create a real memory. Review the configuration before testing a template.

## Wire steps and pass data

![Workflow count passes a SQL result to a template. An optional Store Memory step makes the report searchable.](workflows.svg)

Click **+** with a step selected to add a successor. To lay out independent steps, drag them from the palette, then drag an output port to the next step. A wire establishes a dependency. The server rejects cycles and duplicate step keys.

| Expression | Value |
| --- | --- |
| `{{previous.output}}` | Output of the first upstream step. Use this for a single incoming wire. |
| `{{count.rows.0.total}}` | The `total` field in the first row from the `count` step. Use explicit keys when branches meet. |
| `{{prompt}}` and `{{input.query}}` | The run prompt and a field from the run's JSON input. |
| `{{item}}` and `{{index}}` | Current item and index inside **Parallel Map**. |

**Run Workflow** saves pending edits and sends the project and workspace selection. It leaves the run prompt and input empty. For a template that expects them, set concrete values in the steps or pass a body like `{"prompt":"Review the parser","input":{"query":"imports"}}` to `POST /api/workflows/{id}/run`. The workflow goal is descriptive. Missing references can produce empty text, so check **Execution Logs** for unresolved placeholders.

The runner executes up to four ready steps at a time per run. **Condition Router** has separate **True** and **False** ports. A step with no active incoming branch is skipped. A join can still run after the chosen branch completes. A failed dependency skips its downstream steps. To combine parallel results into one predictable final output, connect them to a single **Transform / Template** or **Agent Synthesizer**.

## Start from a template

Choose **Browse Template Gallery** → **Preview** → **Load into Canvas**. The 24 built-in templates include **Parallel Architecture Review Pipeline**, **Code Graph Refactor Planner**, and **Brain Database Health Report**. Check every step's inputs, model, database, connector, and commands before running. Use **Save as Template** to make your own version available under **My Custom Templates**.

![Workflow Template Gallery with category and capability filters, step previews, and Load into Canvas buttons](screens/workflow-templates.png)

| I want to… | Steps to use |
| --- | --- |
| Read indexed context or imported records | **Brain Graph Query**, **Connector Fetch**, **SQL Query** |
| Collect material from external services | **Web Search**, **Web Fetch**, **HTTP Request**, **MCP Tool** |
| Analyze or combine results | **AI Agent**, **Brain Graph Agent**, **CLI Agent**, **Agent Synthesizer** |
| Branch, process a list, or format output | **Condition Router**, **Parallel Map**, **Transform / Template** |
| Run a server command or save a result for later recall | **Shell Command**, **Store Memory** |

## Choose a model, CLI, or database

Open **Models, CLIs & DBs** in the library. These settings belong to the server, so a local model or CLI must be reachable from the machine or container running `brain-server`.

| Tab | What to configure |
| --- | --- |
| **Cloud & Custom Models** | Choose **Add Provider**, enter the provider settings and model ID, then use **Discover & Test Models**. Custom OpenAI-compatible endpoints are supported. |
| **Local Models & CLIs** | Check detected Ollama, vLLM, LM Studio, and llama.cpp servers and installed command-line agents. **Register CLI** adds a custom profile. |
| **Databases** | Use Brain Postgres or add a PostgreSQL connection or server-side SQLite file. Use read-only credentials for reports. |

Set a workflow default in the canvas toolbar or select **Cloud**, **Local**, or **Agent CLI** under a step's **Executor Assignment**. With no explicit selection, automatic model resolution checks the enabled default provider, server API keys, local Ollama, then the Claude CLI. Choose an explicit provider when the destination matters. A **Brain Graph Agent** can also call a model.

For code tasks, sync a project in **Workspaces & Code**. Select it and its workspace in the workflow library before creating the workflow. Shell commands and explicit CLI steps require admin access. They can run in a live directory visible to the server. If that path is unavailable, the runner can create a temporary copy from the synced files. Changes in that copy disappear after the run.

## Schedule and inspect runs

1. Open **Schedules & Runs** → **Schedules**. Choose **Run a Workflow** for a saved graph or **Run an AI Prompt** for a graph agent task. For a one-off agent run, use **Quick Remote Agent** instead.
2. Choose a cadence and select **Create Schedule**. To reproduce **Friday inventory** below, select **Workflow count** and use **Custom cron** with `0 9 * * 5` for Fridays at 09:00 UTC. Interval presets run every 15 minutes or every hour. **Once at a date & time** takes local time.
3. The scheduler checks for due work every ten seconds while the server is running. Each scheduled workflow uses the saved definition at dispatch. **Run now** adds an immediate run and keeps the next scheduled time. **Pause** stops future automatic starts.
4. Open **Run History**, expand a run, and choose **Open in Canvas** for the saved workflow. Compare **Raw JSON Input/Output** with **Execution Logs** to find the first failed step. **Cancel Run** requests cancellation of active work. Side effects already performed remain in place.

![Schedules and Runs panel with the Workflow count selector and an existing Friday inventory schedule](screens/workflow-schedules.png)

Runs retain their results and logs in PostgreSQL. On server restart, queued and running jobs are marked failed with `server_restarted`. Check what completed before rerunning them.

To make the report searchable, connect **Store Memory** after **Format the count** and set **Content** to `{{format.output}}`. This creates a non-private `agent_run` memory that can also include the prompt and upstream summaries. Review the data before saving it to shared memory.

[Architecture and storage engine](architecture.md) · [API and configuration](reference.md) · [Deployment and security](deployment-security.md)
