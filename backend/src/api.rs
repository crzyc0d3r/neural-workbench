use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::NaiveDate;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;

use crate::{
    auth::require_auth,
    core::{
        build_timeline, escape_like_pattern, format_handoff_brief, hybrid_search, merge_threads,
        parse_date_opt, slugify, store_turn, topic_color, update_thread_handoff,
    },
    db::check_pgvectorscale,
    error::{AppError, AppResult},
    models::*,
    AppState,
};

pub async fn health_handler(State(state): State<Arc<AppState>>) -> AppResult<Json<Value>> {
    sqlx::query_scalar::<_, i32>("SELECT 1")
        .fetch_one(&state.pool)
        .await?;
    let pgvectorscale = check_pgvectorscale(&state.pool).await;
    Ok(Json(json!({
        "status": "ok",
        "db": "connected",
        "pgvectorscale": pgvectorscale
    })))
}

pub async fn status_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;

    let pending_memories: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM memories WHERE embedding_status IN ('pending', 'processing')",
    )
    .fetch_one(&state.pool)
    .await?;
    let ready_memories: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM memories WHERE embedding_status = 'ready'")
            .fetch_one(&state.pool)
            .await?;
    let failed_memories: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM memories WHERE embedding_status = 'failed'",
    )
    .fetch_one(&state.pool)
    .await?;
    let pending_nodes: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM graph_nodes WHERE embedding_status IN ('pending', 'processing')",
    )
    .fetch_one(&state.pool)
    .await?;

    let topics: i64 = sqlx::query_scalar("SELECT COUNT(*)::bigint FROM topics")
        .fetch_one(&state.pool)
        .await?;
    let threads: i64 = sqlx::query_scalar("SELECT COUNT(*)::bigint FROM threads")
        .fetch_one(&state.pool)
        .await?;
    let memories: i64 = sqlx::query_scalar("SELECT COUNT(*)::bigint FROM memories")
        .fetch_one(&state.pool)
        .await?;
    let nodes: i64 = sqlx::query_scalar("SELECT COUNT(*)::bigint FROM graph_nodes")
        .fetch_one(&state.pool)
        .await?;
    let edges: i64 = sqlx::query_scalar("SELECT COUNT(*)::bigint FROM graph_edges")
        .fetch_one(&state.pool)
        .await?;

    Ok(Json(json!({
        "auth_mode": state.config.auth_mode.as_str(),
        "public_url": state.config.public_url,
        "embedding_provider": state.embeddings.provider_name(),
        "embedding_model": state.embeddings.model_name(),
        "embedding_device": state.embeddings.device_name(),
        "enrichment_provider": state.config.enrichment_provider,
        "queue": {
            "pending_memories": pending_memories,
            "ready_memories": ready_memories,
            "failed_memories": failed_memories,
            "pending_nodes": pending_nodes
        },
        "counts": {
            "topics": topics,
            "threads": threads,
            "memories": memories,
            "nodes": nodes,
            "edges": edges
        }
    })))
}

#[derive(Debug, Deserialize)]
pub struct GraphFilterQuery {
    pub agent: Option<String>,
    pub topic: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub node_type: Option<String>,
    pub q: Option<String>,
    pub limit: Option<i64>,
}

