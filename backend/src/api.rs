use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::NaiveDate;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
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

fn normalize_graph_category(raw: Option<&str>) -> String {
    match raw
        .map(|s| s.trim().to_lowercase())
        .as_deref()
    {
        Some("memory") => "memory".to_string(),
        Some("code") => "code".to_string(),
        _ => "all".to_string(),
    }
}

fn balance_graph_nodes(
    memory_nodes: Vec<GraphNodeDto>,
    code_nodes: Vec<GraphNodeDto>,
    limit: usize,
) -> Vec<GraphNodeDto> {
    if limit == 0 {
        return Vec::new();
    }
    let mem_target = (limit + 1) / 2;
    let code_target = limit / 2;

    let mut result = Vec::with_capacity(limit);
    let mut seen = HashSet::with_capacity(limit);

    let mut mem_iter = memory_nodes.into_iter();
    let mut code_iter = code_nodes.into_iter();
    let mut mem_rem = Vec::new();
    let mut code_rem = Vec::new();

    for n in mem_iter.by_ref() {
        if result.len() < mem_target {
            if seen.insert(n.id) {
                result.push(n);
            }
        } else {
            mem_rem.push(n);
        }
    }

    let mut code_taken = 0usize;
    for n in code_iter.by_ref() {
        if code_taken < code_target && result.len() < limit {
            if seen.insert(n.id) {
                result.push(n);
                code_taken += 1;
            }
        } else {
            code_rem.push(n);
        }
    }

    for n in mem_rem.into_iter().chain(code_rem.into_iter()) {
        if result.len() >= limit {
            break;
        }
        if seen.insert(n.id) {
            result.push(n);
        }
    }

    result
}

