use axum::{
    extract::{Query, State},
    http::{header, HeaderMap},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Instant;
use uuid::Uuid;

use crate::{
    auth::{require_admin, require_auth},
    core::{canonicalize, estimate_tokens, upsert_graph_items, upsert_topic_tx},
    error::{AppError, AppResult},
    models::*,
    ws::record_and_broadcast,
    AppState,
};

#[derive(Debug, Deserialize)]
pub struct ImportRequest {
    pub format: String,
    pub data: Value,
    pub default_topic: Option<String>,
    pub source_agent: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ImportResponse {
    pub threads_created: usize,
    pub memories_created: usize,
    pub nodes_created: usize,
    pub edges_created: usize,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryEntityRow {
    pub memory_id: Uuid,
    pub node_id: Uuid,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrainSnapshot {
    #[serde(default)]
    pub attachments: Vec<crate::attachments::BackupFile>,
    #[serde(default)]
    pub format: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default = "Utc::now")]
    pub exported_at: DateTime<Utc>,
    #[serde(default)]
    pub topics: Vec<Topic>,
    #[serde(default)]
    pub threads: Vec<Thread>,
    #[serde(default)]
    pub memories: Vec<SnapshotMemory>,
    #[serde(default)]
    pub graph_nodes: Vec<SnapshotNode>,
    #[serde(default)]
    pub graph_edges: Vec<GraphEdgeDto>,
    #[serde(default)]
    pub memory_entities: Vec<MemoryEntityRow>,
}

fn default_version() -> String {
    "1.0".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotMemory {
    pub id: Uuid,
    pub thread_id: Uuid,
    pub topic_id: Option<Uuid>,
    pub date_bucket: NaiveDate,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default = "default_unknown")]
    pub source_agent: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub turn_index: i32,
    #[serde(default)]
    pub token_count: i32,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub is_private: bool,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default = "default_obj")]
    pub metadata: Value,
    #[serde(default = "default_memory_type")]
    pub memory_type: String,
    #[serde(default)]
    pub source_connector_id: Option<Uuid>,
    #[serde(default)]
    pub external_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    #[serde(default)]
    pub workspace_id: Option<Uuid>,
    #[serde(default = "Utc::now")]
    pub created_at: DateTime<Utc>,
    #[serde(default = "Utc::now")]
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SnapshotNode {
    pub id: Uuid,
    pub name: String,
    pub canonical_name: String,
    pub node_type: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_obj")]
    pub properties: Value,
    #[serde(default = "default_one")]
    pub mention_count: i32,
    #[serde(default = "Utc::now")]
    pub first_seen: DateTime<Utc>,
    #[serde(default = "Utc::now")]
    pub last_seen: DateTime<Utc>,
}

fn default_unknown() -> String {
    "unknown".to_string()
}
fn default_obj() -> Value {
    json!({})
}
fn default_one() -> i32 {
    1
}

fn normalize_agent_name(raw: Option<&str>, fallback: &str) -> String {
    let val = raw
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    val.unwrap_or_else(|| fallback.to_lowercase())
}

fn parse_and_validate_snapshot(val: Value) -> AppResult<BrainSnapshot> {
    let Some(obj) = val.as_object() else {
        return Err(AppError::BadRequest(
            "Brain backup snapshot must be a JSON object".into(),
        ));
    };
    let has_known_key = ["topics", "threads", "memories", "graph_nodes", "graph_edges"]
        .iter()
        .any(|k| obj.contains_key(*k));
    if !has_known_key {
        return Err(AppError::BadRequest(
            "Invalid or empty Brain snapshot: expected topics, threads, memories, or graph_nodes"
                .into(),
        ));
    }
    let snap: BrainSnapshot = serde_json::from_value(val)
        .map_err(|e| AppError::BadRequest(format!("Invalid Brain backup snapshot: {e}")))?;
    if !snap.format.is_empty() && snap.format != "brain_json" {
        return Err(AppError::BadRequest(format!(
            "Unsupported snapshot format '{}', expected 'brain_json'",
            snap.format
        )));
    }
    Ok(snap)
}