pub async fn get_graph_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<GraphFilterQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let limit = q.limit.unwrap_or(200).clamp(1, 500);
    let from = parse_date_opt(q.from.as_deref());
    let to = parse_date_opt(q.to.as_deref());
    let agent = q
        .agent
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let topic = q
        .topic
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(slugify);
    let node_type = q
        .node_type
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let search = q
        .q
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|s| format!("%{}%", escape_like_pattern(s.trim())));

    let has_memory_filter = from.is_some() || to.is_some() || agent.is_some() || topic.is_some();

    let nodes = if has_memory_filter {
        sqlx::query_as::<_, GraphNodeDto>(
            r#"
            SELECT DISTINCT gn.id, gn.name, gn.canonical_name, gn.node_type, gn.description,
                   gn.properties, gn.embedding_status, gn.mention_count, gn.first_seen, gn.last_seen
            FROM graph_nodes gn
            JOIN memory_entities me ON me.node_id = gn.id
            JOIN memories m ON m.id = me.memory_id
            LEFT JOIN topics t ON t.id = m.topic_id
            WHERE ($1::date IS NULL OR m.date_bucket >= $1)
              AND ($2::date IS NULL OR m.date_bucket <= $2)
              AND ($3::text IS NULL OR lower(m.source_agent) = $3)
              AND ($4::text IS NULL OR t.slug = $4)
              AND ($5::text IS NULL OR lower(gn.node_type) = $5)
              AND ($6::text IS NULL OR gn.name ILIKE $6 ESCAPE '\' OR gn.description ILIKE $6 ESCAPE '\')
            ORDER BY gn.mention_count DESC, gn.last_seen DESC
            LIMIT $7
            "#,
        )
        .bind(from)
        .bind(to)
        .bind(&agent)
        .bind(&topic)
        .bind(&node_type)
        .bind(&search)
        .bind(limit)
        .fetch_all(&state.pool)
        .await?
    } else {
        sqlx::query_as::<_, GraphNodeDto>(
            r#"
            SELECT id, name, canonical_name, node_type, description, properties,
                   embedding_status, mention_count, first_seen, last_seen
            FROM graph_nodes
            WHERE ($1::text IS NULL OR lower(node_type) = $1)
              AND ($2::text IS NULL OR name ILIKE $2 ESCAPE '\' OR description ILIKE $2 ESCAPE '\')
            ORDER BY mention_count DESC, last_seen DESC
            LIMIT $3
            "#,
        )
        .bind(&node_type)
        .bind(&search)
        .bind(limit)
        .fetch_all(&state.pool)
        .await?
    };

    let node_ids: Vec<Uuid> = nodes.iter().map(|n| n.id).collect();
    let edges = if !node_ids.is_empty() {
        sqlx::query_as::<_, GraphEdgeDto>(
            r#"
            SELECT id, source_id, target_id, relation, weight, evidence_memory_id, properties, created_at
            FROM graph_edges
            WHERE source_id = ANY($1) AND target_id = ANY($1)
            ORDER BY weight DESC
            LIMIT 1000
            "#,
        )
        .bind(&node_ids)
        .fetch_all(&state.pool)
        .await?
    } else {
        vec![]
    };

    Ok(Json(json!({ "nodes": nodes, "edges": edges })))
}

pub async fn get_graph_node_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;

    let node = sqlx::query_as::<_, GraphNodeDto>(
        r#"
        SELECT id, name, canonical_name, node_type, description, properties,
               embedding_status, mention_count, first_seen, last_seen
        FROM graph_nodes WHERE id = $1
        "#,
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Graph node not found".into()))?;

    let edges = sqlx::query_as::<_, GraphEdgeDto>(
        r#"
        SELECT id, source_id, target_id, relation, weight, evidence_memory_id, properties, created_at
        FROM graph_edges
        WHERE source_id = $1 OR target_id = $1
        ORDER BY weight DESC
        LIMIT 100
        "#,
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;

    let neighbor_ids: Vec<Uuid> = edges
        .iter()
        .map(|e| if e.source_id == id { e.target_id } else { e.source_id })
        .collect();

    let neighbors = if !neighbor_ids.is_empty() {
        sqlx::query_as::<_, GraphNodeDto>(
            r#"
            SELECT id, name, canonical_name, node_type, description, properties,
                   embedding_status, mention_count, first_seen, last_seen
            FROM graph_nodes WHERE id = ANY($1)
            "#,
        )
        .bind(&neighbor_ids)
        .fetch_all(&state.pool)
        .await?
    } else {
        vec![]
    };

    let evidence_memories = sqlx::query_as::<_, Memory>(
        r#"
        SELECT m.id, m.thread_id, m.topic_id, m.date_bucket, m.role, m.content, m.summary,
               m.source_agent, m.model, m.turn_index, m.token_count, m.pinned, m.is_private,
               m.tags, m.metadata, m.embedding_status, m.embedding_error, m.created_at, m.updated_at
        FROM memory_entities me
        JOIN memories m ON m.id = me.memory_id
        WHERE me.node_id = $1
        ORDER BY m.created_at DESC
        LIMIT 30
        "#,
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({
        "node": node,
        "neighbors": neighbors,
        "edges": edges,
        "evidence_memories": evidence_memories
    })))
}

#[derive(Debug, Deserialize)]
pub struct TimelineQuery {
    pub from: Option<String>,
    pub to: Option<String>,
    pub agent: Option<String>,
    pub topic: Option<String>,
    #[serde(default)]
    pub include_private: bool,
    pub limit: Option<i64>,
}

pub async fn get_timeline_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<TimelineQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let val = build_timeline(
        &state,
        q.from.as_deref(),
        q.to.as_deref(),
        q.agent.as_deref(),
        q.topic.as_deref(),
        q.include_private,
        q.limit.unwrap_or(200),
    )
    .await?;
    Ok(Json(val))
}