fn truncate_code_preview(content: &str, max_chars: usize) -> String {
    let mut end_idx = content.len();
    let mut count = 0usize;
    for (idx, _) in content.char_indices() {
        if count == max_chars {
            end_idx = idx;
            break;
        }
        count += 1;
    }
    if end_idx < content.len() {
        format!("{}\n...", &content[..end_idx])
    } else {
        content.to_string()
    }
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
    let category = normalize_graph_category(q.category.as_deref());
    let project_id_str = q.project_id.map(|id| id.to_string());
    let workspace_id_str = q.workspace_id.map(|id| id.to_string());
    let hops = q.hops.unwrap_or(1).clamp(1, 3);

    let has_memory_filter = from.is_some() || to.is_some() || agent.is_some() || topic.is_some();

    let nodes = if let Some(root_id) = q.root_id {
        sqlx::query_as::<_, GraphNodeDto>(
            r#"
            WITH RECURSIVE walk(node_id, depth, path) AS (
                SELECT $1::uuid AS node_id, 0 AS depth, ARRAY[$1::uuid] AS path
                UNION ALL
                SELECT next_step.next_id, w.depth + 1, array_append(w.path, next_step.next_id)
                FROM walk w
                JOIN LATERAL (
                    SELECT e.target_id AS next_id FROM graph_edges e WHERE e.source_id = w.node_id
                    UNION ALL
                    SELECT e.source_id AS next_id FROM graph_edges e WHERE e.target_id = w.node_id
                ) next_step ON true
                WHERE w.depth < $2
                  AND NOT (next_step.next_id = ANY(w.path))
            ),
            unique_nodes AS (
                SELECT node_id, MIN(depth) AS min_depth FROM walk GROUP BY node_id
            )
            SELECT gn.id, gn.name, gn.canonical_name, gn.node_type, gn.description, gn.properties,
                   gn.embedding_status, gn.mention_count, gn.first_seen, gn.last_seen
            FROM unique_nodes u
            JOIN graph_nodes gn ON gn.id = u.node_id
            WHERE (
                gn.id = $1
                OR (
                    (
                        $3::text = 'all'
                        OR ($3::text = 'memory' AND lower(gn.node_type) NOT IN ('code_file', 'code_symbol', 'workspace', 'project'))
                        OR ($3::text = 'code' AND lower(gn.node_type) IN ('code_file', 'code_symbol', 'workspace', 'project'))
                    )
                    AND ($4::text IS NULL OR gn.properties->>'project_id' = $4)
                    AND ($5::text IS NULL OR gn.properties->>'workspace_id' = $5)
                    AND ($6::text IS NULL OR lower(gn.node_type) = $6)
                    AND ($7::text IS NULL OR gn.name ILIKE $7 ESCAPE '\' OR gn.description ILIKE $7 ESCAPE '\')
                )
            )
            ORDER BY u.min_depth ASC, gn.mention_count DESC, gn.last_seen DESC
            LIMIT $8
            "#,
        )
        .bind(root_id)
        .bind(hops)
        .bind(&category)
        .bind(&project_id_str)
        .bind(&workspace_id_str)
        .bind(&node_type)
        .bind(&search)
        .bind(limit)
        .fetch_all(&state.pool)
        .await?
    } else if has_memory_filter {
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
              AND (
                  $8::text = 'all'
                  OR ($8::text = 'memory' AND lower(gn.node_type) NOT IN ('code_file', 'code_symbol', 'workspace', 'project'))
                  OR ($8::text = 'code' AND lower(gn.node_type) IN ('code_file', 'code_symbol', 'workspace', 'project'))
              )
              AND ($9::text IS NULL OR gn.properties->>'project_id' = $9)
              AND ($10::text IS NULL OR gn.properties->>'workspace_id' = $10)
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
        .bind(&category)
        .bind(&project_id_str)
        .bind(&workspace_id_str)
        .fetch_all(&state.pool)
        .await?
    } else if category == "all" && node_type.is_none() {
        let memory_nodes = sqlx::query_as::<_, GraphNodeDto>(
            r#"
            SELECT id, name, canonical_name, node_type, description, properties,
                   embedding_status, mention_count, first_seen, last_seen
            FROM graph_nodes
            WHERE lower(node_type) NOT IN ('code_file', 'code_symbol', 'workspace', 'project')
              AND ($1::text IS NULL OR properties->>'project_id' = $1)
              AND ($2::text IS NULL OR properties->>'workspace_id' = $2)
              AND ($3::text IS NULL OR name ILIKE $3 ESCAPE '\' OR description ILIKE $3 ESCAPE '\')
            ORDER BY mention_count DESC, last_seen DESC
            LIMIT $4
            "#,
        )
        .bind(&project_id_str)
        .bind(&workspace_id_str)
        .bind(&search)
        .bind(limit)
        .fetch_all(&state.pool)
        .await?;

        let code_nodes = sqlx::query_as::<_, GraphNodeDto>(
            r#"
            SELECT id, name, canonical_name, node_type, description, properties,
                   embedding_status, mention_count, first_seen, last_seen
            FROM graph_nodes
            WHERE lower(node_type) IN ('code_file', 'code_symbol', 'workspace', 'project')
              AND ($1::text IS NULL OR properties->>'project_id' = $1)
              AND ($2::text IS NULL OR properties->>'workspace_id' = $2)
              AND ($3::text IS NULL OR name ILIKE $3 ESCAPE '\' OR description ILIKE $3 ESCAPE '\')
            ORDER BY mention_count DESC, last_seen DESC
            LIMIT $4
            "#,
        )
        .bind(&project_id_str)
        .bind(&workspace_id_str)
        .bind(&search)
        .bind(limit)
        .fetch_all(&state.pool)
        .await?;

        balance_graph_nodes(memory_nodes, code_nodes, limit as usize)
    } else {
        sqlx::query_as::<_, GraphNodeDto>(
            r#"
            SELECT id, name, canonical_name, node_type, description, properties,
                   embedding_status, mention_count, first_seen, last_seen
            FROM graph_nodes
            WHERE ($1::text IS NULL OR lower(node_type) = $1)
              AND ($2::text IS NULL OR name ILIKE $2 ESCAPE '\' OR description ILIKE $2 ESCAPE '\')
              AND (
                  $4::text = 'all'
                  OR ($4::text = 'memory' AND lower(node_type) NOT IN ('code_file', 'code_symbol', 'workspace', 'project'))
                  OR ($4::text = 'code' AND lower(node_type) IN ('code_file', 'code_symbol', 'workspace', 'project'))
              )
              AND ($5::text IS NULL OR properties->>'project_id' = $5)
              AND ($6::text IS NULL OR properties->>'workspace_id' = $6)
            ORDER BY mention_count DESC, last_seen DESC
            LIMIT $3
            "#,
        )
        .bind(&node_type)
        .bind(&search)
        .bind(limit)
        .bind(&category)
        .bind(&project_id_str)
        .bind(&workspace_id_str)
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
            LIMIT 1500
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

#[derive(sqlx::FromRow)]
struct CodeFilePreviewRow {
    id: Uuid,
    workspace_id: Uuid,
    file_path: String,
    language: String,
    line_count: i32,
    content: String,
}

pub async fn get_graph_node_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<GraphNodeDetailResponse>> {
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
               m.tags, m.metadata, m.memory_type, m.source_connector_id, m.external_id,
               m.project_id, m.workspace_id, m.embedding_status, m.embedding_error,
               m.created_at, m.updated_at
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

    let direct_symbols = sqlx::query_as::<_, CodeSymbolDto>(
        r#"
        SELECT id, workspace_id, project_id, file_id, file_path, symbol_name, qualified_name,
               symbol_kind, language, signature, start_line, end_line, exported, parent_symbol,
               graph_node_id, metadata, updated_at
        FROM code_symbols
        WHERE graph_node_id = $1
        ORDER BY start_line ASC
        LIMIT 50
        "#,
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;

    let prop_file_id = node
        .properties
        .get("file_id")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok());

    let direct_file_id: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM workspace_files WHERE graph_node_id = $1 AND is_deleted = false LIMIT 1",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?;

    let resolved_file_id = direct_file_id
        .or_else(|| direct_symbols.first().map(|s| s.file_id))
        .or(prop_file_id);

    let code_file = if let Some(file_id) = resolved_file_id {
        sqlx::query_as::<_, CodeFilePreviewRow>(
            r#"
            SELECT wf.id, wf.workspace_id, wf.file_path, wf.language, wf.line_count, cb.content
            FROM workspace_files wf
            JOIN code_blobs cb ON cb.hash = wf.blob_hash
            WHERE wf.id = $1 AND wf.is_deleted = false
            LIMIT 1
            "#,
        )
        .bind(file_id)
        .fetch_optional(&state.pool)
        .await?
        .map(|row| CodeFilePreview {
            id: row.id,
            workspace_id: row.workspace_id,
            file_path: row.file_path,
            language: row.language,
            line_count: row.line_count,
            content_preview: truncate_code_preview(&row.content, 4000),
        })
    } else {
        None
    };

    let code_symbols = if !direct_symbols.is_empty() {
        direct_symbols
    } else if let Some(file_id) = resolved_file_id {
        sqlx::query_as::<_, CodeSymbolDto>(
            r#"
            SELECT id, workspace_id, project_id, file_id, file_path, symbol_name, qualified_name,
                   symbol_kind, language, signature, start_line, end_line, exported, parent_symbol,
                   graph_node_id, metadata, updated_at
            FROM code_symbols
            WHERE file_id = $1
            ORDER BY start_line ASC
            LIMIT 100
            "#,
        )
        .bind(file_id)
        .fetch_all(&state.pool)
        .await?
    } else {
        vec![]
    };

    Ok(Json(GraphNodeDetailResponse {
        node,
        neighbors,
        edges,
        evidence_memories,
        code_file,
        code_symbols,
    }))
}

#[derive(Debug, Deserialize)]
pub struct TimelineQuery {
    pub from: Option<String>,
    pub to: Option<String>,
    pub agent: Option<String>,
    pub topic: Option<String>,
    pub memory_type: Option<String>,
    #[serde(default)]
    pub include_private: bool,
    pub limit: Option<i64>,
}

async fn build_timeline_with_memory_type(
    state: &AppState,
    date_from: Option<&str>,
    date_to: Option<&str>,
    agent: Option<&str>,
    topic: Option<&str>,
    memory_type: &str,
    include_private: bool,
    limit: i64,
) -> AppResult<Value> {
    let from = parse_date_opt(date_from);
    let to = parse_date_opt(date_to);
    let agent_f = agent
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let topic_f = topic.filter(|s| !s.trim().is_empty()).map(slugify);

    #[derive(sqlx::FromRow)]
    struct HeatRow {
        date_bucket: NaiveDate,
        count: i64,
        agents: Vec<String>,
    }

    let heat_rows = sqlx::query_as::<_, HeatRow>(
        r#"
        SELECT m.date_bucket,
               COUNT(*)::bigint AS count,
               ARRAY_AGG(DISTINCT m.source_agent) AS agents
        FROM memories m
        LEFT JOIN topics t ON t.id = m.topic_id
        WHERE ($5::bool OR NOT m.is_private)
          AND ($1::date IS NULL OR m.date_bucket >= $1)
          AND ($2::date IS NULL OR m.date_bucket <= $2)
          AND ($3::text IS NULL OR lower(m.source_agent) = $3)
          AND ($4::text IS NULL OR t.slug = $4)
          AND m.memory_type = $6
        GROUP BY m.date_bucket
        ORDER BY m.date_bucket DESC
        LIMIT 365
        "#,
    )
    .bind(from)
    .bind(to)
    .bind(&agent_f)
    .bind(&topic_f)
    .bind(include_private)
    .bind(memory_type)
    .fetch_all(&state.pool)
    .await?;

    let threads = sqlx::query_as::<_, ThreadListItem>(
        r#"
        SELECT th.id, th.topic_id,
               t.name AS topic_name, t.slug AS topic_slug, t.color AS topic_color,
               th.title, th.date_bucket, th.summary, th.current_goal,
               th.key_decisions, th.open_next_steps, th.active_agents, th.last_agent,
               th.is_private,
               (SELECT COUNT(*)::bigint FROM memories m WHERE m.thread_id = th.id AND m.memory_type = $7 AND ($6::bool OR NOT m.is_private)) AS memory_count,
               th.metadata, th.created_at, th.updated_at
        FROM threads th
        LEFT JOIN topics t ON t.id = th.topic_id
        WHERE ($6::bool OR NOT th.is_private)
          AND ($1::date IS NULL OR th.date_bucket >= $1)
          AND ($2::date IS NULL OR th.date_bucket <= $2)
          AND ($3::text IS NULL OR $3 = ANY(th.active_agents) OR lower(th.last_agent) = $3)
          AND ($4::text IS NULL OR t.slug = $4)
          AND EXISTS (
              SELECT 1 FROM memories m
              WHERE m.thread_id = th.id
                AND m.memory_type = $7
                AND ($6::bool OR NOT m.is_private)
          )
        ORDER BY th.date_bucket DESC, th.updated_at DESC
        LIMIT $5
        "#,
    )
    .bind(from)
    .bind(to)
    .bind(&agent_f)
    .bind(&topic_f)
    .bind(limit.clamp(1, 500))
    .bind(include_private)
    .bind(memory_type)
    .fetch_all(&state.pool)
    .await?;

    let mut by_day: HashMap<NaiveDate, Vec<ThreadListItem>> = HashMap::new();
    for th in threads {
        by_day.entry(th.date_bucket).or_default().push(th);
    }

    let mut day_keys: Vec<NaiveDate> = by_day.keys().copied().collect();
    day_keys.sort_by(|a, b| b.cmp(a));

    let days: Vec<Value> = day_keys
        .into_iter()
        .map(|d| {
            let day_threads = by_day.remove(&d).unwrap_or_default();
            let mut agents_set: Vec<String> = Vec::new();
            let mut topics_map: HashMap<String, Value> = HashMap::new();
            let mut mem_count = 0i64;

            for th in &day_threads {
                mem_count += th.memory_count;
                for a in &th.active_agents {
                    if !agents_set.contains(a) {
                        agents_set.push(a.clone());
                    }
                }
                if let Some(ref slug) = th.topic_slug {
                    topics_map.entry(slug.clone()).or_insert_with(|| {
                        json!({
                            "id": th.topic_id,
                            "slug": slug,
                            "name": th.topic_name.clone().unwrap_or_else(|| slug.clone()),
                            "color": th.topic_color.clone().unwrap_or_else(|| "#6366f1".into())
                        })
                    });
                }
            }

            let topics_list: Vec<Value> = topics_map.into_values().collect();
            json!({
                "date": d.to_string(),
                "memory_count": mem_count,
                "thread_count": day_threads.len(),
                "agents": agents_set,
                "topics": topics_list,
                "threads": day_threads
            })
        })
        .collect();

    let heatmap: Vec<Value> = heat_rows
        .into_iter()
        .map(|h| {
            json!({
                "date": h.date_bucket.to_string(),
                "count": h.count,
                "agents": h.agents
            })
        })
        .collect();

    Ok(json!({
        "heatmap": heatmap,
        "days": days
    }))
}

pub async fn get_timeline_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<TimelineQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let memory_type = q
        .memory_type
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    let val = if let Some(ref mt) = memory_type {
        build_timeline_with_memory_type(
            &state,
            q.from.as_deref(),
            q.to.as_deref(),
            q.agent.as_deref(),
            q.topic.as_deref(),
            mt,
            q.include_private,
            q.limit.unwrap_or(200),
        )
        .await?
    } else {
        build_timeline(
            &state,
            q.from.as_deref(),
            q.to.as_deref(),
            q.agent.as_deref(),
            q.topic.as_deref(),
            q.include_private,
            q.limit.unwrap_or(200),
        )
        .await?
    };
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
    pub memory_type: Option<String>,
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
    let memory_type = q
        .memory_type
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let limit = q.limit.unwrap_or(100).clamp(1, 500);

    let threads = sqlx::query_as::<_, ThreadListItem>(
        r#"
        SELECT th.id, th.topic_id,
               t.name AS topic_name, t.slug AS topic_slug, t.color AS topic_color,
               th.title, th.date_bucket, th.summary, th.current_goal,
               th.key_decisions, th.open_next_steps, th.active_agents, th.last_agent,
               th.is_private,
               (SELECT COUNT(*)::bigint FROM memories m WHERE m.thread_id = th.id AND ($7::text IS NULL OR m.memory_type = $7)) AS memory_count,
               th.metadata, th.created_at, th.updated_at
        FROM threads th
        LEFT JOIN topics t ON t.id = th.topic_id
        WHERE ($1::bool OR NOT th.is_private)
          AND ($2::date IS NULL OR th.date_bucket = $2)
          AND ($3::text IS NULL OR t.slug = $3 OR lower(t.name) = $3)
          AND ($4::text IS NULL OR $4 = ANY(th.active_agents) OR lower(th.last_agent) = $4)
          AND ($5::text IS NULL OR th.title ILIKE $5 ESCAPE '\' OR th.summary ILIKE $5 ESCAPE '\' OR th.current_goal ILIKE $5 ESCAPE '\')
          AND ($7::text IS NULL OR EXISTS (
              SELECT 1 FROM memories m2
              WHERE m2.thread_id = th.id
                AND m2.memory_type = $7
                AND ($1::bool OR NOT m2.is_private)
          ))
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
    .bind(&memory_type)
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
               memory_type, source_connector_id, external_id, project_id, workspace_id,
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
               memory_type, source_connector_id, external_id, project_id, workspace_id,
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
                  memory_type, source_connector_id, external_id, project_id, workspace_id,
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

pub async fn dashboard_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<DashboardResponse>> {
    require_auth(&state, &headers).await?;

    let total_memories: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM memories WHERE NOT is_private")
            .fetch_one(&state.pool)
            .await?;

    let memories_last_7d: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM memories WHERE NOT is_private AND created_at >= now() - interval '7 days'",
    )
    .fetch_one(&state.pool)
    .await?;

    let active_threads_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM threads WHERE NOT is_private")
            .fetch_one(&state.pool)
            .await?;

    let active_goals = sqlx::query_as::<_, DashboardGoalItem>(
        r#"
        SELECT th.id AS thread_id,
               th.title,
               th.current_goal,
               th.last_agent,
               t.name AS topic_name,
               th.updated_at
        FROM threads th
        LEFT JOIN topics t ON t.id = th.topic_id
        WHERE NOT th.is_private
          AND length(btrim(th.current_goal)) > 0
        ORDER BY th.updated_at DESC
        LIMIT 6
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    #[derive(sqlx::FromRow)]
    struct ThreadHandoffRow {
        id: Uuid,
        title: String,
        last_agent: String,
        key_decisions: Value,
        open_next_steps: Value,
        updated_at: chrono::DateTime<chrono::Utc>,
    }

    let handoff_rows = sqlx::query_as::<_, ThreadHandoffRow>(
        r#"
        SELECT id, title, last_agent, key_decisions, open_next_steps, updated_at
        FROM threads
        WHERE NOT is_private
        ORDER BY updated_at DESC
        LIMIT 30
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    let mut recent_decisions: Vec<DashboardDecisionItem> = Vec::new();
    let mut seen_decisions = std::collections::HashSet::new();
    for row in &handoff_rows {
        if let Some(arr) = row.key_decisions.as_array() {
            for item in arr {
                if let Some(txt) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if seen_decisions.insert(txt.to_lowercase()) {
                        recent_decisions.push(DashboardDecisionItem {
                            text: txt.to_string(),
                            thread_id: row.id,
                            thread_title: row.title.clone(),
                            updated_at: row.updated_at,
                        });
                        if recent_decisions.len() >= 8 {
                            break;
                        }
                    }
                }
            }
        }
        if recent_decisions.len() >= 8 {
            break;
        }
    }

    let mut open_action_items: Vec<DashboardActionItem> = Vec::new();
    let mut seen_actions = std::collections::HashSet::new();
    for row in &handoff_rows {
        if let Some(arr) = row.open_next_steps.as_array() {
            let kind = if row.last_agent == "plaud" {
                "plaud"
            } else if row.last_agent.contains("email") {
                "email"
            } else {
                "thread"
            };
            for item in arr {
                if let Some(txt) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    if seen_actions.insert(txt.to_lowercase()) {
                        open_action_items.push(DashboardActionItem {
                            text: txt.to_string(),
                            thread_id: Some(row.id),
                            source_title: row.title.clone(),
                            source_kind: kind.to_string(),
                        });
                        if open_action_items.len() >= 10 {
                            break;
                        }
                    }
                }
            }
        }
        if open_action_items.len() >= 10 {
            break;
        }
    }

    if open_action_items.len() < 10 {
        #[derive(sqlx::FromRow)]
        struct TypedActionRow {
            thread_id: Uuid,
            source_title: String,
            memory_type: String,
            metadata: Value,
        }
        let typed_rows = sqlx::query_as::<_, TypedActionRow>(
            r#"
            SELECT m.thread_id,
                   COALESCE(th.title, NULLIF(m.summary, ''), 'Note') AS source_title,
                   m.memory_type,
                   m.metadata
            FROM memories m
            LEFT JOIN threads th ON th.id = m.thread_id
            WHERE NOT m.is_private
              AND m.memory_type IN ('plaud', 'email')
            ORDER BY m.created_at DESC
            LIMIT 25
            "#,
        )
        .fetch_all(&state.pool)
        .await?;

        for tr in typed_rows {
            if let Some(arr) = tr
                .metadata
                .get("action_items")
                .and_then(|v| v.as_array())
            {
                for item in arr {
                    if let Some(txt) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        if seen_actions.insert(txt.to_lowercase()) {
                            open_action_items.push(DashboardActionItem {
                                text: txt.to_string(),
                                thread_id: Some(tr.thread_id),
                                source_title: tr.source_title.clone(),
                                source_kind: tr.memory_type.clone(),
                            });
                            if open_action_items.len() >= 10 {
                                break;
                            }
                        }
                    }
                }
            }
            if open_action_items.len() >= 10 {
                break;
            }
        }
    }

    let memory_types = sqlx::query_as::<_, MemoryTypeCount>(
        r#"
        SELECT COALESCE(NULLIF(btrim(memory_type), ''), 'conversation') AS memory_type,
               COUNT(*)::bigint AS count
        FROM memories
        WHERE NOT is_private
        GROUP BY 1
        ORDER BY count DESC, memory_type ASC
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    let headline = if total_memories == 0 {
        "Welcome to Brain — connect an AI agent, sync a workspace, or link Microsoft 365 Email to start building your neural memory.".to_string()
    } else {
        format!(
            "{} memories across {} active threads ({} captured in the last 7 days) — {} active goals and {} open action items.",
            total_memories,
            active_threads_count,
            memories_last_7d,
            active_goals.len(),
            open_action_items.len()
        )
    };

    let continue_threads = sqlx::query_as::<_, ThreadListItem>(
        r#"
        SELECT th.id, th.topic_id,
               t.name AS topic_name, t.slug AS topic_slug, t.color AS topic_color,
               th.title, th.date_bucket, th.summary, th.current_goal,
               th.key_decisions, th.open_next_steps, th.active_agents, th.last_agent,
               th.is_private,
               (SELECT COUNT(*)::bigint FROM memories m WHERE m.thread_id = th.id AND NOT m.is_private) AS memory_count,
               th.metadata, th.created_at, th.updated_at
        FROM threads th
        LEFT JOIN topics t ON t.id = th.topic_id
        WHERE NOT th.is_private
        ORDER BY th.updated_at DESC
        LIMIT 6
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    let projects = sqlx::query_as::<_, ProjectWithStats>(
        r#"
        SELECT p.id, p.slug, p.name, p.description, p.repo_url, p.default_branch, p.metadata,
               (SELECT COUNT(*)::bigint FROM workspaces w WHERE w.project_id = p.id) AS workspace_count,
               (SELECT COUNT(*)::bigint FROM workspace_files wf WHERE wf.project_id = p.id AND NOT wf.is_deleted) AS file_count,
               (SELECT COUNT(*)::bigint FROM code_symbols cs WHERE cs.project_id = p.id) AS symbol_count,
               p.created_at, p.updated_at
        FROM projects p
        ORDER BY p.updated_at DESC
        LIMIT 6
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    let recent_workspaces = sqlx::query_as::<_, WorkspaceWithProject>(
        r#"
        SELECT w.id, w.project_id, p.name AS project_name, p.slug AS project_slug,
               w.name, w.machine_name, w.local_path, w.branch, w.base_commit,
               w.last_snapshot_id,
               (SELECT COUNT(*)::bigint FROM workspace_files wf WHERE wf.workspace_id = w.id AND NOT wf.is_deleted) AS file_count,
               (SELECT COUNT(*)::bigint FROM code_symbols cs WHERE cs.workspace_id = w.id) AS symbol_count,
               w.metadata, w.created_at, w.updated_at
        FROM workspaces w
        JOIN projects p ON p.id = w.project_id
        ORDER BY w.updated_at DESC
        LIMIT 6
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    let workflows_count: i64 = sqlx::query_scalar("SELECT COUNT(*)::bigint FROM workflows")
        .fetch_one(&state.pool)
        .await?;

    let upcoming_schedules = sqlx::query_as::<_, ScheduledTask>(
        r#"
        SELECT *
        FROM scheduled_tasks
        WHERE enabled = true
        ORDER BY COALESCE(next_run_at, updated_at) ASC
        LIMIT 6
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    let recent_runs = sqlx::query_as::<_, TaskRun>(
        r#"
        SELECT *
        FROM task_runs
        ORDER BY created_at DESC
        LIMIT 6
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    let raw_connectors = sqlx::query_as::<_, IngestionConnector>(
        r#"
        SELECT id, name, connector_type, topic_slug, config, enabled,
               last_sync_at, last_status, last_error, items_ingested,
               created_at, updated_at
        FROM ingestion_connectors
        ORDER BY created_at DESC
        "#,
    )
    .fetch_all(&state.pool)
    .await?;
    let connectors: Vec<IngestionConnector> = raw_connectors
        .into_iter()
        .map(crate::connectors::redact_connector)
        .collect();

    let recent_activity = sqlx::query_as::<_, ActivityEvent>(
        r#"
        SELECT id, event_type, agent, summary, payload, created_at
        FROM activity_events
        ORDER BY id DESC
        LIMIT 10
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(DashboardResponse {
        digest: DashboardDigest {
            headline,
            total_memories,
            memories_last_7d,
            active_threads_count,
            active_goals,
            recent_decisions,
            open_action_items,
            memory_types,
        },
        continue_threads,
        projects,
        recent_workspaces,
        workflows_count,
        upcoming_schedules,
        recent_runs,
        connectors,
        recent_activity,
    }))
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
            "name": "Antigravity (App & agy CLI)",
            "transport": "streamable-http / stdio",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent antigravity --install-cli --url {} --apply", base),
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
            "cli_command": format!("./scripts/connect-agent.sh --agent claude-code --install-cli --url {} --apply", base),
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
            "name": "Grok (CLI + Web)",
            "transport": "streamable-http / remote-https + OAuth 2.1",
            "mcp_url": remote_mcp_url,
            "remote_url": remote_mcp_url,
            "oauth_info": format!("{}/.well-known/oauth-protected-resource", remote_base),
            "cli_command": format!("./scripts/connect-agent.sh --agent grok --install-cli --url {} --apply", base),
            "config_snippet": format!("[mcp_servers.brain]\nurl = \"{}\"\n\n# Remote Web / xAI API:\n# MCP URL: {}\n# OAuth Discovery: {}/.well-known/oauth-protected-resource", mcp_url, remote_mcp_url, remote_base),
            "instructions": agent_loop_instructions("grok")
        },
        {
            "id": "cursor",
            "name": "Cursor (IDE & cursor-agent CLI)",
            "transport": "streamable-http",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent cursor --install-cli --url {} --apply", base),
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
            "id": "opencode",
            "name": "OpenCode CLI",
            "transport": "streamable-http / stdio",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent opencode --install-cli --url {} --apply", base),
            "config_snippet": serde_json::to_string_pretty(&json!({
                "$schema": "https://opencode.ai/config.json",
                "mcp": {
                    "servers": {
                        "brain": {
                            "type": "remote",
                            "url": mcp_url,
                            "headers": { "Authorization": "Bearer ${BRAIN_API_KEY}" }
                        }
                    }
                }
            })).unwrap_or_default(),
            "instructions": agent_loop_instructions("opencode")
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
            "cli_command": format!("./scripts/connect-agent.sh --agent codex --install-cli --url {} --apply", base),
            "config_snippet": format!("[mcp_servers.brain]\nurl = \"{}\"\nbearer_token_env_var = \"BRAIN_API_KEY\"\n", mcp_url),
            "instructions": agent_loop_instructions("codex")
        },
        {
            "id": "gemini-cli",
            "name": "Gemini CLI",
            "transport": "streamable-http",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent gemini-cli --install-cli --url {} --apply", base),
            "config_snippet": serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "brain": {
                        "httpUrl": mcp_url,
                        "headers": { "Authorization": "Bearer ${BRAIN_API_KEY}" }
                    }
                }
            })).unwrap_or_default(),
            "instructions": agent_loop_instructions("gemini-cli")
        },
        {
            "id": "copilot",
            "name": "GitHub Copilot CLI",
            "transport": "streamable-http / stdio",
            "mcp_url": mcp_url,
            "cli_command": format!("./scripts/connect-agent.sh --agent copilot --install-cli --url {} --apply", base),
            "config_snippet": serde_json::to_string_pretty(&json!({
                "mcpServers": {
                    "brain": {
                        "type": "http",
                        "url": mcp_url,
                        "tools": ["*"],
                        "headers": { "Authorization": "Bearer ${BRAIN_API_KEY}" }
                    }
                }
            })).unwrap_or_default(),
            "instructions": agent_loop_instructions("copilot")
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

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    fn dummy_node(name: &str, node_type: &str) -> GraphNodeDto {
        let now = Utc::now();
        GraphNodeDto {
            id: Uuid::new_v4(),
            name: name.to_string(),
            canonical_name: name.to_lowercase(),
            node_type: node_type.to_string(),
            description: String::new(),
            properties: json!({}),
            embedding_status: "ready".to_string(),
            mention_count: 1,
            first_seen: now,
            last_seen: now,
        }
    }

    #[test]
    fn test_balance_graph_nodes_prevents_code_crowding() {
        let mems: Vec<GraphNodeDto> = (0..8).map(|i| dummy_node(&format!("m{i}"), "entity")).collect();
        let codes: Vec<GraphNodeDto> = (0..12).map(|i| dummy_node(&format!("c{i}"), "code_symbol")).collect();

        let balanced = balance_graph_nodes(mems, codes, 10);
        assert_eq!(balanced.len(), 10);
        let mem_count = balanced.iter().filter(|n| n.node_type == "entity").count();
        let code_count = balanced.iter().filter(|n| n.node_type == "code_symbol").count();
        assert_eq!(mem_count, 5);
        assert_eq!(code_count, 5);
    }

    #[test]
    fn test_balance_graph_nodes_backfills_when_one_side_smaller() {
        let mems: Vec<GraphNodeDto> = (0..2).map(|i| dummy_node(&format!("m{i}"), "topic")).collect();
        let codes: Vec<GraphNodeDto> = (0..12).map(|i| dummy_node(&format!("c{i}"), "code_file")).collect();

        let balanced = balance_graph_nodes(mems, codes, 10);
        assert_eq!(balanced.len(), 10);
        let mem_count = balanced.iter().filter(|n| n.node_type == "topic").count();
        let code_count = balanced.iter().filter(|n| n.node_type == "code_file").count();
        assert_eq!(mem_count, 2);
        assert_eq!(code_count, 8);
    }

    #[test]
    fn test_truncate_code_preview_utf8_safe() {
        let text = "fn main() { println!(\"héllo 世界\"); }";
        let preview = truncate_code_preview(text, 24);
        assert!(preview.ends_with("\n..."));
        assert!(preview.starts_with("fn main()"));
        assert_eq!(truncate_code_preview("short", 100), "short");
    }
}
