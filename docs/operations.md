# Operating Neural Workbench

[Home](../README.md) · [Deployment and security](deployment-security.md) · [API and environment](reference.md)

This runbook covers the bundled PostgreSQL 17 service and one Brain application container. Use the same directory, Compose project name, configuration files, profiles and environment as the running installation. If `DATABASE_URL` points to an external database, use that database's backup and recovery process. Dumping the local `db` service in that case would back up the wrong data.

| What happened? | First move | Evidence to keep |
| --- | --- | --- |
| An upgrade opened an empty dashboard | Pause imports and writes. [Identify the database and volume](#identify-the-running-database) before running setup again. | Previous and current project names, mount names and counts |
| An agent can save a turn but cannot find it by meaning | Check [search readiness](#distinguish-a-saved-turn-from-a-searchable-turn). | Memory ID, time of acknowledgment, embedding status and model |
| A release is ready to install | [Test recovery](#rehearse-recovery-in-isolation), then [drain active work](#upgrade-the-application). | Archive checksum, restore duration, original image ID, enabled jobs and last completed runs |
| A workflow stopped during a restart | Check its last completed step and the receiving system before retrying. | Run ID, node status and any external receipt or change ID |

## Check a running installation

Run these Bash commands from the repository root. Set `BRAIN_URL` to the base URL visible from this machine, without `/mcp`. On a secured host, load a valid client token into `BRAIN_CLIENT_TOKEN` through your secret manager. The example sets `BRAIN_API_KEY` for the diagnostic process alone. Keep client keys out of the shell environment used to launch the server. [Server-side keys receive admin privileges](deployment-security.md#prepare-the-host). Avoid printing resolved Compose settings, credentials or raw logs in a ticket.

```bash
export BRAIN_URL=http://127.0.0.1:8787
docker compose ps
curl -qfsS "$BRAIN_URL/api/health"
curl -qfsS "$BRAIN_URL/api/auth/me"
BRAIN_API_KEY="${BRAIN_CLIENT_TOKEN:-}" node scripts/check-brain.mjs --url "$BRAIN_URL"
```

The Node 22 diagnostic discovers MCP capabilities without reading conversations or storing a turn. The following Bash helper passes a client credential on standard input to keep it out of curl's argument list. Use a trusted base URL and leave shell tracing off. On an intentionally open local service, leave `BRAIN_CLIENT_TOKEN` unset. [curl header input](https://curl.se/docs/manpage.html#-H)

```bash
brain_check() {
  if [ -n "${BRAIN_CLIENT_TOKEN:-}" ]; then
    printf 'Authorization: Bearer %s\n' "$BRAIN_CLIENT_TOKEN" |
      curl -qfsS -H @- "$BRAIN_URL$1"
  else
    curl -qfsS "$BRAIN_URL$1"
  fi
}
brain_check /api/status
brain_check /api/analytics/operations
```

You can read the same signals in **Analytics**. Open **MCP traffic** to follow calls, then switch to **Infrastructure** to investigate a slow response.

| MCP traffic | Infrastructure |
| --- | --- |
| [![MCP requests, failures and recent operations](screens/light/mcp-traffic.png)](screens/light/mcp-traffic.png) | [![Database, connection pool and storage metrics](screens/light/infrastructure.png)](screens/light/infrastructure.png) |
| [Open MCP traffic in dark mode](screens/mcp-traffic.png) | [Open Infrastructure in dark mode](screens/infrastructure.png) |

| Signal | What to inspect |
| --- | --- |
| `/api/health` | The database must answer a query. Expect `pgvectorscale: true` with the bundled database. Also [verify authentication](deployment-security.md#check-access-before-connecting-agents) before exposing any port. |
| `/api/status` | Compare record counts, embedding device, provider and model with the expected installation. Pending counts include work in progress. Watch whether the queue drains after a batch import and check failed memories separately. |
| **Analytics** → MCP traffic | The [monitor](../backend/src/operations.rs) tracks requests to this server process. It keeps the latest 120 events, one hour of minute buckets and cumulative operation counts. A new instance ID signals a restart. Counts include protocol requests such as discovery and ping. Client names come from initialization metadata and cannot establish a caller's identity. |
| Database statistics | The latency probe includes acquiring a pooled connection. A failed ping returns `connected: false`. A successful ping can still return `stats: null` if the separate statistics query fails or times out. Each query has a three-second budget. Check pool occupancy, blocked sessions, cache hits and changes in deadlocks since `stats_reset`. |
| File storage | `database.stats.blob_storage_bytes` is the PostgreSQL relation size of `code_blobs` plus `file_attachments`, including indexes and storage overhead. Shared files can have many links. Monitor actual free disk space on the volume host separately. |

Compare two operations samples from the same `instance`. Look at changes in `traffic.operations` requests and errors per operation. A discovery call can succeed while a particular tool fails. When latency rises, check whether `pool.idle` stays at zero while `pool.size` reaches `pool.max`, then check `database.stats.blocked`. An exhausted pool, waiting database locks and a missing index call for different investigations. A single sample cannot establish the cause.

### Identify the running database

These read-only checks assume the bundled `db` service. Verify the application's intended database host and name privately against your deployment settings. The checks below identify the Compose database. They cannot establish which server a custom `DATABASE_URL` selects.

```bash
docker compose ls
docker inspect -f '{{.Name}} {{.Image}} {{range .Mounts}}{{.Name}} {{.Destination}} {{end}}' \
  "$(docker compose ps -q db)"
brain_db_check() {
  docker compose exec -T db sh -ec \
    'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
}
brain_db_check <<'SQL'
BEGIN READ ONLY;
SELECT current_database(), current_user, current_setting('server_version'),
       pg_size_pretty(pg_database_size(current_database())) AS database_size;
SELECT extname, extversion FROM pg_extension ORDER BY extname;
SELECT (SELECT count(*) FROM threads) AS threads,
       (SELECT count(*) FROM memories) AS memories,
       (SELECT count(*) FROM workspace_snapshots) AS snapshots,
       (SELECT count(*) FROM file_attachments) AS attachments,
       (SELECT count(*) FROM code_blobs) AS distinct_blobs;
COMMIT;
SQL
```

Save the volume mounted at `/home/postgres/pgdata/data` and compare the counts to `/api/status`. That endpoint counts private records as well. Dashboard totals can be smaller. Attachment links, distinct stored files and snapshot paths count different things. The same bytes can belong to several owners.

### Distinguish a saved turn from a searchable turn

1. Find the original thread or inspect the acknowledged memory ID. Check that the target agent is using the same base URL, topic and privacy settings. A retry can create another turn when the original has no stable external ID.
2. Try a distinctive phrase from the turn in **Search** with keyword mode. A successful lexical match and a missing vector match can occur while the worker is catching up.
3. Watch the pending counts over multiple samples after submissions stop. `/api/status` reports failed memories. The full `/api/analytics` response also reports `workload.failed_nodes`. Check `database.stats.indexes` in the operations response for both `memories` and `graph_nodes`. A healthy extension check alone cannot confirm either index. [Startup logs index creation failures as warnings](../backend/src/db.rs).
4. If work stalls, check the model cache, provider credentials, device and worker logs privately. The [worker](../backend/src/worker.rs) reclaims processing rows older than two minutes on a 30-second timer. Failed rows require separate investigation. A ready vector still has to rank high enough to appear in the result.

An embedding model change can leave old and new vectors in different semantic spaces even when both have 384 dimensions. Document the original provider and model. Test any replacement and a full rebuild on a copy before changing a populated deployment.

## Back up the database

A [Brain JSON export](deployment-security.md#backups-and-disaster-recovery) can move conversations and attachments. Use a full database archive to recover projects, snapshots, workflows, connector settings and credentials too. Keep the archive encrypted and access-controlled, outside the checkout and off the database host. Retain the exact application and database image versions, Compose settings, private environment, proxy settings and any separately mounted files needed for recovery. Custom database roles and tablespaces require separate handling. [PostgreSQL 17 backup reference](https://www.postgresql.org/docs/17/app-pgdump.html)

The following commands use the container's own database name and user. [Verify the target](#identify-the-running-database) first. Use encrypted storage for the working directory. The archive contains secrets even if you never store private memories. The checksum detects accidental corruption. Keep a separate trusted copy of it alongside the recovery record.

```bash
set -eu
umask 077
backup_dir="$HOME/brain-backups"
mkdir -p "$backup_dir"
dump="$backup_dir/brain-$(date -u +%Y%m%dT%H%M%SZ)-$$.dump"
test ! -e "$dump"
test ! -e "$dump.partial"
docker compose exec -T db sh -ec \
  'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$dump.partial"
docker compose exec -T db pg_restore --list < "$dump.partial" >/dev/null
mv "$dump.partial" "$dump"
(cd "$backup_dir" && sha256sum "$(basename "$dump")" > "$(basename "$dump").sha256")
printf 'Archive saved to %s\n' "$dump"
```

The catalog check verifies that the archive can be opened. Run the restore drill as well. A Timescale extension can emit a circular foreign key warning about data-only dumps. The command above includes schema and data. Investigate every error before relying on the archive.

**Know the recovery boundary.** An online dump takes a consistent snapshot while writes can continue. A turn committed after that snapshot may already be absent from the archive when the dump finishes. Record the backup start and finish in UTC. Decide how to retain and reconcile later writes, deletions and credential revocations. For an exact count comparison, take the source inventory during the same quiet period. If writes must continue and losing the interval is unacceptable, arrange and rehearse a database-level recovery strategy covering those later transactions before proceeding. [PostgreSQL backup behavior](https://www.postgresql.org/docs/17/backup-dump.html)

## Rehearse recovery in isolation

Use an archive from a trusted installation. This drill uses a fresh container with no published ports, no external network, no host mounts and no Brain process. Scheduled workflows and connector jobs cannot run there. Allow space for another database and its indexes. The example assumes the stock single-owner Brain schema. It intentionally restores ownership to the test user and skips custom grants. [PostgreSQL 17 restore reference](https://www.postgresql.org/docs/17/app-pgrestore.html)

Keep `dump` set to the chosen archive in the same Bash shell. Capture the current database image **before** upgrading. On a replacement host, use an image with matching PostgreSQL and extension versions.

```bash
set -eu
test -s "$dump"
(cd "$(dirname "$dump")" && sha256sum --check "$(basename "$dump").sha256")
image=$(docker inspect -f '{{.Image}}' "$(docker compose ps -q db)")
drill="brain-restore-$(date -u +%Y%m%dT%H%M%SZ)-$$"
docker run -d --name "$drill" --network none \
  -e POSTGRES_USER=brain -e POSTGRES_DB=brain -e NO_TS_TUNE=true \
  -e POSTGRES_PASSWORD="$(openssl rand -hex 24)" "$image"
for attempt in {1..60}
do
  docker exec "$drill" pg_isready -q -h 127.0.0.1 -U brain -d brain && break
  sleep 1
done
docker exec "$drill" pg_isready -h 127.0.0.1 -U brain -d brain
docker exec -i "$drill" pg_restore --exit-on-error --no-owner --no-privileges \
  -U brain -d brain < "$dump"
docker exec -i "$drill" psql -X -v ON_ERROR_STOP=1 -U brain -d brain <<'SQL'
SELECT extname, extversion FROM pg_extension ORDER BY extname;
SELECT (SELECT count(*) FROM memories) AS memories,
       (SELECT count(*) FROM workspace_snapshots) AS snapshots,
       (SELECT count(*) FROM file_attachments) AS attachments,
       (SELECT count(*) FROM workflows) AS workflows,
       (SELECT count(*) FROM ingestion_connectors) AS connectors;
SELECT count(*) AS missing_blobs FROM file_attachments a
LEFT JOIN code_blobs b ON b.hash = a.blob_hash WHERE b.hash IS NULL;
SQL
```

Compare counts against the source at backup time and expect zero missing blobs. The [snapshot manifest](../backend/src/workspaces.rs) also stores file references inside JSON. A foreign-key check on attachment rows cannot verify the historical files. Run the following on the **drill** database. Allow time for a full read of historical manifests and stored bytes. Expect zero broken heads, missing active entries and payload mismatches. Deleted paths can legitimately have empty hashes.

```bash
docker exec -i "$drill" psql -X -v ON_ERROR_STOP=1 -U brain -d brain <<'SQL'
SELECT count(*) AS broken_heads
FROM workspaces w LEFT JOIN workspace_snapshots s
  ON s.id = w.last_snapshot_id AND s.workspace_id = w.id
WHERE w.last_snapshot_id IS NOT NULL AND s.id IS NULL;
SELECT count(*) AS missing_active_entries
FROM workspace_snapshots s CROSS JOIN LATERAL jsonb_array_elements(s.manifest) AS f
LEFT JOIN code_blobs b ON b.hash = f->>'blob_hash'
WHERE NOT coalesce((f->>'is_deleted')::boolean, false) AND b.hash IS NULL;
WITH originals AS (
  SELECT hash, byte_size, coalesce(binary_data,
      CASE WHEN is_binary THEN decode(btrim(content),'base64')
           ELSE convert_to(content,'UTF8') END) AS payload
  FROM code_blobs
)
SELECT count(*) AS payload_mismatches FROM originals
WHERE byte_size <> octet_length(payload)
   OR hash <> encode(digest(payload, 'sha256'), 'hex');
SQL
```

Record the elapsed restore time and counts. Any discrepancy warrants investigation before cutover. For example, compare a missing file's path and hash with its original snapshot. A successfully restored archive can faithfully reproduce an earlier data defect. When finished, verify the displayed name belongs to this rehearsal before removing **only** the temporary container and its anonymous volumes.

```bash
printf 'Recovery drill container: %s\n' "$drill"
docker stop "$drill"
docker rm -v "$drill"
```

For an actual recovery, restore into a fresh, persistent database with the same extensions and required grants. Keep the old volume untouched until validation succeeds. Confirm that only the replacement installation can process scheduled work. Review restored keys, connections, enabled connectors and schedules **before** starting Brain, since a restore can reinstate old credentials and due jobs. Reconnect the application to the recovered database and verify a known download, conversation, graph link and workflow definition.

## Upgrade the application

These steps cover a **single application instance** with an existing database. Recreating the container briefly interrupts requests and WebSockets. Plan PostgreSQL major-version changes and extension upgrades separately.

**Keep one active server per database.** On startup [database initialization](../backend/src/db.rs) applies schema changes, attempts ordinary index builds, seeds the configured admin key and resets all processing embedding claims. The [scheduler](../backend/src/taskgraph.rs) marks queued and running jobs failed with `server_restarted` and begins checking due schedules. Starting a second copy against the same database, even without sending it traffic, can interrupt work on the first. Test candidate builds against an isolated restored copy with external actions disabled. Index creation can block writers. [PostgreSQL index build behavior](https://www.postgresql.org/docs/17/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY)

### Prepare while the existing service runs

1. Check disk capacity, [record the database identity and counts](#identify-the-running-database) and save the exact Compose project name, options and release revision. Rehearse recovery with a recent archive. Note how much time and space index builds require. Establish how to recover writes accepted after the archive snapshot.
2. Preserve the running application image and record the tag outside the checkout. The following commands assume a healthy existing database and the stock Compose image naming.

```bash
set -eu
previous="brain-local:before-$(date -u +%Y%m%dT%H%M%SZ)"
docker tag "$(docker inspect -f '{{.Image}}' "$(docker compose ps -q brain)")" "$previous"
printf 'Previous application image: %s\n' "$previous"
```

3. Fetch the desired source revision using your normal release process. Review changes to the environment template, [Compose](../docker-compose.yml), [schema](../backend/src/db.rs) and host mounts. Keep the original environment and database volume. Use the same GPU override and client-facing URL as before. Build before replacing the running container.

```bash
docker compose config --quiet
docker compose build brain
```

### Drain active work

Record the IDs and next run times of enabled [schedules](workflows.md) and the status of enabled [connectors](connectors.md). Pause automatic starts and ask writers to hold new submissions, including CLI pushes, imports and custom webhooks. Allow ongoing work to finish. Setting `CONNECTOR_SYNC_INTERVAL_SECS=0` in a [Compose override](deployment-security.md#pass-connector-settings-to-docker) affects future automatic connector polls after restarting the service. Workflow schedules and manual submissions operate independently.

Use the [read-only helper](#identify-the-running-database) to check the current database while client submissions remain paused.

```bash
brain_db_check <<'SQL'
SELECT id, status, created_at FROM task_runs
WHERE status IN ('queued', 'running') ORDER BY created_at;
SELECT id, connector_id, started_at FROM ingestion_runs
WHERE status = 'running' ORDER BY started_at;
SELECT id, next_run_at FROM scheduled_tasks
WHERE enabled ORDER BY next_run_at;
SELECT id, last_sync_at FROM ingestion_connectors WHERE enabled;
SQL
```

Investigate any remaining runs. A stale ingestion row can outlive its process. Check run history and upstream receipts before retrying. Confirm clients are quiet and no new automatic run can start. Record fresh counts, take a [final backup](#back-up-the-database) and verify it. If any precondition fails, leave the existing app in place and explicitly account for paused jobs.

### Replace the app and validate

The following [Compose command](https://docs.docker.com/reference/cli/docker/compose/up/) uses the image built above and leaves the running database container alone. Keep the same environment and options throughout.

```bash
docker compose up -d --no-deps --no-build --wait brain
```

| Before resuming writes | Expected result |
| --- | --- |
| Repeat the [running checks](#check-a-running-installation) and [anonymous access tests](deployment-security.md#check-access-before-connecting-agents). | Correct database and access mode. Discovery advertises all 14 MCP tools and the upload and paging schemas. |
| Inspect a known handoff, attachment and [previous snapshot](screens/changes.png) using trusted clients. | Same IDs, file bytes and ownership. Private originals remain hidden from default listings. |
| Check keyword and vector search on a known record. Inspect the embedding queue and available vector indexes. | Model and device match the intended configuration. Pending work drains and failures do not increase. |
| Check a recent workflow and the last completed connector sync. | No unexpected dispatch, retry or cursor movement. |

Restore previously enabled jobs and client traffic in stages. Check next-run timestamps, especially one-time tasks that fell due during maintenance. Reconcile missed work with external receipts. Refresh [agent integrations](agents.md) and restart clients that cache tool schemas.

### If a check fails

Keep new writes and jobs paused. Save the failing image ID, private logs, database target and time of the first error. If the previous binary supports the migrated schema, restore the previous configuration and set `services.brain.image` to the saved tag in a final local Compose override. Recreate only `brain` with `--no-deps --no-build --wait` and repeat validation. Reverting an image leaves schema changes intact.

If the schema is incompatible, preserve the current database and [restore to a separate target](#rehearse-recovery-in-isolation). Reconcile every write accepted after the snapshot, including removals, external actions and credential changes, before routing clients there. If the gap cannot be reconciled, keep both copies and escalate recovery. Silently switching to an older archive can lose acknowledged data.

Avoid volume removal during upgrades. `db/init.sql` runs on a fresh data directory. The server also applies schema updates on startup to an existing database.

## Troubleshoot by symptom

| Symptom | First steps |
| --- | --- |
| Empty dashboard after restart | Pause writes. Compare the effective project name, volume mount and database target to the previous deployment. Inspect names with `docker compose ls` and `docker volume ls`. Preserve both volumes until the correct database is identified. |
| Database ready, app unhealthy | Review `docker compose logs --tail 100 brain` privately. Check the explicit database URL, password on the existing volume, network name and schema permissions. Check model downloads on a cold cache. |
| MCP tools missing or stale | Check the server URL, access mode and client key. Run the diagnostic above. If the server advertises the tools, reconnect the client and verify its [installed instructions](agents.md). |
| Large files fail | Check the proxy body limit, the route-specific limit and `IMPORT_MAX_BODY_MB`. A 64 MiB raw file needs about 85.4 MiB when encoded as base64. A JSON export includes every visible attachment link and can be much larger than the deduplicated data. |
| No original in a synced message | Confirm the provider returned actual bytes and **Keep original attachments** was enabled for that sync. Review [connector behavior](connectors.md). Turning it on leaves the previous cursor in place. |
| Delayed search or failed embeddings | Check the provider, device, model cache, credentials and outbound connectivity. Stale processing claims are retried after two minutes. The worker treats failed rows separately. Keyword search can still find committed text. |
| Live events stop | Check the WebSocket upgrade at the proxy and fetch a fresh single-use ticket in secured mode. Compare the HTTP operations snapshot with the client view. |
