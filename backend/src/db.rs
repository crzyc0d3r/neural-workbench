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