pub async fn list_topics_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let topics = sqlx::query_as::<_, TopicWithStats>(
        r#"
        SELECT t.id, t.slug, t.name, t.description, t.color, t.created_at, t.updated_at,
               (SELECT COUNT(*)::bigint FROM threads th WHERE th.topic_id = t.id) AS thread_count,
               (SELECT COUNT(*)::bigint FROM memories m WHERE m.topic_id = t.id) AS memory_count
        FROM topics t
        ORDER BY t.updated_at DESC
        "#,
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(json!({ "topics": topics })))
}

#[derive(Debug, Deserialize)]
pub struct CreateTopicRequest {
    pub name: String,
    pub slug: Option<String>,
    pub description: Option<String>,
    pub color: Option<String>,
}

pub async fn create_topic_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateTopicRequest>,
) -> AppResult<(StatusCode, Json<Topic>)> {
    require_auth(&state, &headers).await?;
    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("Topic name is required".into()));
    }
    let slug = req
        .slug
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(slugify)
        .unwrap_or_else(|| slugify(name));
    let color = req
        .color
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| topic_color(&slug).to_string());
    let desc = req.description.unwrap_or_default();

    let topic = sqlx::query_as::<_, Topic>(
        r#"
        INSERT INTO topics (slug, name, description, color)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (slug) DO UPDATE SET
            name = EXCLUDED.name,
            description = CASE WHEN length(EXCLUDED.description) > 0 THEN EXCLUDED.description ELSE topics.description END,
            color = EXCLUDED.color,
            updated_at = now()
        RETURNING id, slug, name, description, color, created_at, updated_at
        "#,
    )
    .bind(&slug)
    .bind(name)
    .bind(&desc)
    .bind(&color)
    .fetch_one(&state.pool)
    .await?;

    Ok((StatusCode::CREATED, Json(topic)))
}

#[derive(Debug, Deserialize)]
pub struct ThreadsQuery {
    pub date: Option<String>,
    pub topic: Option<String>,
    pub agent: Option<String>,
    pub q: Option<String>,
    #[serde(default)]
    pub include_private: bool,
    pub limit: Option<i64>,
}

pub async fn list_threads_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<ThreadsQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let date = parse_date_opt(q.date.as_deref());
    let topic = q
        .topic
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(slugify);
    let agent = q
        .agent
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let search = q
        .q
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|s| format!("%{}%", escape_like_pattern(s.trim())));
    let limit = q.limit.unwrap_or(100).clamp(1, 500);

    let threads = sqlx::query_as::<_, ThreadListItem>(
        r#"
        SELECT th.id, th.topic_id,
               t.name AS topic_name, t.slug AS topic_slug, t.color AS topic_color,
               th.title, th.date_bucket, th.summary, th.current_goal,
               th.key_decisions, th.open_next_steps, th.active_agents, th.last_agent,
               th.is_private,
               (SELECT COUNT(*)::bigint FROM memories m WHERE m.thread_id = th.id) AS memory_count,
               th.metadata, th.created_at, th.updated_at
        FROM threads th
        LEFT JOIN topics t ON t.id = th.topic_id
        WHERE ($1::bool OR NOT th.is_private)
          AND ($2::date IS NULL OR th.date_bucket = $2)
          AND ($3::text IS NULL OR t.slug = $3 OR lower(t.name) = $3)
          AND ($4::text IS NULL OR $4 = ANY(th.active_agents) OR lower(th.last_agent) = $4)
          AND ($5::text IS NULL OR th.title ILIKE $5 ESCAPE '\' OR th.summary ILIKE $5 ESCAPE '\' OR th.current_goal ILIKE $5 ESCAPE '\')
        ORDER BY th.updated_at DESC
        LIMIT $6
        "#,
    )
    .bind(q.include_private)
    .bind(date)
    .bind(&topic)
    .bind(&agent)
    .bind(&search)
    .bind(limit)
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({ "threads": threads })))
}

