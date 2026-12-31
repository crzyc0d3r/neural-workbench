-- Brain: Persistent Cross-Agent Memory Graph Schema
-- PostgreSQL 17 + pgvector + pgvectorscale (DiskANN) + pgcrypto

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS vectorscale;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Topics
CREATE TABLE IF NOT EXISTS topics (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '#6366f1',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Conversation Threads (cross-agent continuity & handoff state)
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

-- 3. Memories (individual turns / notes with hybrid vector + FTS search)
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

-- 4. Knowledge Graph Nodes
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

-- 5. Knowledge Graph Edges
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

-- 6. Memory <-> Entity Join Table
CREATE TABLE IF NOT EXISTS memory_entities (
    memory_id UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    node_id UUID NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
    PRIMARY KEY (memory_id, node_id)
);

-- 7. API Keys
CREATE TABLE IF NOT EXISTS api_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    scopes TEXT[] NOT NULL DEFAULT '{mcp,api}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ
);

-- 8. OAuth 2.1 Clients (RFC 7591 Dynamic Client Registration)
CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_secret_hash TEXT,
    client_name TEXT NOT NULL,
    redirect_uris TEXT[] NOT NULL,
    grant_types TEXT[] NOT NULL DEFAULT '{authorization_code,refresh_token}',
    token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 9. OAuth 2.1 Authorization Codes (PKCE S256)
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

-- 10. OAuth 2.1 Tokens (access & refresh tokens)
CREATE TABLE IF NOT EXISTS oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    token_type TEXT NOT NULL,
    client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
    scope TEXT NOT NULL DEFAULT 'mcp',
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 11. Live Activity Feed Events
CREATE TABLE IF NOT EXISTS activity_events (
    id BIGSERIAL PRIMARY KEY,
    event_type TEXT NOT NULL,
    agent TEXT NOT NULL DEFAULT 'system',
    summary TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =============================================================================
-- Indexes
-- =============================================================================

-- DiskANN vector indexes (pgvectorscale)
-- Use storage_layout = 'plain' so indexes created on empty tables retain exact
-- recall after incremental async INSERT(NULL) -> UPDATE embedding batches.
CREATE INDEX IF NOT EXISTS idx_memories_embedding_diskann
    ON memories USING diskann (embedding vector_cosine_ops)
    WITH (storage_layout = 'plain');

CREATE INDEX IF NOT EXISTS idx_graph_nodes_embedding_diskann
    ON graph_nodes USING diskann (embedding vector_cosine_ops)
    WITH (storage_layout = 'plain');

-- Full-text search GIN index
CREATE INDEX IF NOT EXISTS idx_memories_search_tsv
    ON memories USING gin (search_tsv);

-- Threads B-tree indexes
CREATE INDEX IF NOT EXISTS idx_threads_date_topic
    ON threads (date_bucket DESC, topic_id);
CREATE INDEX IF NOT EXISTS idx_threads_date_updated
    ON threads (date_bucket DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_topic_id
    ON threads (topic_id);
CREATE INDEX IF NOT EXISTS idx_threads_last_agent
    ON threads (last_agent);
CREATE INDEX IF NOT EXISTS idx_threads_updated_at
    ON threads (updated_at DESC);

-- Memories B-tree indexes
CREATE INDEX IF NOT EXISTS idx_memories_date_topic_agent
    ON memories (date_bucket DESC, topic_id, source_agent);
CREATE INDEX IF NOT EXISTS idx_memories_thread_turn
    ON memories (thread_id, turn_index);
CREATE INDEX IF NOT EXISTS idx_memories_topic_id
    ON memories (topic_id);
CREATE INDEX IF NOT EXISTS idx_memories_source_agent
    ON memories (source_agent);
CREATE INDEX IF NOT EXISTS idx_memories_created_at
    ON memories (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_pending_embedding
    ON memories (created_at ASC)
    WHERE embedding_status = 'pending';

-- Graph indexes
CREATE INDEX IF NOT EXISTS idx_graph_nodes_pending_embedding
    ON graph_nodes (first_seen ASC)
    WHERE embedding_status = 'pending';
CREATE INDEX IF NOT EXISTS idx_graph_nodes_type_canonical
    ON graph_nodes (node_type, canonical_name);
CREATE INDEX IF NOT EXISTS idx_graph_nodes_mention_count
    ON graph_nodes (mention_count DESC);

CREATE INDEX IF NOT EXISTS idx_graph_edges_source_id
    ON graph_edges (source_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_target_id
    ON graph_edges (target_id);
CREATE INDEX IF NOT EXISTS idx_graph_edges_evidence_memory
    ON graph_edges (evidence_memory_id);

CREATE INDEX IF NOT EXISTS idx_memory_entities_node_id
    ON memory_entities (node_id);

-- OAuth & Activity indexes
CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires
    ON oauth_codes (expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client
    ON oauth_tokens (client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expires
    ON oauth_tokens (expires_at);
CREATE INDEX IF NOT EXISTS idx_activity_events_created_at
    ON activity_events (created_at DESC);