pub async fn import_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<ImportRequest>,
) -> AppResult<Json<ImportResponse>> {
    require_auth(&state, &headers).await?;
    let start = Instant::now();
    let format = req.format.trim().to_lowercase();

    let (threads_created, memories_created, nodes_created, edges_created) = match format.as_str() {
        "brain_json" | "brain" | "json" => {
            let parsed_val = match req.data {
                Value::String(s) => serde_json::from_str::<Value>(&s)
                    .map_err(|e| AppError::BadRequest(format!("Invalid JSON string: {e}")))?,
                other => other,
            };
            let snap = parse_and_validate_snapshot(parsed_val)?;
            restore_snapshot(&state, snap).await?
        }
        "chatgpt" => {
            let parsed_val = match req.data {
                Value::String(s) => serde_json::from_str::<Value>(&s)
                    .map_err(|e| AppError::BadRequest(format!("Invalid ChatGPT JSON: {e}")))?,
                other => other,
            };
            let agent = normalize_agent_name(req.source_agent.as_deref(), "chatgpt");
            import_chatgpt(&state, parsed_val, req.default_topic.as_deref(), &agent).await?
        }
        "claude" => {
            let parsed_val = match req.data {
                Value::String(s) => serde_json::from_str::<Value>(&s)
                    .map_err(|e| AppError::BadRequest(format!("Invalid Claude JSON: {e}")))?,
                other => other,
            };
            let agent = normalize_agent_name(req.source_agent.as_deref(), "claude");
            import_generic_conversations(&state, parsed_val, req.default_topic.as_deref(), &agent)
                .await?
        }
        "grok" => {
            let parsed_val = match req.data {
                Value::String(s) => serde_json::from_str::<Value>(&s)
                    .map_err(|e| AppError::BadRequest(format!("Invalid Grok JSON: {e}")))?,
                other => other,
            };
            let agent = normalize_agent_name(req.source_agent.as_deref(), "grok");
            import_generic_conversations(&state, parsed_val, req.default_topic.as_deref(), &agent)
                .await?
        }
        "markdown" | "md" => {
            let text = match req.data {
                Value::String(s) => s,
                other => other.to_string(),
            };
            let agent = normalize_agent_name(req.source_agent.as_deref(), "markdown");
            import_markdown(
                &state,
                &text,
                req.default_topic.as_deref().unwrap_or("imported-notes"),
                &agent,
            )
            .await?
        }
        "mbox" | "eml" => {
            let (content, messages) = match req.data {
                Value::String(s) => (Some(s), None),
                Value::Array(arr) => (None, Some(arr)),
                Value::Object(mut obj) => {
                    let c = obj.remove("content").and_then(|v| v.as_str().map(String::from));
                    let m = obj.remove("messages").and_then(|v| v.as_array().cloned());
                    if c.is_some() || m.is_some() {
                        (c, m)
                    } else {
                        (None, Some(vec![Value::Object(obj)]))
                    }
                }
                other => (Some(other.to_string()), None),
            };
            let res = crate::connectors::ingest_email_payload(
                &state,
                IngestEmailRequest {
                    format: Some(format.clone()),
                    content,
                    messages,
                    topic: req.default_topic.clone(),
                    connector_id: None,
                    project_id: None,
                    workspace_id: None,
                },
            )
            .await?;
            (
                res.memories_created,
                res.memories_created,
                res.nodes_created,
                res.edges_created,
            )
        }
        "plaud" => {
            let parsed_val = match req.data {
                Value::String(s) => serde_json::from_str::<Value>(&s)
                    .map_err(|e| AppError::BadRequest(format!("Invalid Plaud JSON: {e}")))?,
                other => other,
            };
            let (recordings, recording) = match parsed_val {
                Value::Array(arr) => (Some(arr), None),
                Value::Object(mut obj) => {
                    if let Some(arr) = obj.remove("recordings").and_then(|v| v.as_array().cloned()) {
                        (Some(arr), None)
                    } else if let Some(rec) = obj.remove("recording") {
                        (None, Some(rec))
                    } else {
                        (None, Some(Value::Object(obj)))
                    }
                }
                _ => {
                    return Err(AppError::BadRequest(
                        "Expected Plaud JSON object or array of recordings".into(),
                    ));
                }
            };
            let res = crate::connectors::ingest_plaud_payload(
                &state,
                IngestPlaudRequest {
                    recordings,
                    recording,
                    topic: req.default_topic.clone(),
                    connector_id: None,
                    project_id: None,
                    workspace_id: None,
                },
            )
            .await?;
            (
                res.memories_created,
                res.memories_created,
                res.nodes_created,
                res.edges_created,
            )
        }
        "mcp_source" => {
            let parsed_val = match req.data {
                Value::String(s) => serde_json::from_str::<Value>(&s)
                    .map_err(|e| AppError::BadRequest(format!("Invalid MCP source JSON: {e}")))?,
                other => other,
            };
            let (source_name, items) = match parsed_val {
                Value::Array(arr) => (req.source_agent.clone(), Some(arr)),
                Value::Object(mut obj) => {
                    let src = obj
                        .remove("source_name")
                        .and_then(|v| v.as_str().map(String::from))
                        .or_else(|| req.source_agent.clone());
                    if let Some(arr) = obj.remove("items").and_then(|v| v.as_array().cloned()) {
                        (src, Some(arr))
                    } else {
                        (src, Some(vec![Value::Object(obj)]))
                    }
                }
                _ => {
                    return Err(AppError::BadRequest(
                        "Expected MCP source JSON object or array of items".into(),
                    ));
                }
            };
            let res = crate::connectors::ingest_mcp_payload(
                &state,
                IngestMcpRequest {
                    source_name,
                    mcp_url: None,
                    bearer_token: None,
                    fetch_live: false,
                    items,
                    topic: req.default_topic.clone(),
                    connector_id: None,
                    project_id: None,
                    workspace_id: None,
                },
            )
            .await?;
            (
                res.memories_created,
                res.memories_created,
                res.nodes_created,
                res.edges_created,
            )
        }
        other => {
            return Err(AppError::BadRequest(format!(
                "Unsupported import format: {other}"
            )));
        }
    };

    state.worker_notify.notify_one();

    let duration_ms = start.elapsed().as_millis() as u64;
    let event_agent = normalize_agent_name(req.source_agent.as_deref(), &format);
    record_and_broadcast(
        &state.pool,
        &state.ws,
        "import_completed",
        &event_agent,
        &format!(
            "Imported {} thread(s) and {} memory item(s) via {}",
            threads_created, memories_created, format
        ),
        json!({
            "format": format,
            "threads_created": threads_created,
            "memories_created": memories_created,
            "nodes_created": nodes_created,
            "edges_created": edges_created,
            "duration_ms": duration_ms
        }),
    )
    .await;

    Ok(Json(ImportResponse {
        threads_created,
        memories_created,
        nodes_created,
        edges_created,
        duration_ms,
    }))
}

pub async fn restore_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(val): Json<Value>,
) -> AppResult<Json<ImportResponse>> {
    require_admin(&state, &headers).await?;
    let start = Instant::now();
    let payload = if let Some(inner) = val.get("data") {
        match inner {
            Value::String(s) => serde_json::from_str::<Value>(s)
                .map_err(|e| AppError::BadRequest(format!("Invalid backup JSON string: {e}")))?,
            other => other.clone(),
        }
    } else {
        val
    };
    let snap = parse_and_validate_snapshot(payload)?;
    let (threads_created, memories_created, nodes_created, edges_created) =
        restore_snapshot(&state, snap).await?;

    state.worker_notify.notify_one();
    let duration_ms = start.elapsed().as_millis() as u64;

    record_and_broadcast(
        &state.pool,
        &state.ws,
        "restore_completed",
        "system",
        &format!(
            "Restored snapshot ({} threads, {} memories, {} nodes)",
            threads_created, memories_created, nodes_created
        ),
        json!({
            "threads_created": threads_created,
            "memories_created": memories_created,
            "nodes_created": nodes_created,
            "edges_created": edges_created,
            "duration_ms": duration_ms
        }),
    )
    .await;

    Ok(Json(ImportResponse {
        threads_created,
        memories_created,
        nodes_created,
        edges_created,
        duration_ms,
    }))
}