pub async fn get_thread_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;

    let thread = sqlx::query_as::<_, Thread>(
        r#"
        SELECT id, topic_id, title, date_bucket, summary, current_goal, key_decisions,
               open_next_steps, active_agents, last_agent, is_private, metadata, created_at, updated_at
        FROM threads WHERE id = $1
        "#,
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Thread not found".into()))?;

    let topic: Option<Topic> = if let Some(tid) = thread.topic_id {
        sqlx::query_as::<_, Topic>(
            "SELECT id, slug, name, description, color, created_at, updated_at FROM topics WHERE id = $1",
        )
        .bind(tid)
        .fetch_optional(&state.pool)
        .await?
    } else {
        None
    };

    let memories = sqlx::query_as::<_, Memory>(
        r#"
        SELECT id, thread_id, topic_id, date_bucket, role, content, summary, source_agent,
               model, turn_index, token_count, pinned, is_private, tags, metadata,
               embedding_status, embedding_error, created_at, updated_at
        FROM memories
        WHERE thread_id = $1
        ORDER BY turn_index ASC, created_at ASC
        "#,
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;

    let mem_ids: Vec<Uuid> = memories.iter().map(|m| m.id).collect();
    let linked_nodes = if !mem_ids.is_empty() {
        sqlx::query_as::<_, GraphNodeDto>(
            r#"
            SELECT DISTINCT gn.id, gn.name, gn.canonical_name, gn.node_type, gn.description,
                   gn.properties, gn.embedding_status, gn.mention_count, gn.first_seen, gn.last_seen
            FROM memory_entities me
            JOIN graph_nodes gn ON gn.id = me.node_id
            WHERE me.memory_id = ANY($1)
            ORDER BY gn.mention_count DESC
            "#,
        )
        .bind(&mem_ids)
        .fetch_all(&state.pool)
        .await?
    } else {
        vec![]
    };

    Ok(Json(json!({
        "thread": thread,
        "topic": topic,
        "memories": memories,
        "linked_nodes": linked_nodes
    })))
}

#[derive(Debug, Deserialize)]
pub struct PatchThreadRequest {
    pub title: Option<String>,
    pub current_goal: Option<String>,
    pub key_decisions: Option<Value>,
    pub open_next_steps: Option<Value>,
    pub summary: Option<String>,
    pub is_private: Option<bool>,
}

pub async fn patch_thread_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<PatchThreadRequest>,
) -> AppResult<Json<Thread>> {
    require_auth(&state, &headers).await?;
    let updated = update_thread_handoff(
        &state,
        id,
        req.title,
        req.current_goal,
        req.key_decisions,
        req.open_next_steps,
        req.summary,
        req.is_private,
    )
    .await?;
    Ok(Json(updated))
}

pub async fn delete_thread_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let res = sqlx::query("DELETE FROM threads WHERE id = $1")
        .bind(id)
        .execute(&state.pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound("Thread not found".into()));
    }
    Ok(Json(json!({ "deleted": true, "id": id })))
}

#[derive(Debug, Deserialize)]
pub struct MergeThreadsRequest {
    pub target_thread_id: Uuid,
    pub source_thread_ids: Vec<Uuid>,
    pub new_title: Option<String>,
}

pub async fn merge_threads_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<MergeThreadsRequest>,
) -> AppResult<Json<Thread>> {
    require_auth(&state, &headers).await?;
    let merged = merge_threads(
        &state,
        req.target_thread_id,
        &req.source_thread_ids,
        req.new_title,
    )
    .await?;
    Ok(Json(merged))
}

