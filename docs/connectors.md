# Connectors

[Home](../README.md) · [Workbench tour](workbench.md) · [HTTP reference](reference.md#connectors-import-and-backup) · [Access and credentials](deployment-security.md)

A connector turns records from another system into searchable Brain memories. A mail message, a meeting transcript and a release advisory can appear alongside agent conversations. Use the same topic to group related work across sources. After importing, check the record in **Conversations** and use [workflow steps](workflows.md#start-from-a-template) to read previously imported records.

Choose **Connectors → Add connector** and search the catalog by source or category. Select a configured source to inspect its topic, last run, counts and errors. The pencil edits settings. The key reconnects an account. In secured mode, use an admin account to manage saved connectors and start manual syncs. Review [deployment access](deployment-security.md) before authorizing access to real data. Treat imported text and attachments as untrusted material when passing them to agents.

| Data source | How to bring it into Brain |
| --- | --- |
| A service with an MCP endpoint | Choose [**MCP server**](#read-from-an-mcp-server) to read resources or import a tool result. |
| Another application or script | Choose [**Custom JSON**](#receive-json-from-another-application) and map its record fields. Your application sends data to Brain. |
| Microsoft 365, Gmail, IMAP or Plaud | Choose the provider and authorize it. **Sync** starts a manual run. **Pause auto-sync** stops scheduled pulls. |
| A file on the Brain server | Choose **Mail archive** and enter its server path. For Docker, use the path visible inside the container. |
| A one-time upload | Choose **Import data** for MBOX, EML, Plaud JSON or MCP JSON. |

## Connect an account

Choose a narrow folder, query or topic for the first sync. Completing an account wizard can start a sync immediately. Check [original file retention](#keep-original-files) before relying on any sync to preserve attachments.

| Source | Setup in the Workbench | What a sync reads |
| --- | --- | --- |
| Microsoft 365 | Select a folder. Request a device code, follow the displayed Microsoft verification link and return to Brain. If your organization supplies an app registration, expand the corporate settings to enter its client and tenant details. Browser redirect with PKCE is also available there. | One page ordered by newest received message in the selected folder. |
| Gmail with OAuth | Select the OAuth tab. If prompted for a client ID, enable Gmail API in your Google project, create a web OAuth client, copy the exact **Authorized Redirect URI** shown in Brain and enter the client settings. Use **Gmail search** to narrow the query. | One Gmail results page, followed by the raw messages for that page. |
| Gmail with an app password | Select **Instant App Password**, enter the address and a 16-character Google app password, then **Connect Gmail**. This path uses IMAP. If your account cannot use app passwords, choose OAuth. | Inbox mail using the IMAP behavior below. |
| IMAP | Provide a username and password or app password. Supply the IMAP server if the domain isn't recognized. The defaults are TLS on port 993 and folder `INBOX`. | New message UIDs after the saved cursor. If more messages qualify than the limit, only the newest batch is taken and the cursor advances. |
| Plaud | Check **Private Cloud Sync** in Plaud. Use **Sign in with Plaud** and authorize the connection. A custom MCP endpoint or bearer token can be supplied in the advanced section. | Available transcripts, summaries and action items, subject to the configured recording limit. |

The mail message limit defaults to 50 when omitted and ranges from 1 to 200. A successful run can miss older mail or messages outside the selected page. For historical coverage, use an approved mail export. **Import data** reads a local EML or MBOX as text. **Mail archive** reads the file on the server and can reread it on subsequent syncs. For a Docker deployment, mount only the intended archive read-only and enter its container path.

When using OAuth from another machine, check the callback URL shown in the wizard. If Google or Plaud completes authorization but the popup cannot reach the callback, paste the returned URL only in the matching wizard's exchange field. Keep redirect URLs and codes out of logs and chat.

## Read from an MCP server

This connection runs in the opposite direction from [connecting an agent to Brain](agents.md). Here Brain is the MCP client. The endpoint must be reachable from the Brain process or container.

1. Choose **MCP server**, enter the HTTP endpoint and use the **Bearer token** field for credentials. Prefer HTTPS. Give the source a stable label and a memory topic.
2. For resources, leave **Tool name** blank. For a tool, enter its exact name and a JSON **object** under **Tool arguments**, for example `{"project":"atlas","state":"open"}`. Only choose a tool that is safe to call repeatedly. A skipped duplicate in Brain does not undo actions on the remote server.
3. Clear **Enable automatic sync**, choose **Create connector**, then **Sync**. The client initializes the session, invokes the optional tool, then tries to list and read resources. The resource limit applies to the first list response and defaults to 50, with a range of 1–200. A tool-only endpoint can succeed if its call produces records and listing resources fails.
4. Inspect the resulting topic and run history before resuming automatic sync. If a single call belongs inside a workflow, use the [**MCP Tool** step](workflows.md#start-from-a-template) instead.

For a one-time import without a running MCP service, choose **Import data** and paste an item, an array of items or an object with an `items` array. Each item needs `content` or `text`. A stable external ID or URI supports deduplication.

```json
{"source_name":"atlas","items":[{"uri":"atlas://releases/14","title":"Station release","content":"Blue line departures moved to platform 2."}]}
```

## Receive JSON from another application

1. Create a **Custom JSON** connector named *Transit updates* with source ID `transit` and topic `service-alerts`. Set **Content field** to `alert.message` and **Title field** to `alert.route`. Leave **Unique ID field** at its default of `id`.
2. Expand the connector and choose **Copy URL**. The URL ends in `/api/connectors/{id}/ingest`, where `{id}` is the saved connector UUID.
3. In **Import JSON here**, paste the following record and choose **Import records**. Check **Run history** for the imported note.

```json
{"id":"advisory-14","alert":{"route":"Blue line","message":"Use platform 2 until Friday."}}
```

To send the same record from a trusted adapter, set `INGEST_URL` to the copied URL and `BRAIN_TOKEN` to its Brain bearer token. Use HTTPS for remote delivery. A token grants access to other authenticated Brain APIs, so keep it in the adapter and never embed it in a public form.

```sh
curl --fail-with-body "$INGEST_URL" \
  --header "Authorization: Bearer $BRAIN_TOKEN" \
  --header "Content-Type: application/json" \
  --data '{"id":"advisory-14","alert":{"route":"Blue line","message":"Use platform 2 until Friday."}}'
```

The response is an ingestion run. The first successful import reports `memories_created: 1`. Replaying the example reports `memories_skipped: 1`. Each request accepts one object or an array of 1–200 objects. The server checks field mappings across the batch before writing. A storage failure can leave a partially written batch, so keep IDs stable for retries.

An HTTP 400 can also follow a partial write. In the [connector benchmark](../benchmarks/connectors.md#independent-checks-on-the-real-server), invalid base64 in the second item left the first item committed. Correcting the file and sending the batch with the same IDs recovered both items without a duplicate. Validate files before submission and preserve IDs across retries. For a source whose records change over time, include an upstream revision in the mapped ID if each version must be retained. Readers then need to select the intended revision explicitly.

- Field paths select nested object keys with dots. Defaults are `content`, `title` and `id`. Each record needs nonempty content. Missing titles use the connector name.
- **Source ID** is the stable connector type suffix, such as `transit` in `custom:transit`. Use 1–64 ASCII letters, digits, hyphens or underscores, starting with a letter or digit. The delivery URL uses the connector UUID.
- A string or numeric record ID of up to 512 bytes identifies a record within this connector. Use a new ID to capture a revision. Without an ID, Brain matches title and content. Imports create shared `note` memories. Map only fields appropriate for everyone who can access this Brain.
- **Pause input** rejects deliveries until resumed. **Remove** deletes settings and run history while retaining imported memories.

## Keep original files

**Submitted records.** Add `attachments` to the record that owns the files. Each entry needs a plain filename and standard base64 for the original bytes. This example adds a small text file to the transit connector above.

```json
{
  "id": "advisory-15",
  "alert": {"route": "Blue line", "message": "The platform notice is attached."},
  "attachments": [{"name": "notice.txt", "content_base64": "UGxhdGZvcm0gMgo="}]
}
```

This also works on each `messages[]` entry sent to `POST /api/ingest/email`, each `recording` or `recordings[]` entry sent to `POST /api/ingest/plaud`, and each `items[]` entry sent to `POST /api/ingest/mcp`. Explicit submissions keep the files. Direct EML and MBOX imports also retain MIME attachments, including inline images. Remove unwanted files before submitting.

Each record accepts up to **16 files and 64 MiB combined** after decoding, subject to the server's request size limit. Names must be 1–255 bytes with no directories or control characters. Brain saves files with the imported memory and excludes their encoded data from memory text and metadata. Replaying the same attachment on the same record creates no extra copy. A different filename or different bytes can add another attachment even when the memory already exists.

**Provider sync.** Original file retention is off by default. Edit a connector and select **Keep original attachments** before syncing, or set `{"config":{"retain_attachments":true}}` with `PATCH /api/connectors/{id}`. This can increase transfer and storage use.

| Connector | What a sync can keep |
| --- | --- |
| Gmail, IMAP, Mail archive | Files and inline images decoded from the MIME message. Gmail uses the raw message already fetched during sync. |
| Microsoft 365 | Graph file attachments, including inline files. The connector checks the message's [attachments collection](https://learn.microsoft.com/en-us/graph/api/message-list-attachments?view=graph-rest-1.0) with its existing mail access. It skips links to cloud storage and attached Outlook items. |
| MCP server | Binary resource blobs, embedded resources, image and audio content returned by tools, and explicit file arrays in structured output. Direct `fetch_live` calls skip binary content. |
| Plaud | Files supplied in a recording's `attachments` array. A transcript or an audio URL alone cannot supply the original recording. |

Enabling retention applies to records the connector reads on subsequent runs. It does not reset the mailbox cursor or trigger a backfill. Disabling retention leaves previously saved files in place. Use **Conversations** to review retained files, or request `GET /api/memories/{id}/attachments` and download a listed file with `GET /api/attachments/{id}`.

Agents can [list and read the original bytes](mcp-protocol.md#memory-and-thread-attachments). For a design document to appear in a workspace's code graph, separately [add it as a graph source](code-graph.md#connect-documents-and-media). Retaining an attachment alone does not run OCR or speech recognition.

## Monitor sync and recover from errors

Expand a connector and refresh **Run history**. Compare the checked, imported and skipped counts and inspect failed runs. The API exposes the latest 100 runs for a source at `GET /api/connectors/{id}/runs`.

| Symptom | First check |
| --- | --- |
| A saved connection never runs | Finish sign-in, check that automatic sync is enabled and try **Sync**. A new connector without a previous run becomes eligible after two minutes. |
| An account stops updating | Use the key action to reconnect the existing connector and verify the folder or search filter. A new connector can have a different ID or cursor. |
| A delivery fails | Check the bearer token, connector UUID and paused state. For a mapping error, inspect the numbered record and the nested object paths. Check the combined size after accounting for base64 encoding. |
| A run imports zero memories | Check skipped duplicates and source filters. For IMAP check the cursor. For MCP confirm the first page contains readable resources or the selected tool returns useful content. |
| A file is missing | Check retention at the time of sync, the saved memory's attachments, the source format and the run error. A URL or text transcript alone does not provide original bytes. |

The [background worker](../backend/src/worker.rs) checks every 30 seconds for up to five due pull connectors. Its default interval between sync attempts is 300 seconds. A positive interval below 30 seconds is treated as 30. Set `CONNECTOR_SYNC_INTERVAL_SECS=0` on the server to disable periodic pulls across all connectors. Manual sync and incoming JSON remain available. In stock Compose, add the variable to the `brain` service environment in a Compose override and recreate that service with the override active.

```yaml
services:
  brain:
    environment:
      CONNECTOR_SYNC_INTERVAL_SECS: "0"
```

## Add a connector through the API

`GET /api/connectors` returns `catalog`, configured `connectors` and `oauth_defaults`. An admin can create the example above with `POST /api/connectors` and this body.

```json
{
  "name": "Transit updates",
  "connector_type": "custom:transit",
  "topic_slug": "service-alerts",
  "enabled": true,
  "config": {"content_path": "alert.message", "title_path": "alert.route"}
}
```

When editing an existing connector, send only changed fields to `PATCH /api/connectors/{id}`. An omitted password field or the masked value `***` preserves the stored secret. `tool_arguments` replaces its previous JSON document, so include every argument you still need. Never paste tokens into free-form arguments.

For a new native pull protocol, register its fields in `CONNECTOR_CATALOG` in [connectors.rs](../backend/src/connectors.rs), validate configuration, implement the sync adapter and wire it into `execute_connector_run` and `connector_ready_for_auto_sync`. The [settings form](../frontend/src/components/connectors/ConnectorEditor.tsx) renders text, URL, password, number, boolean and JSON object fields. Mark credentials as password fields so responses mask them. Add a dedicated authorization flow when a provider requires interactive consent. Exercise redaction, reconnects, replay, paused input, attachment handling and partial failures against a local fixture before enabling scheduled pulls.
