use sqlx::{postgres::PgPoolOptions, PgPool};
use std::time::Duration;

use crate::{auth::sha256_hex, config::Config};

const SCHEMA_SQL: &str = r#"
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS topics (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#6366f1',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS threads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    topic_id UUID REFERENCES topics(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    date_bucket DATE NOT NULL DEFAULT CURRENT_DATE,
    summary TEXT NOT NULL DEFAULT '',
    current_goal TEXT NOT NULL DEFAULT '',
    key_decisions JSONB NOT NULL DEFAULT '[]'::jsonb,
    open_next_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
    active_agents TEXT[] NOT NULL DEFAULT '{}',
    last_agent TEXT NOT NULL DEFAULT 'unknown',
    is_private BOOLEAN NOT NULL DEFAULT false,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS memories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    thread_id UUID NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    topic_id UUID REFERENCES topics(id) ON DELETE SET NULL,
    date_bucket DATE NOT NULL DEFAULT CURRENT_DATE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    source_agent TEXT NOT NULL DEFAULT 'unknown',
    model TEXT NOT NULL DEFAULT '',
    turn_index INT NOT NULL DEFAULT 0,
    token_count INT NOT NULL DEFAULT 0,
    pinned BOOLEAN NOT NULL DEFAULT false,
    is_private BOOLEAN NOT NULL DEFAULT false,
    tags TEXT[] NOT NULL DEFAULT '{}',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    embedding vector(384),
    embedding_status TEXT NOT NULL DEFAULT 'pending',
    embedding_error TEXT,
    embedding_claimed_at TIMESTAMPTZ,
    search_tsv tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('english', coalesce(summary, '')), 'A') ||
        setweight(to_tsvector('english', coalesce(content, '')), 'B')
    ) STORED,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS graph_nodes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    canonical_name TEXT NOT NULL,
    node_type TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    properties JSONB NOT NULL DEFAULT '{}'::jsonb,
    embedding vector(384),
    embedding_status TEXT NOT NULL DEFAULT 'pending',
    embedding_claimed_at TIMESTAMPTZ,
    mention_count INT NOT NULL DEFAULT 1,
    first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(canonical_name, node_type)
);

CREATE TABLE IF NOT EXISTS graph_edges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id UUID NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
    target_id UUID NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
    relation TEXT NOT NULL,
    weight REAL NOT NULL DEFAULT 1.0,
    evidence_memory_id UUID REFERENCES memories(id) ON DELETE SET NULL,
    properties JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(source_id, target_id, relation)
);

CREATE TABLE IF NOT EXISTS memory_entities (
    memory_id UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    node_id UUID NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
    PRIMARY KEY(memory_id, node_id)
);