async fn restore_snapshot(
    state: &AppState,
    snap: BrainSnapshot,
) -> AppResult<(usize, usize, usize, usize)> {
    let mut tx = state.pool.begin().await?;
    let mut topic_id_map: HashMap<Uuid, Uuid> = HashMap::new();
    let mut node_id_map: HashMap<Uuid, Uuid> = HashMap::new();

    // 1. Topics: resolve dual-unique (id vs slug) cleanly
    for t in &snap.topics {
        let existing_by_slug: Option<Uuid> =
            sqlx::query_scalar("SELECT id FROM topics WHERE slug = $1")
                .bind(&t.slug)
                .fetch_optional(&mut *tx)
                .await?;
        let existing_by_id: Option<Uuid> =
            sqlx::query_scalar("SELECT id FROM topics WHERE id = $1")
                .bind(t.id)
                .fetch_optional(&mut *tx)
                .await?;

        let actual_id = if let Some(eid) = existing_by_slug {
            sqlx::query(
                "UPDATE topics SET name = $2, description = $3, color = $4, updated_at = $5 WHERE id = $1",
            )
            .bind(eid)
            .bind(&t.name)
            .bind(&t.description)
            .bind(&t.color)
            .bind(t.updated_at)
            .execute(&mut *tx)
            .await?;
            eid
        } else if let Some(eid) = existing_by_id {
            sqlx::query(
                "UPDATE topics SET slug = $2, name = $3, description = $4, color = $5, updated_at = $6 WHERE id = $1",
            )
            .bind(eid)
            .bind(&t.slug)
            .bind(&t.name)
            .bind(&t.description)
            .bind(&t.color)
            .bind(t.updated_at)
            .execute(&mut *tx)
            .await?;
            eid
        } else {
            sqlx::query_scalar(
                r#"
                INSERT INTO topics (id, slug, name, description, color, created_at, updated_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
                RETURNING id
                "#,
            )
            .bind(t.id)
            .bind(&t.slug)
            .bind(&t.name)
            .bind(&t.description)
            .bind(&t.color)
            .bind(t.created_at)
            .bind(t.updated_at)
            .fetch_one(&mut *tx)
            .await?
        };
        topic_id_map.insert(t.id, actual_id);
    }

    // 2. Threads
    let mut threads_count = 0usize;
    for th in &snap.threads {
        let mapped_topic = th
            .topic_id
            .map(|tid| *topic_id_map.get(&tid).unwrap_or(&tid));
        let norm_agents: Vec<String> = th
            .active_agents
            .iter()
            .map(|a| a.trim().to_lowercase())
            .collect();
        let norm_last = th.last_agent.trim().to_lowercase();
        sqlx::query(
            r#"
            INSERT INTO threads (
                id, topic_id, title, date_bucket, summary, current_goal,
                key_decisions, open_next_steps, active_agents, last_agent,
                is_private, metadata, created_at, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
            ON CONFLICT (id) DO UPDATE SET
                topic_id = EXCLUDED.topic_id,
                title = EXCLUDED.title,
                summary = EXCLUDED.summary,
                current_goal = EXCLUDED.current_goal,
                key_decisions = EXCLUDED.key_decisions,
                open_next_steps = EXCLUDED.open_next_steps,
                active_agents = EXCLUDED.active_agents,
                last_agent = EXCLUDED.last_agent,
                is_private = EXCLUDED.is_private,
                metadata = EXCLUDED.metadata,
                updated_at = EXCLUDED.updated_at
            "#,
        )
        .bind(th.id)
        .bind(mapped_topic)
        .bind(&th.title)
        .bind(th.date_bucket)
        .bind(&th.summary)
        .bind(&th.current_goal)
        .bind(&th.key_decisions)
        .bind(&th.open_next_steps)
        .bind(&norm_agents)
        .bind(&norm_last)
        .bind(th.is_private)
        .bind(&th.metadata)
        .bind(th.created_at)
        .bind(th.updated_at)
        .execute(&mut *tx)
        .await?;
        threads_count += 1;
    }

    // 3. Memories (reset embedding_status='pending', embedding=NULL if content/summary changed)
    let mut memories_count = 0usize;
    for m in &snap.memories {
        let mapped_topic = m
            .topic_id
            .map(|tid| *topic_id_map.get(&tid).unwrap_or(&tid));
        let tokens = if m.token_count > 0 {
            m.token_count
        } else {
            estimate_tokens(&m.content)
        };
        let norm_agent = m.source_agent.trim().to_lowercase();
        let mem_type = if m.memory_type.trim().is_empty() {
            "conversation".to_string()
        } else {
            m.memory_type.trim().to_lowercase()
        };
        sqlx::query(
            r#"
            INSERT INTO memories (
                id, thread_id, topic_id, date_bucket, role, content, summary,
                source_agent, model, turn_index, token_count, pinned, is_private,
                tags, metadata, memory_type, source_connector_id, external_id,
                project_id, workspace_id, embedding_status, created_at, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, 'pending', $21, $22)
            ON CONFLICT (id) DO UPDATE SET
                content = EXCLUDED.content,
                summary = EXCLUDED.summary,
                pinned = EXCLUDED.pinned,
                is_private = EXCLUDED.is_private,
                tags = EXCLUDED.tags,
                metadata = EXCLUDED.metadata,
                memory_type = EXCLUDED.memory_type,
                source_connector_id = COALESCE(EXCLUDED.source_connector_id, memories.source_connector_id),
                external_id = COALESCE(EXCLUDED.external_id, memories.external_id),
                project_id = COALESCE(EXCLUDED.project_id, memories.project_id),
                workspace_id = COALESCE(EXCLUDED.workspace_id, memories.workspace_id),
                embedding = CASE
                    WHEN memories.content IS DISTINCT FROM EXCLUDED.content
                      OR memories.summary IS DISTINCT FROM EXCLUDED.summary
                    THEN NULL
                    ELSE memories.embedding
                END,
                embedding_status = CASE
                    WHEN memories.content IS DISTINCT FROM EXCLUDED.content
                      OR memories.summary IS DISTINCT FROM EXCLUDED.summary
                    THEN 'pending'
                    ELSE memories.embedding_status
                END,
                embedding_claimed_at = CASE
                    WHEN memories.content IS DISTINCT FROM EXCLUDED.content
                      OR memories.summary IS DISTINCT FROM EXCLUDED.summary
                    THEN NULL
                    ELSE memories.embedding_claimed_at
                END,
                updated_at = EXCLUDED.updated_at
            "#,
        )
        .bind(m.id)
        .bind(m.thread_id)
        .bind(mapped_topic)
        .bind(m.date_bucket)
        .bind(&m.role)
        .bind(&m.content)
        .bind(&m.summary)
        .bind(&norm_agent)
        .bind(&m.model)
        .bind(m.turn_index)
        .bind(tokens)
        .bind(m.pinned)
        .bind(m.is_private)
        .bind(&m.tags)
        .bind(&m.metadata)
        .bind(&mem_type)
        .bind(m.source_connector_id)
        .bind(&m.external_id)
        .bind(m.project_id)
        .bind(m.workspace_id)
        .bind(m.created_at)
        .bind(m.updated_at)
        .execute(&mut *tx)
        .await?;
        memories_count += 1;
    }

    // 4. Graph Nodes: resolve dual-unique (id vs (canonical_name, node_type)) cleanly
    let mut nodes_count = 0usize;
    for n in &snap.graph_nodes {
        let canon = if n.canonical_name.trim().is_empty() {
            canonicalize(&n.name)
        } else {
            n.canonical_name.trim().to_lowercase()
        };
        let ntype = n.node_type.trim().to_lowercase();

        let existing_by_key: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM graph_nodes WHERE canonical_name = $1 AND node_type = $2",
        )
        .bind(&canon)
        .bind(&ntype)
        .fetch_optional(&mut *tx)
        .await?;
        let existing_by_id: Option<Uuid> =
            sqlx::query_scalar("SELECT id FROM graph_nodes WHERE id = $1")
                .bind(n.id)
                .fetch_optional(&mut *tx)
                .await?;

        let actual_id = if let Some(eid) = existing_by_key {
            sqlx::query(
                r#"
                UPDATE graph_nodes
                SET description = CASE WHEN length($2) > length(description) THEN $2 ELSE description END,
                    mention_count = GREATEST(mention_count, $3),
                    last_seen = GREATEST(last_seen, $4)
                WHERE id = $1
                "#,
            )
            .bind(eid)
            .bind(&n.description)
            .bind(n.mention_count)
            .bind(n.last_seen)
            .execute(&mut *tx)
            .await?;
            eid
        } else if let Some(eid) = existing_by_id {
            sqlx::query(
                r#"
                UPDATE graph_nodes
                SET name = $2, canonical_name = $3, node_type = $4,
                    description = CASE WHEN length($5) > length(description) THEN $5 ELSE description END,
                    mention_count = GREATEST(mention_count, $6),
                    last_seen = GREATEST(last_seen, $7)
                WHERE id = $1
                "#,
            )
            .bind(eid)
            .bind(&n.name)
            .bind(&canon)
            .bind(&ntype)
            .bind(&n.description)
            .bind(n.mention_count)
            .bind(n.last_seen)
            .execute(&mut *tx)
            .await?;
            eid
        } else {
            sqlx::query_scalar(
                r#"
                INSERT INTO graph_nodes (
                    id, name, canonical_name, node_type, description, properties,
                    embedding_status, mention_count, first_seen, last_seen
                )
                VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9)
                RETURNING id
                "#,
            )
            .bind(n.id)
            .bind(&n.name)
            .bind(&canon)
            .bind(&ntype)
            .bind(&n.description)
            .bind(&n.properties)
            .bind(n.mention_count)
            .bind(n.first_seen)
            .bind(n.last_seen)
            .fetch_one(&mut *tx)
            .await?
        };
        node_id_map.insert(n.id, actual_id);
        nodes_count += 1;
    }

    // 5. Graph Edges: resolve dual-unique (id vs (source_id, target_id, relation)) cleanly
    let mut edges_count = 0usize;
    for e in &snap.graph_edges {
        let src = *node_id_map.get(&e.source_id).unwrap_or(&e.source_id);
        let tgt = *node_id_map.get(&e.target_id).unwrap_or(&e.target_id);
        if src == tgt {
            continue;
        }
        let existing_by_triple: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM graph_edges WHERE source_id = $1 AND target_id = $2 AND relation = $3",
        )
        .bind(src)
        .bind(tgt)
        .bind(&e.relation)
        .fetch_optional(&mut *tx)
        .await?;

        if let Some(eid) = existing_by_triple {
            sqlx::query("UPDATE graph_edges SET weight = GREATEST(weight, $2) WHERE id = $1")
                .bind(eid)
                .bind(e.weight)
                .execute(&mut *tx)
                .await?;
        } else {
            let existing_by_id: Option<Uuid> =
                sqlx::query_scalar("SELECT id FROM graph_edges WHERE id = $1")
                    .bind(e.id)
                    .fetch_optional(&mut *tx)
                    .await?;
            let insert_id = if existing_by_id.is_some() {
                Uuid::new_v4()
            } else {
                e.id
            };
            sqlx::query(
                r#"
                INSERT INTO graph_edges (id, source_id, target_id, relation, weight, evidence_memory_id, properties, created_at)
                SELECT $1, $2, $3, $4, $5,
                       CASE WHEN $6::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM memories WHERE id = $6) THEN $6 ELSE NULL END,
                       $7, $8
                WHERE EXISTS (SELECT 1 FROM graph_nodes WHERE id = $2)
                  AND EXISTS (SELECT 1 FROM graph_nodes WHERE id = $3)
                ON CONFLICT (source_id, target_id, relation) DO UPDATE SET
                    weight = GREATEST(graph_edges.weight, EXCLUDED.weight)
                "#,
            )
            .bind(insert_id)
            .bind(src)
            .bind(tgt)
            .bind(&e.relation)
            .bind(e.weight)
            .bind(e.evidence_memory_id)
            .bind(&e.properties)
            .bind(e.created_at)
            .execute(&mut *tx)
            .await?;
        }
        edges_count += 1;
    }

    // 6. Memory <-> Entity links: safe existence-checked INSERT with `?` (never swallow tx error!)
    for me in &snap.memory_entities {
        let nid = *node_id_map.get(&me.node_id).unwrap_or(&me.node_id);
        sqlx::query(
            r#"
            INSERT INTO memory_entities (memory_id, node_id)
            SELECT $1, $2
            WHERE EXISTS (SELECT 1 FROM memories WHERE id = $1)
              AND EXISTS (SELECT 1 FROM graph_nodes WHERE id = $2)
            ON CONFLICT DO NOTHING
            "#,
        )
        .bind(me.memory_id)
        .bind(nid)
        .execute(&mut *tx)
        .await?;
    }

    crate::attachments::restore(&mut tx,&snap.attachments).await?;
    tx.commit().await?;
    Ok((threads_count, memories_count, nodes_count, edges_count))
}