#[derive(Debug, Deserialize, Default)]
pub struct HandoffPromptRequest {
    pub target_agent: Option<String>,
    pub recent_turns: Option<i64>,
}

pub async fn handoff_prompt_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    body: Option<Json<HandoffPromptRequest>>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let req = body.map(|Json(b)| b).unwrap_or_default();
    let limit = req.recent_turns.unwrap_or(10).clamp(1, 50);

    let thread = sqlx::query_as::<_, Thread>(
        r#"
        SELECT id, topic_id, title, date_bucket, summary, current_goal, key_decisions,
               open_next_steps, active_agents, last_agent, is_private, metadata, created_at, updated_at
        FROM threads WHERE id = $1
        "#,
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Thread not found".into()))?;

    let topic: Option<Topic> = if let Some(tid) = thread.topic_id {
        sqlx::query_as::<_, Topic>(
            "SELECT id, slug, name, description, color, created_at, updated_at FROM topics WHERE id = $1",
        )
        .bind(tid)
        .fetch_optional(&state.pool)
        .await?
    } else {
        None
    };

    let mut memories = sqlx::query_as::<_, Memory>(
        r#"
        SELECT id, thread_id, topic_id, date_bucket, role, content, summary, source_agent,
               model, turn_index, token_count, pinned, is_private, tags, metadata,
               embedding_status, embedding_error, created_at, updated_at
        FROM memories
        WHERE thread_id = $1
        ORDER BY turn_index DESC, created_at DESC
        LIMIT $2
        "#,
    )
    .bind(id)
    .bind(limit)
    .fetch_all(&state.pool)
    .await?;
    memories.reverse();

    let mem_ids: Vec<Uuid> = memories.iter().map(|m| m.id).collect();
    let nodes = if !mem_ids.is_empty() {
        sqlx::query_as::<_, GraphNodeDto>(
            r#"
            SELECT DISTINCT gn.id, gn.name, gn.canonical_name, gn.node_type, gn.description,
                   gn.properties, gn.embedding_status, gn.mention_count, gn.first_seen, gn.last_seen
            FROM memory_entities me
            JOIN graph_nodes gn ON gn.id = me.node_id
            WHERE me.memory_id = ANY($1)
            "#,
        )
        .bind(&mem_ids)
        .fetch_all(&state.pool)
        .await?
    } else {
        vec![]
    };
    let node_ids: Vec<Uuid> = nodes.iter().map(|n| n.id).collect();
    let edges = if !node_ids.is_empty() {
        sqlx::query_as::<_, GraphEdgeDto>(
            r#"
            SELECT id, source_id, target_id, relation, weight, evidence_memory_id, properties, created_at
            FROM graph_edges WHERE source_id = ANY($1) AND target_id = ANY($1)
            "#,
        )
        .bind(&node_ids)
        .fetch_all(&state.pool)
        .await?
    } else {
        vec![]
    };

    let prompt = format_handoff_brief(
        &thread,
        topic.as_ref(),
        &memories,
        &nodes,
        &edges,
        req.target_agent.as_deref(),
    );

    Ok(Json(json!({
        "thread_id": id,
        "target_agent": req.target_agent,
        "prompt": prompt,
        "handoff_brief": prompt
    })))
}

pub async fn create_memory_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(input): Json<StoreTurnInput>,
) -> AppResult<(StatusCode, Json<StoreTurnResult>)> {
    require_auth(&state, &headers).await?;
    let res = store_turn(&state, input).await?;
    Ok((StatusCode::CREATED, Json(res)))
}

#[derive(Debug, Deserialize)]
pub struct PatchMemoryRequest {
    pub content: Option<String>,
    pub summary: Option<String>,
    pub pinned: Option<bool>,
    pub is_private: Option<bool>,
    pub tags: Option<Vec<String>>,
    pub role: Option<String>,
}