CREATE TABLE IF NOT EXISTS api_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    scopes TEXT[] NOT NULL DEFAULT '{mcp,api,admin}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_secret_hash TEXT,
    client_name TEXT NOT NULL,
    redirect_uris TEXT[] NOT NULL,
    grant_types TEXT[] NOT NULL DEFAULT '{authorization_code,refresh_token}',
    token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    code_challenge_method TEXT NOT NULL DEFAULT 'S256',
    scope TEXT NOT NULL DEFAULT 'mcp',
    resource TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    token_type TEXT NOT NULL,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    scope TEXT NOT NULL DEFAULT 'mcp',
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activity_events (
    id BIGSERIAL PRIMARY KEY,
    event_type TEXT NOT NULL,
    agent TEXT NOT NULL DEFAULT 'system',
    summary TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE memories ADD COLUMN IF NOT EXISTS embedding_claimed_at TIMESTAMPTZ;
ALTER TABLE graph_nodes ADD COLUMN IF NOT EXISTS embedding_claimed_at TIMESTAMPTZ;

-- Canonical index set matching db/init.sql verbatim
CREATE INDEX IF NOT EXISTS idx_memories_search_tsv ON memories USING gin (search_tsv);

CREATE INDEX IF NOT EXISTS idx_threads_date_topic ON threads (date_bucket DESC, topic_id);
CREATE INDEX IF NOT EXISTS idx_threads_date_updated ON threads (date_bucket DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_topic_id ON threads (topic_id);
CREATE INDEX IF NOT EXISTS idx_threads_last_agent ON threads (last_agent);
CREATE INDEX IF NOT EXISTS idx_threads_updated_at ON threads (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_memories_date_topic_agent ON memories (date_bucket DESC, topic_id, source_agent);
CREATE INDEX IF NOT EXISTS idx_memories_thread_turn ON memories (thread_id, turn_index);
CREATE INDEX IF NOT EXISTS idx_memories_topic_id ON memories (topic_id);
CREATE INDEX IF NOT EXISTS idx_memories_source_agent ON memories (source_agent);
CREATE INDEX IF NOT EXISTS idx_memories_created_at ON memories (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_pending_embedding ON memories (created_at ASC) WHERE embedding_status = 'pending';

CREATE INDEX IF NOT EXISTS idx_graph_nodes_pending_embedding ON graph_nodes (first_seen ASC) WHERE embedding_status = 'pending';
CREATE INDEX IF NOT EXISTS idx_graph_nodes_type_canonical ON graph_nodes (node_type, canonical_name);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_mention_count ON graph_nodes (mention_count DESC);

CREATE INDEX IF NOT EXISTS idx_graph_edges_source_id ON graph_edges (source_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_target_id ON graph_edges (target_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_evidence_memory ON graph_edges (evidence_memory_id);

CREATE INDEX IF NOT EXISTS idx_memory_entities_node_id ON memory_entities (node_id);

CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires ON oauth_codes (expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client ON oauth_tokens (client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expires ON oauth_tokens (expires_at);

CREATE INDEX IF NOT EXISTS idx_activity_events_created_at ON activity_events (created_at DESC);

-- =============================================================================
-- R1-R5 Additive Tables, Columns & Indexes
-- =============================================================================

-- 12. Projects
CREATE TABLE IF NOT EXISTS projects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    repo_url TEXT NOT NULL DEFAULT '',
    default_branch TEXT NOT NULL DEFAULT 'main',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 13. Workspaces (machine-scoped checkouts / uncommitted state per project)
CREATE TABLE IF NOT EXISTS workspaces (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    machine_name TEXT NOT NULL,
    local_path TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    base_commit TEXT NOT NULL DEFAULT '',
    last_snapshot_id UUID,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(project_id, name, machine_name)
);

-- 14. Content-Addressed Code Blobs (deduplicated file contents by SHA-256)
CREATE TABLE IF NOT EXISTS code_blobs (
    hash TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    byte_size INT NOT NULL,
    is_binary BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Legacy binary rows keep base64 in content. New ones use native bytes.
ALTER TABLE code_blobs ADD COLUMN IF NOT EXISTS binary_data BYTEA;

-- A digest can be shared by attachments and workspace snapshots. Workspace
-- versions pin their original bytes even after removal from the current tree.
ALTER TABLE code_blobs ADD COLUMN IF NOT EXISTS attachment_only BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS file_attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    thread_id UUID REFERENCES threads(id) ON DELETE CASCADE,
    memory_id UUID REFERENCES memories(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    blob_hash TEXT NOT NULL REFERENCES code_blobs(hash),
    private_origin BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(thread_id, memory_id) = 1),
    UNIQUE NULLS NOT DISTINCT (thread_id, memory_id, name, blob_hash)
);
CREATE INDEX IF NOT EXISTS idx_file_attachments_memory ON file_attachments(memory_id);
CREATE INDEX IF NOT EXISTS idx_file_attachments_blob ON file_attachments(blob_hash);

CREATE OR REPLACE FUNCTION release_attachment_blob() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM code_blobs b WHERE b.hash=OLD.blob_hash AND b.attachment_only
        AND NOT EXISTS (SELECT 1 FROM file_attachments a WHERE a.blob_hash=b.hash);
    RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER release_attachment AFTER DELETE ON file_attachments
    FOR EACH ROW EXECUTE FUNCTION release_attachment_blob();

-- 15. Workspace Snapshots (uncommitted sync checkpoints across machines)
CREATE TABLE IF NOT EXISTS workspace_snapshots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    parent_snapshot_id UUID REFERENCES workspace_snapshots(id) ON DELETE SET NULL,
    machine_name TEXT NOT NULL,
    branch TEXT NOT NULL DEFAULT '',
    base_commit TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    file_count INT NOT NULL DEFAULT 0,
    changed_count INT NOT NULL DEFAULT 0,
    manifest JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 16. Workspace Files (latest materialized uncommitted state per workspace)
CREATE TABLE IF NOT EXISTS workspace_files (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    snapshot_id UUID REFERENCES workspace_snapshots(id) ON DELETE SET NULL,
    file_path TEXT NOT NULL,
    blob_hash TEXT NOT NULL REFERENCES code_blobs(hash),
    language TEXT NOT NULL DEFAULT 'text',
    change_kind TEXT NOT NULL DEFAULT 'modified',
    is_deleted BOOLEAN NOT NULL DEFAULT false,
    line_count INT NOT NULL DEFAULT 0,
    ast_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    graph_node_id UUID REFERENCES graph_nodes(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(workspace_id, file_path)
);

-- Uploaded reference material is scoped to one checkout and independent of file pushes.
-- Retain extracted text only. Re-resolve mentions against the active symbols on each read.
CREATE TABLE IF NOT EXISTS workspace_media (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    kind TEXT NOT NULL,
    method TEXT NOT NULL,
    body TEXT NOT NULL,
    truncated BOOLEAN NOT NULL DEFAULT false,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(workspace_id, path)
);
ALTER TABLE workspace_media ADD COLUMN IF NOT EXISTS source_blob_hash TEXT;

-- 17. Parsed Code Symbols (multi-language AST symbols linked into graph_nodes)
CREATE TABLE IF NOT EXISTS code_symbols (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    file_id UUID NOT NULL REFERENCES workspace_files(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    symbol_name TEXT NOT NULL,
    qualified_name TEXT NOT NULL,
    symbol_kind TEXT NOT NULL,
    language TEXT NOT NULL,
    signature TEXT NOT NULL DEFAULT '',
    start_line INT NOT NULL DEFAULT 1,
    end_line INT NOT NULL DEFAULT 1,
    exported BOOLEAN NOT NULL DEFAULT false,
    parent_symbol TEXT,
    graph_node_id UUID REFERENCES graph_nodes(id) ON DELETE SET NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(workspace_id, file_path, qualified_name, symbol_kind, start_line)
);

-- 18. Task-Graph Workflows (DAG definitions)
CREATE TABLE IF NOT EXISTS workflows (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    graph_spec JSONB NOT NULL DEFAULT '{"nodes":[],"edges":[]}'::jsonb,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 19. Ingestion Connectors (Email IMAP/Gmail/MBOX, Plaud, External MCP)
CREATE TABLE IF NOT EXISTS ingestion_connectors (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    connector_type TEXT NOT NULL,
    topic_slug TEXT NOT NULL DEFAULT 'imported-sources',
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT true,
    last_sync_at TIMESTAMPTZ,
    last_status TEXT NOT NULL DEFAULT 'idle',
    last_error TEXT,
    items_ingested INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One resumable pull per connector. Cursors and receipts are never exposed by the API.
CREATE TABLE IF NOT EXISTS connector_sync_jobs (
    connector_id UUID PRIMARY KEY REFERENCES ingestion_connectors(id) ON DELETE CASCADE,
    id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN
        ('queued','running','retrying','paused','completed','failed','cancelled')),
    mode TEXT NOT NULL CHECK (mode IN ('full','incremental','reindex')),
    batch_size INT NOT NULL CHECK (batch_size BETWEEN 1 AND 200),
    since DATE,
    until DATE,
    max_items BIGINT CHECK (max_items > 0),
    follow_updates BOOLEAN NOT NULL DEFAULT false,
    source_key TEXT NOT NULL,
    cursor_data JSONB NOT NULL DEFAULT 'null',
    watermark JSONB NOT NULL DEFAULT 'null',
    page_receipts JSONB NOT NULL DEFAULT '{}',
    available BIGINT,
    scanned BIGINT NOT NULL DEFAULT 0,
    processed BIGINT NOT NULL DEFAULT 0,
    created BIGINT NOT NULL DEFAULT 0,
    updated BIGINT NOT NULL DEFAULT 0,
    skipped BIGINT NOT NULL DEFAULT 0,
    deferred BIGINT NOT NULL DEFAULT 0,
    failed INT NOT NULL DEFAULT 0,
    attempts INT NOT NULL DEFAULT 0,
    last_error TEXT,
    next_retry_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

-- 20. Ingestion Run History
CREATE TABLE IF NOT EXISTS ingestion_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    connector_id UUID REFERENCES ingestion_connectors(id) ON DELETE CASCADE,
    connector_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    items_processed INT NOT NULL DEFAULT 0,
    memories_created INT NOT NULL DEFAULT 0,
    memories_skipped INT NOT NULL DEFAULT 0,
    nodes_created INT NOT NULL DEFAULT 0,
    edges_created INT NOT NULL DEFAULT 0,
    error TEXT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at TIMESTAMPTZ
);

-- 21. Agent & Workflow Task Runs
CREATE TABLE IF NOT EXISTS task_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_kind TEXT NOT NULL DEFAULT 'agent',
    workflow_id UUID REFERENCES workflows(id) ON DELETE SET NULL,
    schedule_id UUID,
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
    agent_type TEXT NOT NULL DEFAULT 'brain-agent',
    title TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued',
    context_source TEXT NOT NULL DEFAULT 'graph_first',
    graph_hits INT NOT NULL DEFAULT 0,
    disk_reads INT NOT NULL DEFAULT 0,
    result_summary TEXT NOT NULL DEFAULT '',
    logs TEXT NOT NULL DEFAULT '',
    output JSONB NOT NULL DEFAULT '{}'::jsonb,
    error TEXT,
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 22. Per-Node Execution State in a Task-Graph Run
CREATE TABLE IF NOT EXISTS task_run_nodes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id UUID NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
    node_key TEXT NOT NULL,
    node_type TEXT NOT NULL,
    title TEXT NOT NULL,
    depends_on TEXT[] NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    input_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    output_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    logs TEXT NOT NULL DEFAULT '',
    graph_hits INT NOT NULL DEFAULT 0,
    disk_reads INT NOT NULL DEFAULT 0,
    error TEXT,
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    UNIQUE(run_id, node_key)
);

-- 23. Scheduled Task Triggers
CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
    workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
    workflow_id UUID REFERENCES workflows(id) ON DELETE SET NULL,
    schedule_kind TEXT NOT NULL DEFAULT 'interval',
    cron_expr TEXT,
    interval_seconds INT,
    run_at TIMESTAMPTZ,
    task_template JSONB NOT NULL DEFAULT '{}'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT true,
    last_run_at TIMESTAMPTZ,
    next_run_at TIMESTAMPTZ,
    last_run_id UUID REFERENCES task_runs(id) ON DELETE SET NULL,
    run_count INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Additive columns on existing tables (zero data loss)
ALTER TABLE threads ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE threads ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL;

ALTER TABLE memories ADD COLUMN IF NOT EXISTS memory_type TEXT NOT NULL DEFAULT 'conversation';
ALTER TABLE memories ADD COLUMN IF NOT EXISTS source_connector_id UUID REFERENCES ingestion_connectors(id) ON DELETE SET NULL;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS external_id TEXT;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL;

-- Canonical R1-R4 indexes
CREATE INDEX IF NOT EXISTS idx_memories_memory_type ON memories (memory_type, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_external_id ON memories (memory_type, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspaces_project_id ON workspaces (project_id);
CREATE INDEX IF NOT EXISTS idx_workspace_snapshots_ws ON workspace_snapshots (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workspace_files_ws_path ON workspace_files (workspace_id, file_path);
CREATE INDEX IF NOT EXISTS idx_workspace_files_project_id ON workspace_files (project_id);
CREATE INDEX IF NOT EXISTS idx_code_symbols_ws_name ON code_symbols (workspace_id, symbol_name);
CREATE INDEX IF NOT EXISTS idx_code_symbols_file_id ON code_symbols (file_id);
CREATE INDEX IF NOT EXISTS idx_workflows_project_ws ON workflows (project_id, workspace_id);
CREATE INDEX IF NOT EXISTS idx_task_runs_status_created ON task_runs (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_runs_workspace ON task_runs (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_run_nodes_run_id ON task_run_nodes (run_id);
CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due ON scheduled_tasks (next_run_at ASC) WHERE enabled = true;
CREATE INDEX IF NOT EXISTS idx_ingestion_connectors_type ON ingestion_connectors (connector_type);
CREATE INDEX IF NOT EXISTS idx_ingestion_runs_connector ON ingestion_runs (connector_id, started_at DESC);

-- =============================================================================
-- R6: Workflow Builder — categories, model providers, DB connections, templates
-- =============================================================================
ALTER TABLE workflows ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'general';
ALTER TABLE workflows ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE workflows ADD COLUMN IF NOT EXISTS default_provider_id UUID;
ALTER TABLE workflows ADD COLUMN IF NOT EXISTS default_model TEXT NOT NULL DEFAULT '';
ALTER TABLE workflows ADD COLUMN IF NOT EXISTS default_agent_cli TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS workflow_model_providers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    provider_kind TEXT NOT NULL,
    base_url TEXT NOT NULL DEFAULT '',
    api_key TEXT NOT NULL DEFAULT '',
    default_model TEXT NOT NULL DEFAULT '',
    models JSONB NOT NULL DEFAULT '[]'::jsonb,
    extra_headers JSONB NOT NULL DEFAULT '{}'::jsonb,
    cli_command TEXT NOT NULL DEFAULT '',
    cli_args JSONB NOT NULL DEFAULT '[]'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT true,
    is_default BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workflow_db_connections (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    db_kind TEXT NOT NULL DEFAULT 'postgres',
    connection_uri TEXT NOT NULL DEFAULT '',
    read_only BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workflow_templates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'general',
    badge TEXT NOT NULL DEFAULT '',
    tagline TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    is_builtin BOOLEAN NOT NULL DEFAULT false,
    required_capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
    graph_spec JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_workflows_category ON workflows (category, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_model_providers_kind ON workflow_model_providers (provider_kind);
CREATE INDEX IF NOT EXISTS idx_workflow_templates_category ON workflow_templates (category);
"#;

pub async fn init_db(config: &Config) -> anyhow::Result<(PgPool, bool)> {
    let pool = PgPoolOptions::new()
        .max_connections(config.db_max_connections)
        .acquire_timeout(Duration::from_secs(15))
        .connect(&config.database_url)
        .await?;

    let mut has_vectorscale = match sqlx::query("CREATE EXTENSION IF NOT EXISTS vectorscale CASCADE")
        .execute(&pool)
        .await
    {
        Ok(_) => true,
        Err(e) => {
            tracing::warn!(error = %e, "Could not enable vectorscale extension (will check existing)");
            false
        }
    };

    sqlx::raw_sql(SCHEMA_SQL).execute(&pool).await?;

    if !has_vectorscale {
        let installed: Option<bool> = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vectorscale')",
        )
        .fetch_one(&pool)
        .await
        .ok();
        has_vectorscale = installed.unwrap_or(false);
    }

    if has_vectorscale {
        if let Err(e) = sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_memories_embedding_diskann ON memories USING diskann (embedding vector_cosine_ops) WITH (storage_layout = 'plain')",
        )
        .execute(&pool)
        .await
        {
            tracing::warn!(error = %e, "Failed creating DiskANN index on memories.embedding");
        }
        if let Err(e) = sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_graph_nodes_embedding_diskann ON graph_nodes USING diskann (embedding vector_cosine_ops) WITH (storage_layout = 'plain')",
        )
        .execute(&pool)
        .await
        {
            tracing::warn!(error = %e, "Failed creating DiskANN index on graph_nodes.embedding");
        }
    } else {
        tracing::warn!("pgvectorscale not installed; falling back to HNSW vector index");
        if let Err(e) = sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_memories_embedding_hnsw ON memories USING hnsw (embedding vector_cosine_ops)",
        )
        .execute(&pool)
        .await
        {
            tracing::warn!(error = %e, "Failed creating fallback HNSW index on memories.embedding");
        }
        if let Err(e) = sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_graph_nodes_embedding_hnsw ON graph_nodes USING hnsw (embedding vector_cosine_ops)",
        )
        .execute(&pool)
        .await
        {
            tracing::warn!(error = %e, "Failed creating fallback HNSW index on graph_nodes.embedding");
        }
    }

    // Seed BRAIN_API_KEY idempotently with admin+mcp+api scopes
    if let Some(ref raw_key) = config.brain_api_key {
        let hash = sha256_hex(raw_key);
        let prefix: String = raw_key.chars().take(12).collect();
        sqlx::query(
            r#"
            INSERT INTO api_keys (name, key_prefix, key_hash, scopes)
            VALUES ('env-default', $1, $2, ARRAY['mcp', 'api', 'admin'])
            ON CONFLICT (key_hash) DO UPDATE SET
                revoked_at = NULL,
                scopes = ARRAY['mcp', 'api', 'admin']
            "#,
        )
        .bind(prefix)
        .bind(hash)
        .execute(&pool)
        .await?;
        tracing::info!("Seeded default API key from BRAIN_API_KEY");
    }

    // Recover any stale processing rows from unclean shutdown
    if let Err(e) = sqlx::query(
        "UPDATE memories SET embedding_status = 'pending', embedding_claimed_at = NULL WHERE embedding_status = 'processing'",
    )
    .execute(&pool)
    .await
    {
        tracing::warn!(error = %e, "Failed resetting stale processing memories at startup");
    }
    if let Err(e) = sqlx::query(
        "UPDATE graph_nodes SET embedding_status = 'pending', embedding_claimed_at = NULL WHERE embedding_status = 'processing'",
    )
    .execute(&pool)
    .await
    {
        tracing::warn!(error = %e, "Failed resetting stale processing graph_nodes at startup");
    }

    Ok((pool, has_vectorscale))
}

pub async fn check_pgvectorscale(pool: &PgPool) -> bool {
    sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vectorscale')",
    )
    .fetch_one(pool)
    .await
    .unwrap_or(false)
}