fn unix_to_datetime(ts: f64) -> DateTime<Utc> {
    if !ts.is_finite() || ts <= 0.0 {
        return Utc::now();
    }
    let secs_f = if ts > 1e11 { ts / 1000.0 } else { ts };
    let secs = secs_f as i64;
    Utc.timestamp_opt(secs, 0)
        .single()
        .unwrap_or_else(Utc::now)
}

async fn import_chatgpt(
    state: &AppState,
    data: Value,
    default_topic: Option<&str>,
    source_agent: &str,
) -> AppResult<(usize, usize, usize, usize)> {
    let conversations: Vec<Value> = if let Some(arr) = data.as_array() {
        arr.clone()
    } else if let Some(arr) = data.get("conversations").and_then(|v| v.as_array()) {
        arr.clone()
    } else if data.is_object() {
        vec![data]
    } else {
        return Err(AppError::BadRequest(
            "Expected ChatGPT conversations array or object".into(),
        ));
    };

    let mut threads_created = 0usize;
    let mut memories_created = 0usize;
    let mut nodes_created = 0usize;
    let mut edges_created = 0usize;

    let mut tx = state.pool.begin().await?;

    for conv in conversations {
        let title = conv
            .get("title")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Imported ChatGPT Conversation")
            .to_string();

        let created_at = conv
            .get("create_time")
            .and_then(|v| v.as_f64())
            .map(unix_to_datetime)
            .unwrap_or_else(Utc::now);
        let date_bucket = created_at.date_naive();

        let topic_name = default_topic
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&title);
        let topic = upsert_topic_tx(&mut tx, topic_name).await?;

        let mut extracted_msgs: Vec<(String, String, String, DateTime<Utc>)> = Vec::new();
        if let Some(mapping) = conv.get("mapping").and_then(|v| v.as_object()) {
            let has_current = conv
                .get("current_node")
                .and_then(|v| v.as_str())
                .is_some();
            let mut chain_ids: Vec<String> = Vec::new();
            if let Some(cur) = conv.get("current_node").and_then(|v| v.as_str()) {
                let mut cursor = Some(cur.to_string());
                let mut visited = HashSet::new();
                while let Some(id) = cursor {
                    if !visited.insert(id.clone()) {
                        break;
                    }
                    chain_ids.push(id.clone());
                    cursor = mapping
                        .get(&id)
                        .and_then(|n| n.get("parent"))
                        .and_then(|p| p.as_str())
                        .map(String::from);
                }
                chain_ids.reverse();
            } else {
                chain_ids = mapping.keys().cloned().collect();
            }

            for nid in chain_ids {
                if let Some(node) = mapping.get(&nid) {
                    if let Some(msg) = node.get("message").filter(|m| !m.is_null()) {
                        let role = msg
                            .get("author")
                            .and_then(|a| a.get("role"))
                            .and_then(|r| r.as_str())
                            .unwrap_or("unknown");
                        if role != "user" && role != "assistant" {
                            continue;
                        }
                        let parts = msg
                            .get("content")
                            .and_then(|c| c.get("parts"))
                            .and_then(|p| p.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|p| p.as_str())
                                    .collect::<Vec<_>>()
                                    .join("\n")
                            })
                            .or_else(|| {
                                msg.get("content")
                                    .and_then(|c| c.get("text"))
                                    .and_then(|t| t.as_str())
                                    .map(String::from)
                            })
                            .unwrap_or_default();
                        let text = parts.trim().to_string();
                        if text.is_empty() {
                            continue;
                        }
                        let model = msg
                            .get("metadata")
                            .and_then(|m| m.get("model_slug"))
                            .and_then(|s| s.as_str())
                            .unwrap_or("chatgpt")
                            .to_string();
                        let ts = msg
                            .get("create_time")
                            .and_then(|v| v.as_f64())
                            .map(unix_to_datetime)
                            .unwrap_or(created_at);
                        extracted_msgs.push((role.to_string(), text, model, ts));
                    }
                }
            }

            // When current_node was absent, order deterministically by timestamp
            if !has_current {
                extracted_msgs.sort_by_key(|(_, _, _, ts)| *ts);
            }
        }

        if extracted_msgs.is_empty() {
            continue;
        }

        let summary = extracted_msgs
            .first()
            .map(|(_, txt, _, _)| txt.chars().take(160).collect::<String>())
            .unwrap_or_default();

        let thread_id: Uuid = sqlx::query_scalar(
            r#"
            INSERT INTO threads (topic_id, title, date_bucket, summary, active_agents, last_agent, created_at, updated_at)
            VALUES ($1, $2, $3, $4, ARRAY[$5]::text[], $5, $6, $6)
            RETURNING id
            "#,
        )
        .bind(topic.id)
        .bind(&title)
        .bind(date_bucket)
        .bind(&summary)
        .bind(source_agent)
        .bind(created_at)
        .fetch_one(&mut *tx)
        .await?;
        threads_created += 1;

        let mut last_mem_id = None;
        for (idx, (role, content, model, ts)) in extracted_msgs.into_iter().enumerate() {
            let tokens = estimate_tokens(&content);
            let mid: Uuid = sqlx::query_scalar(
                r#"
                INSERT INTO memories (
                    thread_id, topic_id, date_bucket, role, content, summary,
                    source_agent, model, turn_index, token_count, embedding_status, created_at, updated_at
                )
                VALUES ($1, $2, $3, $4, $5, '', $6, $7, $8, $9, 'pending', $10, $10)
                RETURNING id
                "#,
            )
            .bind(thread_id)
            .bind(topic.id)
            .bind(ts.date_naive())
            .bind(&role)
            .bind(&content)
            .bind(source_agent)
            .bind(&model)
            .bind(idx as i32)
            .bind(tokens)
            .bind(ts)
            .fetch_one(&mut *tx)
            .await?;
            memories_created += 1;
            last_mem_id = Some(mid);
        }

        if let Some(mid) = last_mem_id {
            let (n, e) = upsert_graph_items(
                &mut tx,
                mid,
                &[EntityInput {
                    name: title.clone(),
                    node_type: "thread".into(),
                    description: Some(summary),
                    properties: Some(json!({ "thread_id": thread_id })),
                }],
                &[],
                Some((&topic.slug, &topic.name)),
                Some(source_agent),
            )
            .await?;
            nodes_created += n;
            edges_created += e;
        }
    }

    tx.commit().await?;
    Ok((threads_created, memories_created, nodes_created, edges_created))
}