pub async fn patch_memory_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<PatchMemoryRequest>,
) -> AppResult<Json<Memory>> {
    require_auth(&state, &headers).await?;
    let re_embed = req.content.is_some() || req.summary.is_some();

    let mem = sqlx::query_as::<_, Memory>(
        r#"
        UPDATE memories
        SET content = COALESCE($2, content),
            summary = COALESCE($3, summary),
            pinned = COALESCE($4, pinned),
            is_private = COALESCE($5, is_private),
            tags = COALESCE($6, tags),
            role = COALESCE($7, role),
            embedding_status = CASE WHEN $8 THEN 'pending' ELSE embedding_status END,
            embedding_claimed_at = CASE WHEN $8 THEN NULL ELSE embedding_claimed_at END,
            updated_at = now()
        WHERE id = $1
        RETURNING id, thread_id, topic_id, date_bucket, role, content, summary, source_agent,
                  model, turn_index, token_count, pinned, is_private, tags, metadata,
                  embedding_status, embedding_error, created_at, updated_at
        "#,
    )
    .bind(id)
    .bind(&req.content)
    .bind(&req.summary)
    .bind(req.pinned)
    .bind(req.is_private)
    .bind(&req.tags)
    .bind(&req.role)
    .bind(re_embed)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Memory not found".into()))?;

    if re_embed {
        state.worker_notify.notify_one();
    }

    Ok(Json(mem))
}

pub async fn delete_memory_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let res = sqlx::query("DELETE FROM memories WHERE id = $1")
        .bind(id)
        .execute(&state.pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound("Memory not found".into()));
    }
    Ok(Json(json!({ "deleted": true, "id": id })))
}

pub async fn search_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<SearchRequest>,
) -> AppResult<Json<SearchResponse>> {
    require_auth(&state, &headers).await?;
    let res = hybrid_search(&state, req).await?;
    Ok(Json(res))
}

pub async fn analytics_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;

    let total_memories: i64 = sqlx::query_scalar("SELECT COUNT(*)::bigint FROM memories")
        .fetch_one(&state.pool)
        .await?;
    let total_threads: i64 = sqlx::query_scalar("SELECT COUNT(*)::bigint FROM threads")
        .fetch_one(&state.pool)
        .await?;
    let total_topics: i64 = sqlx::query_scalar("SELECT COUNT(*)::bigint FROM topics")
        .fetch_one(&state.pool)
        .await?;
    let total_nodes: i64 = sqlx::query_scalar("SELECT COUNT(*)::bigint FROM graph_nodes")
        .fetch_one(&state.pool)
        .await?;
    let total_edges: i64 = sqlx::query_scalar("SELECT COUNT(*)::bigint FROM graph_edges")
        .fetch_one(&state.pool)
        .await?;
    let total_tokens: i64 =
        sqlx::query_scalar("SELECT COALESCE(SUM(token_count), 0)::bigint FROM memories")
            .fetch_one(&state.pool)
            .await?;

    #[derive(sqlx::FromRow, serde::Serialize)]
    struct ByAgentRow {
        agent: String,
        turns: i64,
        tokens: i64,
        threads: i64,
    }
    let by_agent = sqlx::query_as::<_, ByAgentRow>(
        r#"
        SELECT source_agent AS agent,
               COUNT(*)::bigint AS turns,
               COALESCE(SUM(token_count), 0)::bigint AS tokens,
               COUNT(DISTINCT thread_id)::bigint AS threads
        FROM memories
        GROUP BY source_agent
        ORDER BY turns DESC
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    #[derive(sqlx::FromRow, serde::Serialize)]
    struct ByDateRow {
        date: NaiveDate,
        turns: i64,
        tokens: i64,
    }
    // Fetch MOST RECENT 60 days, then order chronologically ascending for charting
    let mut by_date = sqlx::query_as::<_, ByDateRow>(
        r#"
        SELECT date_bucket AS date,
               COUNT(*)::bigint AS turns,
               COALESCE(SUM(token_count), 0)::bigint AS tokens
        FROM memories
        GROUP BY date_bucket
        ORDER BY date_bucket DESC
        LIMIT 60
        "#,
    )
    .fetch_all(&state.pool)
    .await?;
    by_date.reverse();

    #[derive(sqlx::FromRow, serde::Serialize)]
    struct TopTopicRow {
        topic_id: Uuid,
        name: String,
        slug: String,
        color: String,
        turns: i64,
        threads: i64,
    }
    let top_topics = sqlx::query_as::<_, TopTopicRow>(
        r#"
        SELECT t.id AS topic_id, t.name, t.slug, t.color,
               COUNT(m.id)::bigint AS turns,
               COUNT(DISTINCT m.thread_id)::bigint AS threads
        FROM topics t
        LEFT JOIN memories m ON m.topic_id = t.id
        GROUP BY t.id
        ORDER BY turns DESC, t.updated_at DESC
        LIMIT 12
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    let pending: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM memories WHERE embedding_status IN ('pending', 'processing')",
    )
    .fetch_one(&state.pool)
    .await?;
    let ready: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM memories WHERE embedding_status = 'ready'")
            .fetch_one(&state.pool)
            .await?;
    let failed: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM memories WHERE embedding_status = 'failed'",
    )
    .fetch_one(&state.pool)
    .await?;

    let recent_activity = sqlx::query_as::<_, ActivityEvent>(
        r#"
        SELECT id, event_type, agent, summary, payload, created_at
        FROM activity_events
        ORDER BY id DESC
        LIMIT 30
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({
        "totals": {
            "memories": total_memories,
            "threads": total_threads,
            "topics": total_topics,
            "nodes": total_nodes,
            "edges": total_edges,
            "tokens": total_tokens
        },
        "by_agent": by_agent,
        "by_date": by_date,
        "top_topics": top_topics,
        "embedding_health": {
            "provider": state.embeddings.provider_name(),
            "model": state.embeddings.model_name(),
            "device": state.embeddings.device_name(),
            "ready": ready,
            "pending": pending,
            "failed": failed
        },
        "recent_activity": recent_activity
    })))
}

