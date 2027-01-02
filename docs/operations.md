# Operating Neural Workbench

[Home](../README.md) · [Deployment and security](deployment-security.md) · [API and environment](reference.md)

This runbook covers the bundled PostgreSQL 17 service and one Brain application container. Use the same directory, Compose project name, configuration files, profiles and environment as the running installation. If `DATABASE_URL` points to an external database, use that database's backup and recovery process. Dumping the local `db` service in that case would back up the wrong data.

## Check a running installation

Run these Bash commands from the repository root. Set `BRAIN_URL` to the base URL visible from this machine, without `/mcp`. On a secured host, load a valid client token into `BRAIN_CLIENT_TOKEN` through your secret manager. The example sets `BRAIN_API_KEY` for the diagnostic process alone. Keep client keys out of the shell environment used to launch the server. [Server-side keys receive admin privileges](deployment-security.md#prepare-the-host). Avoid printing resolved Compose settings, credentials or raw logs in a ticket.

```bash
export BRAIN_URL=http://127.0.0.1:8787
docker compose ps
curl -fsS "$BRAIN_URL/api/health"
curl -fsS "$BRAIN_URL/api/auth/me"
BRAIN_API_KEY="${BRAIN_CLIENT_TOKEN:-}" node scripts/check-brain.mjs --url "$BRAIN_URL"
```

The Node 22 diagnostic discovers MCP capabilities without reading conversations or storing a turn. For the protected checks below, keep the same shell variable. Omit the header on an intentionally open local instance.

```bash
curl -fsS -H "Authorization: Bearer $BRAIN_CLIENT_TOKEN" "$BRAIN_URL/api/status"
curl -fsS -H "Authorization: Bearer $BRAIN_CLIENT_TOKEN" "$BRAIN_URL/api/analytics/operations"
```

| Signal | What to inspect |
| --- | --- |
| `/api/health` | The database must answer a query. Expect `pgvectorscale: true` with the bundled database. Also [verify authentication](deployment-security.md#check-access-before-connecting-agents) before exposing any port. |
| `/api/status` | Compare record counts, embedding device, provider and model with the expected installation. Pending counts include work in progress. Watch whether the queue drains after a batch import and check failed memories separately. |
| **Analytics** → MCP traffic | The [monitor](../backend/src/operations.rs) tracks requests to this server process. It keeps the latest 120 events, one hour of minute buckets and cumulative operation counts. A new instance ID signals a restart. Counts include protocol requests such as discovery and ping. Client names come from initialization metadata and cannot establish a caller's identity. |
| Database statistics | The latency probe includes acquiring a pooled connection. A failed ping returns `connected: false`. A successful ping can still return `stats: null` if the separate statistics query fails or times out. Each query has a three-second budget. Check pool occupancy, blocked sessions, cache hits and changes in deadlocks since `stats_reset`. |
| File storage | `database.stats.blob_storage_bytes` is the PostgreSQL relation size of `code_blobs` plus `file_attachments`, including indexes and storage overhead. Shared files can have many links. Monitor actual free disk space on the volume host separately. |

## Back up the database

A [Brain JSON export](deployment-security.md#backups-and-disaster-recovery) can move conversations and attachments. Use a full database archive to recover projects, snapshots, workflows, connector settings and credentials too. Keep the archive encrypted and access-controlled, outside the checkout and off the database host. Retain the exact application and database image versions, Compose settings, private environment, proxy settings and any separately mounted files needed for recovery. Custom database roles and tablespaces require separate handling. [PostgreSQL 17 backup reference](https://www.postgresql.org/docs/17/app-pgdump.html)

The following commands use the container's own database name and user. Check the target with `docker compose ps` first. The file contains secrets even if you never store private memories.

```bash
set -eu
umask 077
backup_dir="$HOME/brain-backups"
mkdir -p "$backup_dir"
dump="$backup_dir/brain-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T db sh -ec \
  'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$dump.partial"
docker compose exec -T db pg_restore --list < "$dump.partial" >/dev/null
mv "$dump.partial" "$dump"
printf 'Archive saved to %s\n' "$dump"
```

The catalog check verifies that the archive can be opened. Run the restore drill as well. A Timescale extension can emit a circular foreign key warning about data-only dumps. The command above includes schema and data. Investigate every error before relying on the archive.

## Rehearse recovery in isolation

Use an archive from a trusted installation. This drill uses a fresh container with no published ports, no external network, no host mounts and no Brain process. Scheduled workflows and connector jobs cannot run there. Allow space for another database and its indexes. The example assumes the stock single-owner Brain schema. It intentionally restores ownership to the test user and skips custom grants. [PostgreSQL 17 restore reference](https://www.postgresql.org/docs/17/app-pgrestore.html)

Keep `dump` set to the chosen archive in the same Bash shell. Capture the current database image **before** upgrading. On a replacement host, use an image with matching PostgreSQL and extension versions.

```bash
set -eu
test -s "$dump"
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

Compare counts against the source at backup time and expect zero missing blobs. Inspect a known thread and workspace snapshot. For an additional integrity check on a large archive, run the following once, allowing for a full read of the stored files. Expect zero mismatches.

```bash
docker exec -i "$drill" psql -X -v ON_ERROR_STOP=1 -U brain -d brain <<'SQL'
SELECT count(*) AS hash_mismatches FROM code_blobs
WHERE hash <> encode(digest(COALESCE(binary_data,
    CASE WHEN is_binary THEN decode(btrim(content),'base64')
         ELSE convert_to(content,'UTF8') END), 'sha256'), 'hex');
SQL
```

When finished, verify the displayed name belongs to this rehearsal before removing **only** the temporary container and its anonymous volumes.

```bash
printf 'Recovery drill container: %s\n' "$drill"
docker stop "$drill"
docker rm -v "$drill"
```

For an actual recovery, restore into a fresh, persistent database with the same extensions and required grants. Keep the old volume untouched until validation succeeds. Confirm that only the replacement installation can process scheduled work. Review restored keys, connections, enabled connectors and schedules **before** starting Brain, since a restore can reinstate old credentials and due jobs. Reconnect the application to the recovered database and verify a known download, conversation, graph link and workflow definition.

## Upgrade the application

These steps apply to application changes. Plan PostgreSQL major-version changes and extension upgrades separately.

1. Check disk capacity, record the existing record counts and save the exact Compose project name and options. A different project name can silently select a new volume. Check for active jobs and arrange a quiet window. Take a fresh backup and verify recovery.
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
docker compose up -d --no-deps --no-build --wait brain
```

4. Repeat the [running checks](#check-a-running-installation). Compare counts, download an existing file, verify private filtering, inspect the embedding queue and confirm MCP discovery. Refresh [agent integrations](agents.md) and restart clients that cache tool schemas.
5. If the new application fails, preserve the logs privately. When the old binary supports the migrated schema, set `services.brain.image` to the saved tag in a local Compose override and recreate only `brain` with `--no-build`. Reverting an image leaves schema changes intact. If the schema is incompatible, follow the recovery procedure and account for writes made after the backup.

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