async fn import_generic_conversations(
    state: &AppState,
    data: Value,
    default_topic: Option<&str>,
    source_agent: &str,
) -> AppResult<(usize, usize, usize, usize)> {
    let conversations: Vec<Value> = if let Some(arr) = data.as_array() {
        arr.clone()
    } else if let Some(arr) = data
        .get("conversations")
        .or_else(|| data.get("chats"))
        .and_then(|v| v.as_array())
    {
        arr.clone()
    } else if data.is_object() {
        vec![data]
    } else {
        return Err(AppError::BadRequest("Expected conversation export JSON".into()));
    };

    let mut threads_created = 0usize;
    let mut memories_created = 0usize;
    let mut nodes_created = 0usize;
    let mut edges_created = 0usize;

    let mut tx = state.pool.begin().await?;

    for conv in conversations {
        let title = conv
            .get("name")
            .or_else(|| conv.get("title"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Imported Conversation")
            .to_string();

        let created_at = conv
            .get("created_at")
            .and_then(|v| v.as_str())
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.with_timezone(&Utc))
            .unwrap_or_else(Utc::now);

        let msgs_arr = conv
            .get("chat_messages")
            .or_else(|| conv.get("messages"))
            .or_else(|| conv.get("responses"))
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        if msgs_arr.is_empty() {
            continue;
        }

        let topic = upsert_topic_tx(&mut tx, default_topic.unwrap_or(&title)).await?;
        let thread_id: Uuid = sqlx::query_scalar(
            r#"
            INSERT INTO threads (topic_id, title, date_bucket, active_agents, last_agent, created_at, updated_at)
            VALUES ($1, $2, $3, ARRAY[$4]::text[], $4, $5, $5)
            RETURNING id
            "#,
        )
        .bind(topic.id)
        .bind(&title)
        .bind(created_at.date_naive())
        .bind(source_agent)
        .bind(created_at)
        .fetch_one(&mut *tx)
        .await?;
        threads_created += 1;

        let mut last_mid = None;
        for (idx, msg) in msgs_arr.iter().enumerate() {
            let sender = msg
                .get("sender")
                .or_else(|| msg.get("role"))
                .and_then(|v| v.as_str())
                .unwrap_or("turn");
            let sender_lower = sender.to_lowercase();
            let role = match sender_lower.as_str() {
                "human" | "user" => "user",
                "assistant" | "grok" | "claude" | "model" => "assistant",
                other => other,
            };
            let text = msg
                .get("text")
                .or_else(|| msg.get("message"))
                .or_else(|| msg.get("content"))
                .and_then(|v| {
                    v.as_str().map(String::from).or_else(|| {
                        v.as_array().map(|a| {
                            a.iter()
                                .filter_map(|item| {
                                    item.as_str()
                                        .or_else(|| item.get("text").and_then(|t| t.as_str()))
                                })
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                    })
                })
                .unwrap_or_default();
            if text.trim().is_empty() {
                continue;
            }
            let ts = msg
                .get("created_at")
                .and_then(|v| v.as_str())
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .map(|d| d.with_timezone(&Utc))
                .unwrap_or(created_at);
            let mid: Uuid = sqlx::query_scalar(
                r#"
                INSERT INTO memories (
                    thread_id, topic_id, date_bucket, role, content, summary,
                    source_agent, model, turn_index, token_count, embedding_status, created_at, updated_at
                )
                VALUES ($1, $2, $3, $4, $5, '', $6, '', $7, $8, 'pending', $9, $9)
                RETURNING id
                "#,
            )
            .bind(thread_id)
            .bind(topic.id)
            .bind(ts.date_naive())
            .bind(role)
            .bind(text.trim())
            .bind(source_agent)
            .bind(idx as i32)
            .bind(estimate_tokens(&text))
            .bind(ts)
            .fetch_one(&mut *tx)
            .await?;
            memories_created += 1;
            last_mid = Some(mid);
        }

        if let Some(mid) = last_mid {
            let (n, e) = upsert_graph_items(
                &mut tx,
                mid,
                &[],
                &[],
                Some((&topic.slug, &topic.name)),
                Some(source_agent),
            )
            .await?;
            nodes_created += n;
            edges_created += e;
        }
    }

    tx.commit().await?;
    Ok((threads_created, memories_created, nodes_created, edges_created))
}

async fn import_markdown(
    state: &AppState,
    text: &str,
    default_topic: &str,
    source_agent: &str,
) -> AppResult<(usize, usize, usize, usize)> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("Empty markdown input".into()));
    }

    let mut sections: Vec<(String, String)> = Vec::new();
    let mut cur_title = default_topic.to_string();
    let mut cur_body = String::new();

    for line in trimmed.lines() {
        if let Some(heading) = line.strip_prefix("# ").or_else(|| line.strip_prefix("## ")) {
            if !cur_body.trim().is_empty() {
                sections.push((cur_title.clone(), cur_body.trim().to_string()));
                cur_body.clear();
            }
            cur_title = heading.trim().to_string();
        } else {
            cur_body.push_str(line);
            cur_body.push('\n');
        }
    }
    if !cur_body.trim().is_empty() {
        sections.push((cur_title, cur_body.trim().to_string()));
    }

    let mut tx = state.pool.begin().await?;
    let topic = upsert_topic_tx(&mut tx, default_topic).await?;
    let today = Utc::now().date_naive();

    let mut threads_created = 0usize;
    let mut memories_created = 0usize;
    let mut nodes_created = 0usize;
    let mut edges_created = 0usize;

    for (title, body) in sections {
        let tid: Uuid = sqlx::query_scalar(
            r#"
            INSERT INTO threads (topic_id, title, date_bucket, summary, active_agents, last_agent)
            VALUES ($1, $2, $3, $4, ARRAY[$5]::text[], $5)
            RETURNING id
            "#,
        )
        .bind(topic.id)
        .bind(&title)
        .bind(today)
        .bind(body.chars().take(160).collect::<String>())
        .bind(source_agent)
        .fetch_one(&mut *tx)
        .await?;
        threads_created += 1;

        let mid: Uuid = sqlx::query_scalar(
            r#"
            INSERT INTO memories (thread_id, topic_id, date_bucket, role, content, source_agent, turn_index, token_count, embedding_status)
            VALUES ($1, $2, $3, 'note', $4, $5, 0, $6, 'pending')
            RETURNING id
            "#,
        )
        .bind(tid)
        .bind(topic.id)
        .bind(today)
        .bind(&body)
        .bind(source_agent)
        .bind(estimate_tokens(&body))
        .fetch_one(&mut *tx)
        .await?;
        memories_created += 1;

        let (n, e) = upsert_graph_items(
            &mut tx,
            mid,
            &[],
            &[],
            Some((&topic.slug, &topic.name)),
            Some(source_agent),
        )
        .await?;
        nodes_created += n;
        edges_created += e;
    }

    tx.commit().await?;
    Ok((threads_created, memories_created, nodes_created, edges_created))
}