#[derive(Debug, Deserialize)]
pub struct SetupConfigsQuery {
    pub url: Option<String>,
}

fn agent_loop_instructions(agent_id: &str) -> String {
    format!(
        "Mandatory Cross-Agent Memory Loop (Brain) for `{agent_id}`:\n\
        1. BEFORE ANSWERING: Call `memory_resume` (if continuing a topic/thread or switching agents) or `memory_recall` for prior cross-agent context.\n\
        2. ANSWER using retrieved handoff `current_goal`, `key_decisions`, `open_next_steps`, recent verbatim turns, and graph entities.\n\
        3. AFTER ANSWERING: Call `memory_store_turn` with `source_agent: \"{agent_id}\"`, `date` (`YYYY-MM-DD`), `topic`, `thread_id` (if continuing), `user_message`, `assistant_message`, updated `handoff`, and `entities`/`relations`.\n\
        4. PRIVACY ESCAPE HATCH: If the user says \"off the record\", \"[private]\", or \"don't store this\", skip `memory_store_turn` or pass `is_private: true` as requested."
    )
}

fn is_loopback_url(url: &str) -> bool {
    let lower = url.to_lowercase();
    lower.contains("://localhost")
        || lower.contains("://127.0.0.1")
        || lower.contains("://[::1]")
}

pub async fn setup_configs_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<SetupConfigsQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let base = q
        .url
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| state.config.public_url.clone())
        .trim_end_matches('/')
        .to_string();
    let mcp_url = format!("{base}/mcp");

    let remote_base = if is_loopback_url(&base) {
        "https://brain.yourdomain.com".to_string()
    } else {
        base.clone()
    };
    let remote_mcp_url = format!("{remote_base}/mcp");

    let agents = json!([
        {
            "id": "antigravity",
            "name": "Antigravity",
            "transport": "streamable-http / stdio",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent antigravity --url {} --apply", base),
            "config_snippet": serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "brain": {
                        "serverUrl": mcp_url,
                        "headers": { "Authorization": "Bearer ${BRAIN_API_KEY}" }
                    }
                }
            })).unwrap_or_default(),
            "instructions": agent_loop_instructions("antigravity")
        },
        {
            "id": "claude-code",
            "name": "Claude Code",
            "transport": "streamable-http / stdio",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent claude-code --url {} --apply", base),
            "config_snippet": serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "brain": {
                        "type": "http",
                        "url": mcp_url,
                        "headers": { "Authorization": "Bearer ${BRAIN_API_KEY}" }
                    }
                }
            })).unwrap_or_default(),
            "instructions": agent_loop_instructions("claude-code")
        },
        {
            "id": "claude-desktop",
            "name": "Claude Desktop",
            "transport": "stdio bridge",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent claude-desktop --url {} --apply", base),
            "config_snippet": serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "brain": {
                        "command": "node",
                        "args": ["/ABSOLUTE/PATH/TO/brain/scripts/brain-mcp-stdio.mjs"],
                        "env": { "BRAIN_URL": base, "BRAIN_API_KEY": "YOUR_API_KEY" }
                    }
                }
            })).unwrap_or_default(),
            "instructions": agent_loop_instructions("claude-desktop")
        },
        {
            "id": "chatgpt",
            "name": "ChatGPT",
            "transport": "remote-https + OAuth 2.1",
            "mcp_url": remote_mcp_url,
            "remote_url": remote_mcp_url,
            "oauth_info": format!("{}/.well-known/oauth-authorization-server", remote_base),
            "cli_command": format!("./scripts/connect-agent.sh --agent chatgpt --url {}", remote_base),
            "config_snippet": format!("Connector URL: {}\nOAuth Discovery: {}/.well-known/oauth-authorization-server\nAuth: OAuth 2.1 (PKCE S256) or Bearer API Key", remote_mcp_url, remote_base),
            "instructions": agent_loop_instructions("chatgpt")
        },
        {
            "id": "grok",
            "name": "Grok",
            "transport": "remote-https + OAuth 2.1",
            "mcp_url": remote_mcp_url,
            "remote_url": remote_mcp_url,
            "oauth_info": format!("{}/.well-known/oauth-protected-resource", remote_base),
            "cli_command": format!("./scripts/connect-agent.sh --agent grok --url {}", remote_base),
            "config_snippet": format!("Remote MCP Server URL: {}\nOAuth Discovery: {}/.well-known/oauth-protected-resource\nAuth: OAuth 2.1 (PKCE S256) or Bearer API Key", remote_mcp_url, remote_base),
            "instructions": agent_loop_instructions("grok")
        },
        {
            "id": "cursor",
            "name": "Cursor",
            "transport": "streamable-http",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent cursor --url {} --apply", base),
            "config_snippet": serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "brain": {
                        "url": mcp_url,
                        "headers": { "Authorization": "Bearer ${BRAIN_API_KEY}" }
                    }
                }
            })).unwrap_or_default(),
            "instructions": agent_loop_instructions("cursor")
        },
        {
            "id": "windsurf",
            "name": "Windsurf",
            "transport": "streamable-http",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent windsurf --url {} --apply", base),
            "config_snippet": serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "brain": {
                        "serverUrl": mcp_url,
                        "headers": { "Authorization": "Bearer ${BRAIN_API_KEY}" }
                    }
                }
            })).unwrap_or_default(),
            "instructions": agent_loop_instructions("windsurf")
        },
        {
            "id": "codex",
            "name": "Codex CLI",
            "transport": "streamable-http",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent codex --url {} --apply", base),
            "config_snippet": format!("[mcp_servers.brain]\nurl = \"{}\"\nbearer_token_env_var = \"BRAIN_API_KEY\"\n", mcp_url),
            "instructions": agent_loop_instructions("codex")
        },
        {
            "id": "gemini-cli",
            "name": "Gemini CLI",
            "transport": "streamable-http",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent gemini-cli --url {} --apply", base),
            "config_snippet": serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "brain": {
                        "httpUrl": mcp_url,
                        "headers": { "Authorization": "Bearer ${BRAIN_API_KEY}" }
                    }
                }
            })).unwrap_or_default(),
            "instructions": agent_loop_instructions("gemini-cli")
        }
    ]);

    Ok(Json(json!({
        "base_url": base,
        "mcp_url": mcp_url,
        "oauth_discovery_url": format!("{base}/.well-known/oauth-authorization-server"),
        "oauth_discovery": {
            "protected_resource": format!("{base}/.well-known/oauth-protected-resource"),
            "authorization_server": format!("{base}/.well-known/oauth-authorization-server")
        },
        "agents": agents
    })))
}