#[derive(Debug, Deserialize)]
pub struct ExportQuery {
    pub format: Option<String>,
    #[serde(default)]
    pub include_private: bool,
}

pub async fn export_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<ExportQuery>,
) -> AppResult<Response> {
    require_admin(&state, &headers).await?;
    let format = q.format.unwrap_or_else(|| "json".into()).to_lowercase();
    let include_private = q.include_private;

    let mut tx = state.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await?;

    let topics = sqlx::query_as::<_, Topic>(
        "SELECT id, slug, name, description, color, created_at, updated_at FROM topics ORDER BY created_at ASC",
    )
    .fetch_all(&mut *tx)
    .await?;

    let threads = sqlx::query_as::<_, Thread>(
        r#"
        SELECT id, topic_id, title, date_bucket, summary, current_goal, key_decisions,
               open_next_steps, active_agents, last_agent, is_private, metadata, created_at, updated_at
        FROM threads
        WHERE ($1::bool OR NOT is_private)
        ORDER BY date_bucket DESC, created_at ASC
        "#,
    )
    .bind(include_private)
    .fetch_all(&mut *tx)
    .await?;

    let memories = sqlx::query_as::<_, Memory>(
        r#"
        SELECT m.id, m.thread_id, m.topic_id, m.date_bucket, m.role, m.content, m.summary,
               m.source_agent, m.model, m.turn_index, m.token_count, m.pinned, m.is_private,
               m.tags, m.metadata, m.memory_type, m.source_connector_id, m.external_id,
               m.project_id, m.workspace_id, m.embedding_status, m.embedding_error,
               m.created_at, m.updated_at
        FROM memories m
        JOIN threads th ON th.id = m.thread_id
        WHERE ($1::bool OR (NOT m.is_private AND NOT th.is_private))
        ORDER BY m.created_at ASC, m.turn_index ASC
        "#,
    )
    .bind(include_private)
    .fetch_all(&mut *tx)
    .await?;

    if format == "markdown" || format == "md" {
        tx.commit().await?;
        let topic_names: HashMap<Uuid, String> =
            topics.iter().map(|t| (t.id, t.name.clone())).collect();
        let mut mems_by_thread: HashMap<Uuid, Vec<&Memory>> = HashMap::new();
        for m in &memories {
            mems_by_thread.entry(m.thread_id).or_default().push(m);
        }

        let mut md = format!(
            "# Brain Neural Memory Export\n\nExported at: {}\nTopics: {} | Threads: {} | Memories: {}\n\n---\n\n",
            Utc::now().to_rfc3339(),
            topics.len(),
            threads.len(),
            memories.len()
        );

        for th in &threads {
            let tname = th
                .topic_id
                .and_then(|id| topic_names.get(&id))
                .map(|s| s.as_str())
                .unwrap_or("General");
            md.push_str(&format!(
                "## {} ({})\n- **Topic**: {}\n- **Agents**: {}\n",
                th.title,
                th.date_bucket,
                tname,
                th.active_agents.join(" → ")
            ));
            if !th.current_goal.is_empty() {
                md.push_str(&format!("- **Goal**: {}\n", th.current_goal));
            }
            if !th.summary.is_empty() {
                md.push_str(&format!("- **Summary**: {}\n", th.summary));
            }
            md.push('\n');
            if let Some(mems) = mems_by_thread.get(&th.id) {
                for m in mems {
                    md.push_str(&format!(
                        "### [{} | {}] {}\n{}\n\n",
                        m.source_agent,
                        m.role,
                        m.created_at.format("%Y-%m-%d %H:%M UTC"),
                        m.content
                    ));
                }
            }
            md.push_str("---\n\n");
        }

        return Ok((
            [
                (header::CONTENT_TYPE, "text/markdown; charset=utf-8"),
                (
                    header::CONTENT_DISPOSITION,
                    "attachment; filename=\"brain-export.md\"",
                ),
            ],
            md,
        )
            .into_response());
    }

    let exported_mem_ids: Vec<Uuid> = memories.iter().map(|m| m.id).collect();
    let graph_nodes = sqlx::query_as::<_, GraphNodeDto>(
        r#"
        SELECT id, name, canonical_name, node_type, description, properties,
               embedding_status, mention_count, first_seen, last_seen
        FROM graph_nodes ORDER BY first_seen ASC
        "#,
    )
    .fetch_all(&mut *tx)
    .await?;

    let graph_edges = sqlx::query_as::<_, GraphEdgeDto>(
        r#"
        SELECT id, source_id, target_id, relation, weight, evidence_memory_id, properties, created_at
        FROM graph_edges ORDER BY created_at ASC
        "#,
    )
    .fetch_all(&mut *tx)
    .await?;

    #[derive(sqlx::FromRow)]
    struct MeRow {
        memory_id: Uuid,
        node_id: Uuid,
    }
    let me_rows = if exported_mem_ids.is_empty() {
        vec![]
    } else {
        sqlx::query_as::<_, MeRow>(
            "SELECT memory_id, node_id FROM memory_entities WHERE memory_id = ANY($1)",
        )
        .bind(&exported_mem_ids)
        .fetch_all(&mut *tx)
        .await?
    };

    let thread_ids:Vec<_>=threads.iter().map(|t|t.id).collect();
    let attachments=crate::attachments::export(&mut tx,&thread_ids,&exported_mem_ids,include_private).await?;
    tx.commit().await?;

    let snap = BrainSnapshot {
        attachments,
        format: "brain_json".into(),
        version: "1.0".into(),
        exported_at: Utc::now(),
        topics,
        threads,
        memories: memories
            .into_iter()
            .map(|m| SnapshotMemory {
                id: m.id,
                thread_id: m.thread_id,
                topic_id: m.topic_id,
                date_bucket: m.date_bucket,
                role: m.role,
                content: m.content,
                summary: m.summary,
                source_agent: m.source_agent,
                model: m.model,
                turn_index: m.turn_index,
                token_count: m.token_count,
                pinned: m.pinned,
                is_private: m.is_private,
                tags: m.tags,
                metadata: m.metadata,
                memory_type: m.memory_type,
                source_connector_id: m.source_connector_id,
                external_id: m.external_id,
                project_id: m.project_id,
                workspace_id: m.workspace_id,
                created_at: m.created_at,
                updated_at: m.updated_at,
            })
            .collect(),
        graph_nodes: graph_nodes
            .into_iter()
            .map(|n| SnapshotNode {
                id: n.id,
                name: n.name,
                canonical_name: n.canonical_name,
                node_type: n.node_type,
                description: n.description,
                properties: n.properties,
                mention_count: n.mention_count,
                first_seen: n.first_seen,
                last_seen: n.last_seen,
            })
            .collect(),
        graph_edges,
        memory_entities: me_rows
            .into_iter()
            .map(|r| MemoryEntityRow {
                memory_id: r.memory_id,
                node_id: r.node_id,
            })
            .collect(),
    };

    Ok(Json(snap).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_rejects_empty_snapshot() {
        assert!(parse_and_validate_snapshot(json!({})).is_err());
        assert!(parse_and_validate_snapshot(json!({"format": "other", "memories": []})).is_err());
        assert!(parse_and_validate_snapshot(json!({"format": "brain_json", "memories": []})).is_ok());
    }

    #[test]
    fn test_unix_to_datetime_handles_seconds_and_millis() {
        let s = unix_to_datetime(1735603200.0);
        let ms = unix_to_datetime(1735603200000.0);
        assert_eq!(s.timestamp(), ms.timestamp());
    }

    #[test]
    fn test_snapshot_memory_backwards_compatible_defaults() {
        let raw = json!({
            "format": "brain_json",
            "version": "1.0",
            "memories": [{
                "id": "33333333-3333-4333-8333-333333333301",
                "thread_id": "22222222-2222-4222-8222-222222222201",
                "topic_id": "11111111-1111-4111-8111-111111111101",
                "date_bucket": "2026-12-28",
                "role": "turn",
                "content": "hello",
                "source_agent": "grok"
            }]
        });
        let snap = parse_and_validate_snapshot(raw).expect("valid snapshot");
        assert_eq!(snap.memories.len(), 1);
        assert_eq!(snap.memories[0].memory_type, "conversation");
        assert!(snap.memories[0].external_id.is_none());
    }
}
