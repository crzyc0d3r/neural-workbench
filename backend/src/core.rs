use chrono::{NaiveDate, Utc};
use pgvector::Vector;
use rand::Rng;
use serde_json::{json, Value};
use sqlx::{Postgres, Transaction};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::{Duration, Instant};
use uuid::Uuid;

use crate::{
    error::{AppError, AppResult},
    models::*,
    ws::record_and_broadcast,
    AppState,
};

const TOPIC_COLORS: &[&str] = &[
    "#38bdf8", "#818cf8", "#34d399", "#fbbf24", "#f472b6", "#a78bfa", "#fb7185", "#2dd4bf",
    "#60a5fa", "#c084fc",
];

pub fn slugify(input: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in input.trim().to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "general".to_string()
    } else {
        trimmed
    }
}

pub fn canonicalize(input: &str) -> String {
    input
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

pub fn escape_like_pattern(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 4);
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            c => out.push(c),
        }
    }
    out
}

pub fn topic_color(slug: &str) -> &'static str {
    let sum: usize = slug.bytes().map(|b| b as usize).sum();
    TOPIC_COLORS[sum % TOPIC_COLORS.len()]
}

pub fn estimate_tokens(text: &str) -> i32 {
    ((text.len() + 3) / 4).max(1) as i32
}

pub fn parse_date_opt(s: Option<&str>) -> Option<NaiveDate> {
    s.and_then(|v| NaiveDate::parse_from_str(v.trim(), "%Y-%m-%d").ok())
}

pub fn parse_date_or_today(s: Option<&str>) -> NaiveDate {
    parse_date_opt(s).unwrap_or_else(|| Utc::now().date_naive())
}

pub async fn upsert_topic_tx(
    tx: &mut Transaction<'_, Postgres>,
    topic_name_or_slug: &str,
) -> AppResult<Topic> {
    let clean_name = if topic_name_or_slug.trim().is_empty() {
        "General"
    } else {
        topic_name_or_slug.trim()
    };
    let slug = slugify(clean_name);

    // Fast path: avoid hot-row write locks when topic already exists
    if let Some(existing) = sqlx::query_as::<_, Topic>(
        "SELECT id, slug, name, description, color, created_at, updated_at FROM topics WHERE slug = $1",
    )
    .bind(&slug)
    .fetch_optional(&mut **tx)
    .await?
    {
        return Ok(existing);
    }

    let color = topic_color(&slug);
    let inserted = sqlx::query_as::<_, Topic>(
        r#"
        INSERT INTO topics (slug, name, color)
        VALUES ($1, $2, $3)
        ON CONFLICT (slug) DO NOTHING
        RETURNING id, slug, name, description, color, created_at, updated_at
        "#,
    )
    .bind(&slug)
    .bind(clean_name)
    .bind(color)
    .fetch_optional(&mut **tx)
    .await?;

    if let Some(topic) = inserted {
        return Ok(topic);
    }

    let existing = sqlx::query_as::<_, Topic>(
        "SELECT id, slug, name, description, color, created_at, updated_at FROM topics WHERE slug = $1",
    )
    .bind(&slug)
    .fetch_one(&mut **tx)
    .await?;

    Ok(existing)
}

/// Lock-free fast-path lookup + race-safe insert for hot auto-nodes (topic, agent)
/// and relation endpoints. Avoids taking row/DiskANN locks on existing graph_nodes.
pub async fn ensure_graph_node_tx(
    tx: &mut Transaction<'_, Postgres>,
    name: &str,
    node_type: &str,
    description: &str,
    properties: Value,
) -> AppResult<Uuid> {
    let clean_name = name.trim();
    let canonical = canonicalize(clean_name);
    let clean_type = if node_type.trim().is_empty() {
        "entity".to_string()
    } else {
        node_type.trim().to_lowercase()
    };

    if let Some(existing_id) = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM graph_nodes WHERE canonical_name = $1 AND node_type = $2",
    )
    .bind(&canonical)
    .bind(&clean_type)
    .fetch_optional(&mut **tx)
    .await?
    {
        return Ok(existing_id);
    }

    if let Some(inserted_id) = sqlx::query_scalar::<_, Uuid>(
        r#"
        INSERT INTO graph_nodes (name, canonical_name, node_type, description, properties, embedding_status, mention_count, first_seen, last_seen)
        VALUES ($1, $2, $3, $4, $5, 'pending', 1, now(), now())
        ON CONFLICT (canonical_name, node_type) DO NOTHING
        RETURNING id
        "#,
    )
    .bind(clean_name)
    .bind(&canonical)
    .bind(&clean_type)
    .bind(description.trim())
    .bind(properties)
    .fetch_optional(&mut **tx)
    .await?
    {
        return Ok(inserted_id);
    }

    let id: Uuid = sqlx::query_scalar(
        "SELECT id FROM graph_nodes WHERE canonical_name = $1 AND node_type = $2",
    )
    .bind(&canonical)
    .bind(&clean_type)
    .fetch_one(&mut **tx)
    .await?;

    Ok(id)
}

pub async fn upsert_graph_node_tx(
    tx: &mut Transaction<'_, Postgres>,
    name: &str,
    node_type: &str,
    description: &str,
    properties: Value,
) -> AppResult<Uuid> {
    let clean_name = name.trim();
    let canonical = canonicalize(clean_name);
    let clean_type = if node_type.trim().is_empty() {
        "entity".to_string()
    } else {
        node_type.trim().to_lowercase()
    };

    let existing: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM graph_nodes WHERE canonical_name = $1 AND node_type = $2",
    )
    .bind(&canonical)
    .bind(&clean_type)
    .fetch_optional(&mut **tx)
    .await?;

    if let Some(id) = existing {
        sqlx::query(
            r#"
            UPDATE graph_nodes
            SET mention_count = mention_count + 1,
                description = CASE WHEN length($2) > length(description) THEN $2 ELSE description END,
                properties = properties || $3,
                last_seen = now()
            WHERE id = $1
            "#,
        )
        .bind(id)
        .bind(description.trim())
        .bind(properties)
        .execute(&mut **tx)
        .await?;
        return Ok(id);
    }

    if let Some(id) = sqlx::query_scalar::<_, Uuid>(
        r#"
        INSERT INTO graph_nodes (name, canonical_name, node_type, description, properties, embedding_status, mention_count, first_seen, last_seen)
        VALUES ($1, $2, $3, $4, $5, 'pending', 1, now(), now())
        ON CONFLICT (canonical_name, node_type) DO NOTHING
        RETURNING id
        "#,
    )
    .bind(clean_name)
    .bind(&canonical)
    .bind(&clean_type)
    .bind(description.trim())
    .bind(properties)
    .fetch_optional(&mut **tx)
    .await?
    {
        return Ok(id);
    }

    let id: Uuid = sqlx::query_scalar(
        "SELECT id FROM graph_nodes WHERE canonical_name = $1 AND node_type = $2",
    )
    .bind(&canonical)
    .bind(&clean_type)
    .fetch_one(&mut **tx)
    .await?;

    Ok(id)
}

pub async fn upsert_graph_items(
    tx: &mut Transaction<'_, Postgres>,
    primary_memory_id: Uuid,
    entities: &[EntityInput],
    relations: &[RelationInput],
    topic_ctx: Option<(&str, &str)>,
    agent_name: Option<&str>,
) -> AppResult<(usize, usize)> {
    let mut node_map: HashMap<String, Uuid> = HashMap::new();
    let mut linked_nodes: HashSet<Uuid> = HashSet::new();
    let mut nodes_upserted = 0usize;
    let mut edges_upserted = 0usize;

    // 1. Ensure topic & agent auto-nodes via lock-free fast path
    let topic_node_id = if let Some((slug, name)) = topic_ctx {
        let id = ensure_graph_node_tx(
            tx,
            name,
            "topic",
            &format!("Topic: {name}"),
            json!({ "slug": slug }),
        )
        .await?;
        node_map.insert(canonicalize(name), id);
        node_map.insert(canonicalize(slug), id);
        linked_nodes.insert(id);
        nodes_upserted += 1;
        Some(id)
    } else {
        None
    };

    let agent_node_id = if let Some(agent) = agent_name.filter(|a| !a.trim().is_empty()) {
        let id = ensure_graph_node_tx(
            tx,
            agent,
            "agent",
            &format!("AI Agent: {agent}"),
            json!({ "agent": agent }),
        )
        .await?;
        node_map.insert(canonicalize(agent), id);
        linked_nodes.insert(id);
        nodes_upserted += 1;
        Some(id)
    } else {
        None
    };

    // 2. Deduplicate & deterministically sort explicit entities by (canonical_name, node_type)
    //    before acquiring row locks to prevent AB/BA deadlocks.
    let mut sorted_entities: BTreeMap<(String, String), (String, String, Value)> = BTreeMap::new();
    for ent in entities {
        let name = ent.name.trim();
        if name.is_empty() {
            continue;
        }
        let canon = canonicalize(name);
        let ntype = if ent.node_type.trim().is_empty() {
            "entity".to_string()
        } else {
            ent.node_type.trim().to_lowercase()
        };
        let desc = ent.description.as_deref().unwrap_or("").trim().to_string();
        let props = ent.properties.clone().unwrap_or_else(|| json!({}));
        sorted_entities
            .entry((canon, ntype))
            .and_modify(|existing| {
                if desc.len() > existing.1.len() {
                    existing.1 = desc.clone();
                }
            })
            .or_insert((name.to_string(), desc, props));
    }

    let mut entity_ids_for_topic: Vec<Uuid> = Vec::with_capacity(sorted_entities.len());
    for ((canon, ntype), (name, desc, props)) in sorted_entities {
        let id = upsert_graph_node_tx(tx, &name, &ntype, &desc, props).await?;
        node_map.insert(canon, id);
        linked_nodes.insert(id);
        entity_ids_for_topic.push(id);
        nodes_upserted += 1;
    }

    // 3. Ensure any relation endpoint nodes not already in node_map (sorted deterministically)
    let mut missing_endpoints: BTreeMap<(String, String), String> = BTreeMap::new();
    for rel in relations {
        if rel.source.trim().is_empty()
            || rel.target.trim().is_empty()
            || rel.relation.trim().is_empty()
        {
            continue;
        }
        let sc = canonicalize(&rel.source);
        if !node_map.contains_key(&sc) {
            let st = rel
                .source_type
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("entity")
                .trim()
                .to_lowercase();
            missing_endpoints
                .entry((sc, st))
                .or_insert_with(|| rel.source.trim().to_string());
        }
        let tc = canonicalize(&rel.target);
        if !node_map.contains_key(&tc) {
            let tt = rel
                .target_type
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("entity")
                .trim()
                .to_lowercase();
            missing_endpoints
                .entry((tc, tt))
                .or_insert_with(|| rel.target.trim().to_string());
        }
    }

    for ((canon, ntype), name) in missing_endpoints {
        let id = ensure_graph_node_tx(tx, &name, &ntype, "", json!({})).await?;
        node_map.insert(canon, id);
        linked_nodes.insert(id);
        nodes_upserted += 1;
    }

    // 4. Collect, deduplicate, and deterministically sort ALL edges by (source_id, target_id, relation)
    //    bool indicates whether edge is an auto-edge (contributed_to / in_topic -> DO NOTHING on conflict)
    let mut sorted_edges: BTreeMap<(Uuid, Uuid, String), (f32, bool)> = BTreeMap::new();

    if let (Some(aid), Some(tid)) = (agent_node_id, topic_node_id) {
        if aid != tid {
            sorted_edges
                .entry((aid, tid, "contributed_to".to_string()))
                .or_insert((1.0, true));
        }
    }

    if let Some(tid) = topic_node_id {
        for eid in entity_ids_for_topic {
            if eid != tid {
                sorted_edges
                    .entry((eid, tid, "in_topic".to_string()))
                    .or_insert((1.0, true));
            }
        }
    }

    for rel in relations {
        if rel.source.trim().is_empty()
            || rel.target.trim().is_empty()
            || rel.relation.trim().is_empty()
        {
            continue;
        }
        let sc = canonicalize(&rel.source);
        let tc = canonicalize(&rel.target);
        if let (Some(&src_id), Some(&tgt_id)) = (node_map.get(&sc), node_map.get(&tc)) {
            linked_nodes.insert(src_id);
            linked_nodes.insert(tgt_id);
            if src_id != tgt_id {
                let w = rel.weight.unwrap_or(1.0);
                sorted_edges
                    .entry((src_id, tgt_id, rel.relation.trim().to_string()))
                    .and_modify(|e| {
                        e.0 = e.0.max(w);
                        e.1 = false;
                    })
                    .or_insert((w, false));
            }
        }
    }

    for ((src_id, tgt_id, relation), (weight, is_auto)) in sorted_edges {
        if is_auto {
            let exists: Option<i32> = sqlx::query_scalar(
                "SELECT 1 FROM graph_edges WHERE source_id = $1 AND target_id = $2 AND relation = $3",
            )
            .bind(src_id)
            .bind(tgt_id)
            .bind(&relation)
            .fetch_optional(&mut **tx)
            .await?;
            if exists.is_none() {
                sqlx::query(
                    r#"
                    INSERT INTO graph_edges (source_id, target_id, relation, weight, evidence_memory_id)
                    VALUES ($1, $2, $3, $4, $5)
                    ON CONFLICT (source_id, target_id, relation) DO NOTHING
                    "#,
                )
                .bind(src_id)
                .bind(tgt_id)
                .bind(&relation)
                .bind(weight)
                .bind(primary_memory_id)
                .execute(&mut **tx)
                .await?;
            }
        } else {
            sqlx::query(
                r#"
                INSERT INTO graph_edges (source_id, target_id, relation, weight, evidence_memory_id)
                VALUES ($1, $2, $3, $4, $5)
                ON CONFLICT (source_id, target_id, relation) DO UPDATE SET
                    weight = GREATEST(graph_edges.weight, EXCLUDED.weight) + 0.1,
                    evidence_memory_id = COALESCE(EXCLUDED.evidence_memory_id, graph_edges.evidence_memory_id)
                "#,
            )
            .bind(src_id)
            .bind(tgt_id)
            .bind(&relation)
            .bind(weight)
            .bind(primary_memory_id)
            .execute(&mut **tx)
            .await?;
        }
        edges_upserted += 1;
    }

    // 5. Link all involved nodes to primary memory in deterministic sorted order
    let mut sorted_node_ids: Vec<Uuid> = linked_nodes.into_iter().collect();
    sorted_node_ids.sort();
    for node_id in sorted_node_ids {
        sqlx::query(
            r#"
            INSERT INTO memory_entities (memory_id, node_id)
            VALUES ($1, $2)
            ON CONFLICT DO NOTHING
            "#,
        )
        .bind(primary_memory_id)
        .bind(node_id)
        .execute(&mut **tx)
        .await?;
    }

    Ok((nodes_upserted, edges_upserted))
}

fn is_pg_deadlock(err: &AppError) -> bool {
    match err {
        AppError::Database(sqlx::Error::Database(db_err)) => {
            db_err.code().as_deref() == Some("40P01")
        }
        _ => false,
    }
}

pub async fn store_turn(state: &AppState, mut input: StoreTurnInput) -> AppResult<StoreTurnResult> {
    let start = Instant::now();
    let attachments = crate::attachments::prepare(&std::mem::take(&mut input.attachments))?;
    let date_bucket = parse_date_or_today(input.date.as_deref());
    let source_agent = if input.source_agent.trim().is_empty() {
        "unknown".to_string()
    } else {
        input.source_agent.trim().to_lowercase()
    };
    let model = input.model.clone().unwrap_or_default();
    let memory_type = input
        .memory_type
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "conversation".to_string());
    let external_id = input
        .external_id
        .as_deref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut messages: Vec<(String, String)> = Vec::new();
    if let Some(ref u) = input.user_message {
        if !u.trim().is_empty() {
            messages.push(("user".to_string(), u.trim().to_string()));
        }
    }
    if let Some(ref a) = input.assistant_message {
        if !a.trim().is_empty() {
            messages.push(("assistant".to_string(), a.trim().to_string()));
        }
    }
    if messages.is_empty() {
        if let Some(ref c) = input.content {
            if !c.trim().is_empty() {
                let role = input.role.clone().unwrap_or_else(|| "turn".to_string());
                messages.push((role, c.trim().to_string()));
            }
        }
    }
    if messages.is_empty() {
        return Err(AppError::BadRequest(
            "Provide user_message, assistant_message, or content".into(),
        ));
    }

    const MAX_DEADLOCK_RETRIES: u32 = 4;
    let mut attempt: u32 = 0;
    loop {
        match store_turn_tx_once(
            state,
            &input,
            start,
            date_bucket,
            &source_agent,
            &model,
            &memory_type,
            external_id.as_deref(),
            &messages,
            &attachments,
        )
        .await
        {
            Ok((result, topic_opt)) => {
                if result.skipped {
                    return Ok(result);
                }

                state.worker_notify.notify_one();

                if let Some(topic) = topic_opt {
                    record_and_broadcast(
                        &state.pool,
                        &state.ws,
                        "memory_stored",
                        &source_agent,
                        &format!(
                            "{} stored {} turn(s) in topic '{}'",
                            source_agent,
                            result.memory_ids.len(),
                            topic.name
                        ),
                        json!({
                            "thread_id": result.thread_id,
                            "topic_id": topic.id,
                            "topic_slug": topic.slug,
                            "memory_ids": result.memory_ids,
                            "memory_type": memory_type,
                            "graph_nodes_upserted": result.graph_nodes_upserted,
                            "graph_edges_upserted": result.graph_edges_upserted,
                            "latency_ms": result.latency_ms
                        }),
                    )
                    .await;
                }

                return Ok(result);
            }
            Err(err) if is_pg_deadlock(&err) && attempt < MAX_DEADLOCK_RETRIES => {
                attempt += 1;
                let jitter_ms: u64 = rand::thread_rng().gen_range(0..=20);
                let delay_ms = 25 * (attempt as u64) + jitter_ms;
                tracing::warn!(
                    attempt,
                    delay_ms,
                    memory_type = %memory_type,
                    "Postgres deadlock (40P01) during store_turn; retrying transaction"
                );
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            Err(err) => return Err(err),
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn store_turn_tx_once(
    state: &AppState,
    input: &StoreTurnInput,
    start: Instant,
    date_bucket: NaiveDate,
    source_agent: &str,
    model: &str,
    memory_type: &str,
    external_id: Option<&str>,
    messages: &[(String, String)],
    attachments: &[(String,crate::blobs::Blob)],
) -> AppResult<(StoreTurnResult, Option<Topic>)> {
    let mut tx = state.pool.begin().await?;

    let topic = upsert_topic_tx(&mut tx, &input.topic).await?;
    let import = crate::connectors::history::active();
    if let Some(job) = import {
        if input.source_connector_id != Some(job.connector_id) || external_id.is_none() || messages.len() != 1 {
            return Err(AppError::BadRequest("History imports require one identified connector record.".into()));
        }
    }

    if let Some(eid) = external_id {
        #[derive(sqlx::FromRow)]
        struct ExistingExtRow {
            id: Uuid,
            thread_id: Uuid,
            source_connector_id: Option<Uuid>,
        }
        if let Some(existing) = sqlx::query_as::<_, ExistingExtRow>(
            "SELECT id, thread_id,source_connector_id FROM memories WHERE memory_type = $1 AND external_id = $2 LIMIT 1 FOR UPDATE",
        )
        .bind(memory_type)
        .bind(eid)
        .fetch_optional(&mut *tx)
        .await?
        {
            // A provider can start retaining files after the message was
            // first synced. Never attach to another connector's record.
            if !attachments.is_empty() {
                if existing.source_connector_id != input.source_connector_id {
                    return Err(AppError::Conflict("External ID belongs to a different connector".into()));
                }
                crate::attachments::attach_all(&mut tx,existing.id,attachments).await?;
            }
            let mut refreshed = false;
            if let Some(job) = import {
                if existing.source_connector_id == Some(job.connector_id) {
                    refreshed = crate::connectors::history::revisit(
                        &mut tx, job, existing.id, input, &messages[0].1
                    ).await?;
                }
                crate::connectors::history::record(&mut tx, job, existing.id, false, refreshed).await?;
            }
            if import.is_some() || !attachments.is_empty() {
                tx.commit().await?;
                if refreshed {
                    state.worker_notify.notify_one();
                }
            } else {
                tx.rollback().await?;
            }
            return Ok((
                StoreTurnResult {
                    thread_id: existing.thread_id,
                    topic_id: topic.id,
                    memory_ids: vec![existing.id],
                    graph_nodes_upserted: 0,
                    graph_edges_upserted: 0,
                    latency_ms: start.elapsed().as_millis() as u64,
                    skipped: true,
                },
                None,
            ));
        }
    }

    // Resolve or create thread (race-safe for explicit thread_id, matching is_private on auto-reuse)
    let thread_id: Uuid = if let Some(tid) = input.thread_id {
        let title = input
            .thread_title
            .clone()
            .unwrap_or_else(|| format!("{} — {}", topic.name, date_bucket));
        let _ = sqlx::query(
            r#"
            INSERT INTO threads (id, topic_id, title, date_bucket, active_agents, last_agent, is_private, project_id, workspace_id)
            VALUES ($1, $2, $3, $4, ARRAY[$5]::text[], $5, $6, $7, $8)
            ON CONFLICT (id) DO NOTHING
            "#,
        )
        .bind(tid)
        .bind(topic.id)
        .bind(&title)
        .bind(date_bucket)
        .bind(source_agent)
        .bind(input.is_private)
        .bind(input.project_id)
        .bind(input.workspace_id)
        .execute(&mut *tx)
        .await?;
        tid
    } else if let Some(ref title) = input.thread_title {
        let existing: Option<Uuid> = sqlx::query_scalar(
            r#"
            SELECT id FROM threads
            WHERE topic_id = $1 AND date_bucket = $2 AND title = $3 AND is_private = $4
            ORDER BY updated_at DESC LIMIT 1
            "#,
        )
        .bind(topic.id)
        .bind(date_bucket)
        .bind(title.trim())
        .bind(input.is_private)
        .fetch_optional(&mut *tx)
        .await?;

        if let Some(id) = existing {
            id
        } else {
            sqlx::query_scalar(
                r#"
                INSERT INTO threads (topic_id, title, date_bucket, active_agents, last_agent, is_private, project_id, workspace_id)
                VALUES ($1, $2, $3, ARRAY[$4]::text[], $4, $5, $6, $7)
                RETURNING id
                "#,
            )
            .bind(topic.id)
            .bind(title.trim())
            .bind(date_bucket)
            .bind(source_agent)
            .bind(input.is_private)
            .bind(input.project_id)
            .bind(input.workspace_id)
            .fetch_one(&mut *tx)
            .await?
        }
    } else {
        let existing: Option<Uuid> = sqlx::query_scalar(
            r#"
            SELECT id FROM threads
            WHERE topic_id = $1 AND date_bucket = $2 AND is_private = $3
            ORDER BY updated_at DESC LIMIT 1
            "#,
        )
        .bind(topic.id)
        .bind(date_bucket)
        .bind(input.is_private)
        .fetch_optional(&mut *tx)
        .await?;

        if let Some(id) = existing {
            id
        } else {
            let title = format!("{} — {}", topic.name, date_bucket);
            sqlx::query_scalar(
                r#"
                INSERT INTO threads (topic_id, title, date_bucket, active_agents, last_agent, is_private, project_id, workspace_id)
                VALUES ($1, $2, $3, ARRAY[$4]::text[], $4, $5, $6, $7)
                RETURNING id
                "#,
            )
            .bind(topic.id)
            .bind(&title)
            .bind(date_bucket)
            .bind(source_agent)
            .bind(input.is_private)
            .bind(input.project_id)
            .bind(input.workspace_id)
            .fetch_one(&mut *tx)
            .await?
        }
    };

    // Lock the thread row FOR UPDATE before computing MAX(turn_index) + 1 so concurrent turns
    // get strictly monotonic turn_index values without races.
    sqlx::query_scalar::<_, Uuid>("SELECT id FROM threads WHERE id = $1 FOR UPDATE")
        .bind(thread_id)
        .fetch_one(&mut *tx)
        .await?;

    let mut next_turn: i32 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(turn_index), -1) + 1 FROM memories WHERE thread_id = $1",
    )
    .bind(thread_id)
    .fetch_one(&mut *tx)
    .await?;

    let mut memory_ids = Vec::with_capacity(messages.len());
    let base_summary = input.summary.clone().unwrap_or_default();
    let meta = input.metadata.clone().unwrap_or_else(|| json!({}));

    for (idx, (role, content)) in messages.iter().enumerate() {
        let mem_summary = if idx == messages.len() - 1 {
            base_summary.clone()
        } else {
            String::new()
        };
        let tokens = estimate_tokens(content);
        let turn_external_id = external_id.map(|eid| {
            if idx == 0 {
                eid.to_string()
            } else {
                format!("{eid}:turn:{idx}")
            }
        });

        let inserted_id: Option<Uuid> = sqlx::query_scalar(
            r#"
            INSERT INTO memories (
                thread_id, topic_id, date_bucket, role, content, summary,
                source_agent, model, turn_index, token_count, pinned, is_private,
                tags, metadata, memory_type, source_connector_id, external_id,
                project_id, workspace_id, embedding_status
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, 'pending')
            ON CONFLICT (memory_type, external_id) WHERE external_id IS NOT NULL DO NOTHING
            RETURNING id
            "#,
        )
        .bind(thread_id)
        .bind(topic.id)
        .bind(date_bucket)
        .bind(role)
        .bind(content)
        .bind(&mem_summary)
        .bind(source_agent)
        .bind(model)
        .bind(next_turn)
        .bind(tokens)
        .bind(input.pinned)
        .bind(input.is_private)
        .bind(&input.tags)
        .bind(&meta)
        .bind(memory_type)
        .bind(input.source_connector_id)
        .bind(&turn_external_id)
        .bind(input.project_id)
        .bind(input.workspace_id)
        .fetch_optional(&mut *tx)
        .await?;

        if let Some(mem_id) = inserted_id {
            memory_ids.push(mem_id);
            next_turn += 1;
        } else if idx == 0 {
            tx.rollback().await?;
            return Ok((
                StoreTurnResult {
                    thread_id,
                    topic_id: topic.id,
                    memory_ids: vec![],
                    graph_nodes_upserted: 0,
                    graph_edges_upserted: 0,
                    latency_ms: start.elapsed().as_millis() as u64,
                    skipped: true,
                },
                None,
            ));
        }
    }

    if memory_ids.is_empty() {
        tx.rollback().await?;
        return Ok((
            StoreTurnResult {
                thread_id,
                topic_id: topic.id,
                memory_ids: vec![],
                graph_nodes_upserted: 0,
                graph_edges_upserted: 0,
                latency_ms: start.elapsed().as_millis() as u64,
                skipped: true,
            },
            None,
        ));
    }

    let handoff = input.handoff.clone().unwrap_or_default();
    let new_goal = handoff.current_goal.filter(|s| !s.trim().is_empty());
    let new_summary = handoff
        .summary
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            if !base_summary.trim().is_empty() {
                Some(base_summary.clone())
            } else {
                None
            }
        });
    let new_decisions = handoff.key_decisions.map(|v| json!(v));
    let new_next_steps = handoff.open_next_steps.map(|v| json!(v));

    sqlx::query(
        r#"
        UPDATE threads
        SET
            last_agent = $2,
            active_agents = CASE
                WHEN NOT ($2 = ANY(active_agents)) THEN array_append(active_agents, $2)
                ELSE active_agents
            END,
            current_goal = COALESCE($3, current_goal),
            summary = COALESCE($4, summary),
            key_decisions = COALESCE($5, key_decisions),
            open_next_steps = COALESCE($6, open_next_steps),
            title = COALESCE($7, title),
            project_id = COALESCE($8, project_id),
            workspace_id = COALESCE($9, workspace_id),
            updated_at = now()
        WHERE id = $1
        "#,
    )
    .bind(thread_id)
    .bind(source_agent)
    .bind(&new_goal)
    .bind(&new_summary)
    .bind(&new_decisions)
    .bind(&new_next_steps)
    .bind(&input.thread_title)
    .bind(input.project_id)
    .bind(input.workspace_id)
    .execute(&mut *tx)
    .await?;

    crate::attachments::attach_all(&mut tx,memory_ids[0],attachments).await?;
    let primary_mem_id = *memory_ids.last().unwrap();
    let (graph_nodes_upserted, graph_edges_upserted) = upsert_graph_items(
        &mut tx,
        primary_mem_id,
        &input.entities,
        &input.relations,
        Some((&topic.slug, &topic.name)),
        Some(source_agent),
    )
    .await?;

    if let Some(job) = import {
        crate::connectors::history::record(&mut tx, job, primary_mem_id, true, false).await?;
    }
    tx.commit().await?;

    let latency_ms = start.elapsed().as_millis() as u64;
    Ok((
        StoreTurnResult {
            thread_id,
            topic_id: topic.id,
            memory_ids,
            graph_nodes_upserted,
            graph_edges_upserted,
            latency_ms,
            skipped: false,
        },
        Some(topic),
    ))
}

#[derive(sqlx::FromRow)]
struct ScoredId {
    id: Uuid,
    score: f64,
}

#[derive(sqlx::FromRow)]
struct ScoredNodeRow {
    id: Uuid,
    name: String,
    canonical_name: String,
    node_type: String,
    description: String,
    properties: Value,
    embedding_status: String,
    mention_count: i32,
    first_seen: chrono::DateTime<Utc>,
    last_seen: chrono::DateTime<Utc>,
    distance: f64,
}

#[derive(sqlx::FromRow)]
struct EnrichedMemoryRow {
    id: Uuid,
    thread_id: Uuid,
    topic_id: Option<Uuid>,
    date_bucket: NaiveDate,
    role: String,
    content: String,
    summary: String,
    source_agent: String,
    model: String,
    turn_index: i32,
    token_count: i32,
    pinned: bool,
    is_private: bool,
    tags: Vec<String>,
    metadata: Value,
    memory_type: String,
    source_connector_id: Option<Uuid>,
    external_id: Option<String>,
    project_id: Option<Uuid>,
    workspace_id: Option<Uuid>,
    embedding_status: String,
    embedding_error: Option<String>,
    created_at: chrono::DateTime<Utc>,
    updated_at: chrono::DateTime<Utc>,
    thread_title: String,
    topic_name: String,
    topic_slug: String,
    topic_color: String,
}

pub async fn hybrid_search(state: &AppState, req: SearchRequest) -> AppResult<SearchResponse> {
    let limit = req.limit.unwrap_or(10).clamp(1, 100);
    let candidate_limit = (limit * 4).clamp(20, 200);
    let search_list_size = (candidate_limit * 2).max(100);
    let mode = req.mode.trim().to_lowercase();
    let query_text = req.query.trim();
    let date_from = parse_date_opt(req.date_from.as_deref());
    let date_to = parse_date_opt(req.date_to.as_deref());
    let agent_filter = req
        .agent
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    let memory_type_filter = req
        .memory_type
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    // Pre-resolve topic_filter -> Option<Uuid> to eliminate LEFT JOIN topics from DiskANN query
    let topic_id_filter: Option<Uuid> =
        if let Some(raw_topic) = req.topic.as_deref().filter(|s| !s.trim().is_empty()) {
            let slug = slugify(raw_topic);
            let lower = raw_topic.trim().to_lowercase();
            let resolved: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM topics WHERE slug = $1 OR lower(name) = $2 LIMIT 1",
            )
            .bind(&slug)
            .bind(&lower)
            .fetch_optional(&state.pool)
            .await?;
            match resolved {
                Some(id) => Some(id),
                None => {
                    return Ok(SearchResponse {
                        results: vec![],
                        matched_nodes: vec![],
                    });
                }
            }
        } else {
            None
        };

    let use_vector = mode == "hybrid" || mode == "vector";
    let use_keyword = mode == "hybrid" || mode == "keyword";
    let use_graph = mode == "hybrid" || mode == "graph";

    let query_vec: Option<Vector> = if (use_vector || use_graph) && !query_text.is_empty() {
        match state.embeddings.embed_one(query_text).await {
            Ok(v) => Some(Vector::from(v)),
            Err(e) => {
                tracing::warn!(error = %e, "Query embedding failed; falling back to keyword/graph");
                None
            }
        }
    } else {
        None
    };

    let mut vec_scores: HashMap<Uuid, (usize, f64)> = HashMap::new();
    let mut fts_scores: HashMap<Uuid, (usize, f64)> = HashMap::new();
    let mut graph_scores: HashMap<Uuid, (usize, f64)> = HashMap::new();

    // 1. Pure DiskANN vector search (no JOIN, inside READ ONLY tx with query_search_list_size)
    if use_vector {
        if let Some(ref qv) = query_vec {
            let mut rtx = state.pool.begin().await?;
            let _ = sqlx::query("SET TRANSACTION READ ONLY")
                .execute(&mut *rtx)
                .await;
            let _ = sqlx::query(&format!(
                "SET LOCAL diskann.query_search_list_size = {search_list_size}"
            ))
            .execute(&mut *rtx)
            .await;

            let rows = sqlx::query_as::<_, ScoredId>(
                r#"
                SELECT m.id, GREATEST(0.0, 1.0 - (m.embedding <=> $1))::float8 AS score
                FROM memories m
                WHERE m.embedding IS NOT NULL
                  AND ($2::bool OR NOT m.is_private)
                  AND ($3::text IS NULL OR lower(m.source_agent) = $3)
                  AND ($4::uuid IS NULL OR m.topic_id = $4)
                  AND ($5::date IS NULL OR m.date_bucket >= $5)
                  AND ($6::date IS NULL OR m.date_bucket <= $6)
                  AND (NOT $7::bool OR m.pinned)
                  AND ($9::text IS NULL OR m.memory_type = $9)
                ORDER BY m.embedding <=> $1 ASC
                LIMIT $8
                "#,
            )
            .bind(qv)
            .bind(req.include_private)
            .bind(&agent_filter)
            .bind(topic_id_filter)
            .bind(date_from)
            .bind(date_to)
            .bind(req.pinned_only)
            .bind(candidate_limit)
            .bind(&memory_type_filter)
            .fetch_all(&mut *rtx)
            .await?;

            let _ = rtx.commit().await;

            for (idx, r) in rows.into_iter().enumerate() {
                vec_scores.insert(r.id, (idx + 1, r.score.clamp(0.0, 1.0)));
            }
        }
    }

    // 2. Clean GIN FTS query (uses idx_memories_search_tsv) + separate escaped-wildcard ILIKE fallback
    if use_keyword && !query_text.is_empty() {
        let escaped = format!("%{}%", escape_like_pattern(query_text));
        let mut rows = sqlx::query_as::<_, ScoredId>(
            r#"
            SELECT m.id,
                   (
                       COALESCE(ts_rank_cd(m.search_tsv, websearch_to_tsquery('english', $1))::float8, 0.0)
                       + CASE WHEN m.content ILIKE $9 ESCAPE '\' OR m.summary ILIKE $9 ESCAPE '\' THEN 0.85::float8 ELSE 0.0::float8 END
                   ) AS score
            FROM memories m
            WHERE m.search_tsv @@ websearch_to_tsquery('english', $1)
              AND ($2::bool OR NOT m.is_private)
              AND ($3::text IS NULL OR lower(m.source_agent) = $3)
              AND ($4::uuid IS NULL OR m.topic_id = $4)
              AND ($5::date IS NULL OR m.date_bucket >= $5)
              AND ($6::date IS NULL OR m.date_bucket <= $6)
              AND (NOT $7::bool OR m.pinned)
              AND ($10::text IS NULL OR m.memory_type = $10)
            ORDER BY score DESC, m.created_at DESC
            LIMIT $8
            "#,
        )
        .bind(query_text)
        .bind(req.include_private)
        .bind(&agent_filter)
        .bind(topic_id_filter)
        .bind(date_from)
        .bind(date_to)
        .bind(req.pinned_only)
        .bind(candidate_limit)
        .bind(&escaped)
        .bind(&memory_type_filter)
        .fetch_all(&state.pool)
        .await?;

        if (rows.len() as i64) < limit {
            let existing_ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
            let fallback_rows = sqlx::query_as::<_, ScoredId>(
                r#"
                SELECT m.id, 0.85::float8 AS score
                FROM memories m
                WHERE (m.content ILIKE $1 ESCAPE '\' OR m.summary ILIKE $1 ESCAPE '\')
                  AND NOT (m.id = ANY($9))
                  AND ($2::bool OR NOT m.is_private)
                  AND ($3::text IS NULL OR lower(m.source_agent) = $3)
                  AND ($4::uuid IS NULL OR m.topic_id = $4)
                  AND ($5::date IS NULL OR m.date_bucket >= $5)
                  AND ($6::date IS NULL OR m.date_bucket <= $6)
                  AND (NOT $7::bool OR m.pinned)
                  AND ($10::text IS NULL OR m.memory_type = $10)
                ORDER BY m.created_at DESC
                LIMIT $8
                "#,
            )
            .bind(&escaped)
            .bind(req.include_private)
            .bind(&agent_filter)
            .bind(topic_id_filter)
            .bind(date_from)
            .bind(date_to)
            .bind(req.pinned_only)
            .bind(limit)
            .bind(&existing_ids)
            .bind(&memory_type_filter)
            .fetch_all(&state.pool)
            .await?;

            rows.extend(fallback_rows);
            rows.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
        }

        for (idx, r) in rows.into_iter().enumerate() {
            let normalized = normalize_fts_score(r.score);
            fts_scores.insert(r.id, (idx + 1, normalized));
        }
    }

    // 3. Graph neighborhood boost & matched_nodes (split lexical + pure DiskANN KNN!)
    let mut matched_nodes: Vec<GraphNodeDto> = Vec::new();
    if use_graph && !query_text.is_empty() {
        let escaped = format!("%{}%", escape_like_pattern(query_text));
        let words: Vec<String> = query_text
            .split(|c: char| !c.is_alphanumeric() && c != '-' && c != '_')
            .filter(|w| w.len() >= 3)
            .map(|w| w.to_lowercase())
            .take(8)
            .collect();

        let lexical_nodes = sqlx::query_as::<_, GraphNodeDto>(
            r#"
            SELECT id, name, canonical_name, node_type, description, properties,
                   embedding_status, mention_count, first_seen, last_seen
            FROM graph_nodes
            WHERE name ILIKE $1 ESCAPE '\'
               OR canonical_name = ANY($2)
               OR description ILIKE $1 ESCAPE '\'
            ORDER BY
                CASE WHEN name ILIKE $1 ESCAPE '\' THEN 0 ELSE 1 END,
                mention_count DESC
            LIMIT 12
            "#,
        )
        .bind(&escaped)
        .bind(&words)
        .fetch_all(&state.pool)
        .await?;

        let mut seen_node_ids: HashSet<Uuid> = HashSet::new();
        for n in lexical_nodes {
            if seen_node_ids.insert(n.id) {
                matched_nodes.push(n);
            }
        }

        if let Some(ref qv) = query_vec {
            let mut rtx = state.pool.begin().await?;
            let _ = sqlx::query("SET TRANSACTION READ ONLY")
                .execute(&mut *rtx)
                .await;
            let _ = sqlx::query("SET LOCAL diskann.query_search_list_size = 100")
                .execute(&mut *rtx)
                .await;

            let knn_nodes = sqlx::query_as::<_, ScoredNodeRow>(
                r#"
                SELECT id, name, canonical_name, node_type, description, properties,
                       embedding_status, mention_count, first_seen, last_seen,
                       (embedding <=> $1)::float8 AS distance
                FROM graph_nodes
                WHERE embedding IS NOT NULL
                ORDER BY embedding <=> $1 ASC
                LIMIT 24
                "#,
            )
            .bind(qv)
            .fetch_all(&mut *rtx)
            .await?;

            let _ = rtx.commit().await;

            for n in knn_nodes {
                if n.distance < 0.42 && matched_nodes.len() < 12 && seen_node_ids.insert(n.id) {
                    matched_nodes.push(GraphNodeDto {
                        id: n.id,
                        name: n.name,
                        canonical_name: n.canonical_name,
                        node_type: n.node_type,
                        description: n.description,
                        properties: n.properties,
                        embedding_status: n.embedding_status,
                        mention_count: n.mention_count,
                        first_seen: n.first_seen,
                        last_seen: n.last_seen,
                    });
                }
            }
        }

        if !matched_nodes.is_empty() {
            let seed_ids: Vec<Uuid> = matched_nodes.iter().map(|n| n.id).collect();
            let rows = sqlx::query_as::<_, ScoredId>(
                r#"
                WITH neighbor_nodes AS (
                    SELECT unnest($1::uuid[]) AS node_id, 1.0::float8 AS weight
                    UNION ALL
                    SELECT e.target_id AS node_id, 0.55::float8 AS weight
                    FROM graph_edges e WHERE e.source_id = ANY($1)
                    UNION ALL
                    SELECT e.source_id AS node_id, 0.55::float8 AS weight
                    FROM graph_edges e WHERE e.target_id = ANY($1)
                ),
                node_weights AS (
                    SELECT node_id, MAX(weight) AS weight FROM neighbor_nodes GROUP BY node_id
                )
                SELECT m.id, LEAST(1.0, SUM(nw.weight) / 1.5)::float8 AS score
                FROM memory_entities me
                JOIN node_weights nw ON nw.node_id = me.node_id
                JOIN memories m ON m.id = me.memory_id
                WHERE ($2::bool OR NOT m.is_private)
                  AND ($3::text IS NULL OR lower(m.source_agent) = $3)
                  AND ($4::uuid IS NULL OR m.topic_id = $4)
                  AND ($5::date IS NULL OR m.date_bucket >= $5)
                  AND ($6::date IS NULL OR m.date_bucket <= $6)
                  AND (NOT $7::bool OR m.pinned)
                  AND ($9::text IS NULL OR m.memory_type = $9)
                GROUP BY m.id
                ORDER BY score DESC
                LIMIT $8
                "#,
            )
            .bind(&seed_ids)
            .bind(req.include_private)
            .bind(&agent_filter)
            .bind(topic_id_filter)
            .bind(date_from)
            .bind(date_to)
            .bind(req.pinned_only)
            .bind(candidate_limit)
            .bind(&memory_type_filter)
            .fetch_all(&state.pool)
            .await?;

            for (idx, r) in rows.into_iter().enumerate() {
                graph_scores.insert(r.id, (idx + 1, r.score.clamp(0.0, 1.0)));
            }
        }
    }

    let mut all_ids: HashSet<Uuid> = HashSet::new();
    all_ids.extend(vec_scores.keys().copied());
    all_ids.extend(fts_scores.keys().copied());
    all_ids.extend(graph_scores.keys().copied());

    if all_ids.is_empty() && query_text.is_empty() {
        let rows = sqlx::query_as::<_, EnrichedMemoryRow>(
            r#"
            SELECT m.id, m.thread_id, m.topic_id, m.date_bucket, m.role, m.content, m.summary,
                   m.source_agent, m.model, m.turn_index, m.token_count, m.pinned, m.is_private,
                   m.tags, m.metadata, m.memory_type, m.source_connector_id, m.external_id,
                   m.project_id, m.workspace_id, m.embedding_status, m.embedding_error,
                   m.created_at, m.updated_at,
                   COALESCE(th.title, 'Untitled') AS thread_title,
                   COALESCE(t.name, 'General') AS topic_name,
                   COALESCE(t.slug, 'general') AS topic_slug,
                   COALESCE(t.color, '#6366f1') AS topic_color
            FROM memories m
            LEFT JOIN threads th ON th.id = m.thread_id
            LEFT JOIN topics t ON t.id = m.topic_id
            WHERE ($1::bool OR NOT m.is_private)
              AND ($2::text IS NULL OR lower(m.source_agent) = $2)
              AND ($3::uuid IS NULL OR m.topic_id = $3)
              AND ($4::date IS NULL OR m.date_bucket >= $4)
              AND ($5::date IS NULL OR m.date_bucket <= $5)
              AND (NOT $6::bool OR m.pinned)
              AND ($8::text IS NULL OR m.memory_type = $8)
            ORDER BY m.created_at DESC
            LIMIT $7
            "#,
        )
        .bind(req.include_private)
        .bind(&agent_filter)
        .bind(topic_id_filter)
        .bind(date_from)
        .bind(date_to)
        .bind(req.pinned_only)
        .bind(limit)
        .bind(&memory_type_filter)
        .fetch_all(&state.pool)
        .await?;

        let results = rows
            .into_iter()
            .map(|r| to_search_hit(r, 0.0, 0.0, 0.0, 0.5))
            .collect();
        return Ok(SearchResponse {
            results,
            matched_nodes,
        });
    }

    if all_ids.is_empty() {
        return Ok(SearchResponse {
            results: vec![],
            matched_nodes,
        });
    }

    let mut ranked: Vec<(Uuid, f64, f64, f64, f64)> = all_ids
        .into_iter()
        .map(|id| {
            let (vr, vs) = vec_scores.get(&id).copied().unwrap_or((0, 0.0));
            let (fr, fs) = fts_scores.get(&id).copied().unwrap_or((0, 0.0));
            let (gr, gs) = graph_scores.get(&id).copied().unwrap_or((0, 0.0));

            let combined = combine_hybrid_score(vr, vs, fr, fs, gr, gs);
            (id, vs, fs, gs, combined)
        })
        .collect();

    ranked.sort_by(|a, b| b.4.partial_cmp(&a.4).unwrap_or(std::cmp::Ordering::Equal));
    ranked.truncate(limit as usize);

    let top_ids: Vec<Uuid> = ranked.iter().map(|r| r.0).collect();
    let rows = sqlx::query_as::<_, EnrichedMemoryRow>(
        r#"
        SELECT m.id, m.thread_id, m.topic_id, m.date_bucket, m.role, m.content, m.summary,
               m.source_agent, m.model, m.turn_index, m.token_count, m.pinned, m.is_private,
               m.tags, m.metadata, m.memory_type, m.source_connector_id, m.external_id,
               m.project_id, m.workspace_id, m.embedding_status, m.embedding_error,
               m.created_at, m.updated_at,
               COALESCE(th.title, 'Untitled') AS thread_title,
               COALESCE(t.name, 'General') AS topic_name,
               COALESCE(t.slug, 'general') AS topic_slug,
               COALESCE(t.color, '#6366f1') AS topic_color
        FROM memories m
        LEFT JOIN threads th ON th.id = m.thread_id
        LEFT JOIN topics t ON t.id = m.topic_id
        WHERE m.id = ANY($1)
        "#,
    )
    .bind(&top_ids)
    .fetch_all(&state.pool)
    .await?;

    let mut row_map: HashMap<Uuid, EnrichedMemoryRow> =
        rows.into_iter().map(|r| (r.id, r)).collect();

    let mut results = Vec::with_capacity(ranked.len());
    for (id, vs, fs, gs, combined) in ranked {
        if let Some(row) = row_map.remove(&id) {
            results.push(to_search_hit(row, vs, fs, gs, combined));
        }
    }

    Ok(SearchResponse {
        results,
        matched_nodes,
    })
}

fn normalize_fts_score(raw: f64) -> f64 {
    if raw <= 0.0 {
        0.0
    } else {
        (raw / (raw + 0.06)).clamp(0.0, 1.0)
    }
}

fn combine_hybrid_score(
    vr: usize,
    vs: f64,
    fr: usize,
    fs: f64,
    gr: usize,
    gs: f64,
) -> f64 {
    let k = 60.0_f64;
    let rrf_v = if vr > 0 { 1.0 / (k + vr as f64) } else { 0.0 };
    let rrf_f = if fr > 0 { 1.0 / (k + fr as f64) } else { 0.0 };
    let rrf_g = if gr > 0 { 1.0 / (k + gr as f64) } else { 0.0 };

    let vs_cal = if vr > 0 {
        ((vs - 0.45) / 0.55).clamp(0.0, 1.0)
    } else {
        0.0
    };

    let rrf_raw = rrf_v * 1.15 + rrf_f * 1.45 + rrf_g * 0.75;
    let max_rrf = (1.15 + 1.45 + 0.75) / (k + 1.0);
    let rrf_norm = (rrf_raw / max_rrf).clamp(0.0, 1.0);
    let score_blend = (vs_cal * 0.35 + fs * 0.50 + gs * 0.15).clamp(0.0, 1.0);
    (rrf_norm * 0.50 + score_blend * 0.50).clamp(0.0, 1.0)
}

fn to_search_hit(
    r: EnrichedMemoryRow,
    vector_score: f64,
    fts_score: f64,
    graph_score: f64,
    combined_score: f64,
) -> SearchHit {
    SearchHit {
        memory: Memory {
            id: r.id,
            thread_id: r.thread_id,
            topic_id: r.topic_id,
            date_bucket: r.date_bucket,
            role: r.role,
            content: r.content,
            summary: r.summary,
            source_agent: r.source_agent,
            model: r.model,
            turn_index: r.turn_index,
            token_count: r.token_count,
            pinned: r.pinned,
            is_private: r.is_private,
            tags: r.tags,
            metadata: r.metadata,
            memory_type: r.memory_type,
            source_connector_id: r.source_connector_id,
            external_id: r.external_id,
            project_id: r.project_id,
            workspace_id: r.workspace_id,
            embedding_status: r.embedding_status,
            embedding_error: r.embedding_error,
            created_at: r.created_at,
            updated_at: r.updated_at,
        },
        thread_title: r.thread_title,
        topic_name: r.topic_name,
        topic_slug: r.topic_slug,
        topic_color: r.topic_color,
        vector_score,
        fts_score,
        graph_score,
        combined_score,
    }
}

pub async fn resume_handoff(state: &AppState, input: ResumeInput) -> AppResult<ResumeResponse> {
    let recent_limit = input.recent_turns.unwrap_or(8).clamp(1, 50);
    let date_filter = parse_date_opt(input.date.as_deref());

    let thread: Option<Thread> = if let Some(tid) = input.thread_id {
        sqlx::query_as::<_, Thread>(
            r#"
            SELECT id, topic_id, title, date_bucket, summary, current_goal, key_decisions,
                   open_next_steps, active_agents, last_agent, is_private, metadata, created_at, updated_at
            FROM threads
            WHERE id = $1 AND ($2::bool OR NOT is_private)
            "#,
        )
        .bind(tid)
        .bind(input.include_private)
        .fetch_optional(&state.pool)
        .await?
    } else if let Some(ref topic_str) = input.topic.as_deref().filter(|s| !s.trim().is_empty()) {
        let slug = slugify(topic_str);
        let pattern = format!("%{}%", escape_like_pattern(topic_str.trim()));
        sqlx::query_as::<_, Thread>(
            r#"
            SELECT th.id, th.topic_id, th.title, th.date_bucket, th.summary, th.current_goal,
                   th.key_decisions, th.open_next_steps, th.active_agents, th.last_agent,
                   th.is_private, th.metadata, th.created_at, th.updated_at
            FROM threads th
            LEFT JOIN topics t ON t.id = th.topic_id
            WHERE (t.slug = $1 OR t.name ILIKE $2 ESCAPE '\' OR th.title ILIKE $2 ESCAPE '\')
              AND ($3::date IS NULL OR th.date_bucket = $3)
              AND ($4::bool OR NOT th.is_private)
            ORDER BY th.updated_at DESC
            LIMIT 1
            "#,
        )
        .bind(&slug)
        .bind(&pattern)
        .bind(date_filter)
        .bind(input.include_private)
        .fetch_optional(&state.pool)
        .await?
    } else if let Some(ref q) = input.query.as_deref().filter(|s| !s.trim().is_empty()) {
        let search = hybrid_search(
            state,
            SearchRequest {
                query: q.to_string(),
                mode: "hybrid".into(),
                agent: None,
                topic: None,
                date_from: input.date.clone(),
                date_to: input.date.clone(),
                pinned_only: false,
                include_private: input.include_private,
                limit: Some(5),
                memory_type: None,
            },
        )
        .await?;
        let mut found = None;
        for hit in &search.results {
            if let Some(th) = sqlx::query_as::<_, Thread>(
                r#"
                SELECT id, topic_id, title, date_bucket, summary, current_goal, key_decisions,
                       open_next_steps, active_agents, last_agent, is_private, metadata, created_at, updated_at
                FROM threads
                WHERE id = $1 AND ($2::bool OR NOT is_private)
                "#,
            )
            .bind(hit.memory.thread_id)
            .bind(input.include_private)
            .fetch_optional(&state.pool)
            .await?
            {
                found = Some(th);
                break;
            }
        }
        found
    } else if let Some(d) = date_filter {
        sqlx::query_as::<_, Thread>(
            r#"
            SELECT id, topic_id, title, date_bucket, summary, current_goal, key_decisions,
                   open_next_steps, active_agents, last_agent, is_private, metadata, created_at, updated_at
            FROM threads
            WHERE date_bucket = $1 AND ($2::bool OR NOT is_private)
            ORDER BY updated_at DESC
            LIMIT 1
            "#,
        )
        .bind(d)
        .bind(input.include_private)
        .fetch_optional(&state.pool)
        .await?
    } else {
        sqlx::query_as::<_, Thread>(
            r#"
            SELECT id, topic_id, title, date_bucket, summary, current_goal, key_decisions,
                   open_next_steps, active_agents, last_agent, is_private, metadata, created_at, updated_at
            FROM threads
            WHERE ($1::bool OR NOT is_private)
            ORDER BY updated_at DESC
            LIMIT 1
            "#,
        )
        .bind(input.include_private)
        .fetch_optional(&state.pool)
        .await?
    };

    let thread =
        thread.ok_or_else(|| AppError::NotFound("No matching thread found to resume".into()))?;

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

    let mut recent_memories = sqlx::query_as::<_, Memory>(
        r#"
        SELECT id, thread_id, topic_id, date_bucket, role, content, summary, source_agent,
               model, turn_index, token_count, pinned, is_private, tags, metadata,
               memory_type, source_connector_id, external_id, project_id, workspace_id,
               embedding_status, embedding_error, created_at, updated_at
        FROM memories
        WHERE thread_id = $1 AND ($2::bool OR NOT is_private)
        ORDER BY turn_index DESC, created_at DESC
        LIMIT $3
        "#,
    )
    .bind(thread.id)
    .bind(input.include_private)
    .bind(recent_limit)
    .fetch_all(&state.pool)
    .await?;
    recent_memories.reverse();

    let mem_ids: Vec<Uuid> = recent_memories.iter().map(|m| m.id).collect();
    let (graph_nodes, graph_edges) = if !mem_ids.is_empty() {
        let nodes = sqlx::query_as::<_, GraphNodeDto>(
            r#"
            SELECT DISTINCT gn.id, gn.name, gn.canonical_name, gn.node_type, gn.description,
                   gn.properties, gn.embedding_status, gn.mention_count, gn.first_seen, gn.last_seen
            FROM memory_entities me
            JOIN graph_nodes gn ON gn.id = me.node_id
            WHERE me.memory_id = ANY($1)
            ORDER BY gn.mention_count DESC
            LIMIT 40
            "#,
        )
        .bind(&mem_ids)
        .fetch_all(&state.pool)
        .await?;

        let node_ids: Vec<Uuid> = nodes.iter().map(|n| n.id).collect();
        let edges = if !node_ids.is_empty() {
            sqlx::query_as::<_, GraphEdgeDto>(
                r#"
                SELECT id, source_id, target_id, relation, weight, evidence_memory_id, properties, created_at
                FROM graph_edges
                WHERE source_id = ANY($1) AND target_id = ANY($1)
                ORDER BY weight DESC
                LIMIT 60
                "#,
            )
            .bind(&node_ids)
            .fetch_all(&state.pool)
            .await?
        } else {
            vec![]
        };
        (nodes, edges)
    } else {
        (vec![], vec![])
    };

    let handoff_brief = format_handoff_brief(
        &thread,
        topic.as_ref(),
        &recent_memories,
        &graph_nodes,
        &graph_edges,
        input.target_agent.as_deref(),
    );

    Ok(ResumeResponse {
        thread,
        topic,
        recent_memories,
        graph_nodes,
        graph_edges,
        handoff_brief,
    })
}

pub fn format_handoff_brief(
    thread: &Thread,
    topic: Option<&Topic>,
    memories: &[Memory],
    nodes: &[GraphNodeDto],
    edges: &[GraphEdgeDto],
    target_agent: Option<&str>,
) -> String {
    let mut out = String::new();
    let topic_label = topic.map(|t| t.name.as_str()).unwrap_or("General");
    let agents_trail = if thread.active_agents.is_empty() {
        thread.last_agent.clone()
    } else {
        thread.active_agents.join(" → ")
    };

    out.push_str(&format!("# Cross-Agent Handoff Brief: {}\n\n", thread.title));
    out.push_str(&format!("- **Thread ID**: `{}`\n", thread.id));
    out.push_str(&format!("- **Topic**: `{}`\n", topic_label));
    out.push_str(&format!("- **Date**: `{}`\n", thread.date_bucket));
    out.push_str(&format!("- **Agent Provenance**: {}\n", agents_trail));
    if let Some(target) = target_agent.filter(|s| !s.trim().is_empty()) {
        out.push_str(&format!("- **Continuing As**: `{}`\n", target));
    }
    out.push('\n');

    if !thread.current_goal.trim().is_empty() {
        out.push_str(&format!("## Current Goal\n{}\n\n", thread.current_goal.trim()));
    }
    if !thread.summary.trim().is_empty() {
        out.push_str(&format!("## Rolling Summary\n{}\n\n", thread.summary.trim()));
    }

    if let Some(arr) = thread.key_decisions.as_array() {
        if !arr.is_empty() {
            out.push_str("## Key Decisions\n");
            for item in arr {
                if let Some(s) = item.as_str() {
                    out.push_str(&format!("- {}\n", s));
                }
            }
            out.push('\n');
        }
    }

    if let Some(arr) = thread.open_next_steps.as_array() {
        if !arr.is_empty() {
            out.push_str("## Open Next Steps\n");
            for item in arr {
                if let Some(s) = item.as_str() {
                    out.push_str(&format!("- [ ] {}\n", s));
                }
            }
            out.push('\n');
        }
    }

    if !nodes.is_empty() {
        let name_by_id: HashMap<Uuid, &str> =
            nodes.iter().map(|n| (n.id, n.name.as_str())).collect();
        out.push_str("## Connected Knowledge Graph\n");
        for n in nodes.iter().take(15) {
            if n.description.is_empty() {
                out.push_str(&format!("- **{}** (`{}`)\n", n.name, n.node_type));
            } else {
                out.push_str(&format!(
                    "- **{}** (`{}`): {}\n",
                    n.name, n.node_type, n.description
                ));
            }
        }
        if !edges.is_empty() {
            out.push_str("\n**Relations:**\n");
            for e in edges.iter().take(20) {
                if let (Some(src), Some(tgt)) =
                    (name_by_id.get(&e.source_id), name_by_id.get(&e.target_id))
                {
                    out.push_str(&format!("- `{}` —[{}]-> `{}`\n", src, e.relation, tgt));
                }
            }
        }
        out.push('\n');
    }

    if !memories.is_empty() {
        out.push_str("## Recent Verbatim Turns\n");
        for m in memories {
            let model_tag = if m.model.is_empty() {
                String::new()
            } else {
                format!(" ({})", m.model)
            };
            out.push_str(&format!(
                "### [{} | {}{}] {}\n{}\n\n",
                m.source_agent,
                m.role,
                model_tag,
                m.created_at.format("%Y-%m-%d %H:%M UTC"),
                m.content
            ));
        }
    }

    out.push_str(&format!(
        "---\n*Continue seamlessly from here. After responding, persist your turn via `memory_store_turn` with `thread_id: \"{}\"` and updated handoff state.*\n",
        thread.id
    ));

    out
}

pub async fn graph_query(state: &AppState, input: GraphQueryInput) -> AppResult<GraphQueryResponse> {
    let hops = input.hops.or(input.depth).unwrap_or(2).clamp(1, 3);
    let limit = input.limit.unwrap_or(80).clamp(1, 300);

    let seed_ids: Vec<Uuid> = if let Some(nid) = input.node_id {
        vec![nid]
    } else if let Some(ref entity) = input.entity.as_deref().filter(|s| !s.trim().is_empty()) {
        let canon = canonicalize(entity);
        let pattern = format!("%{}%", escape_like_pattern(entity.trim()));
        sqlx::query_scalar(
            r#"
            SELECT id FROM graph_nodes
            WHERE canonical_name = $1 OR name ILIKE $2 ESCAPE '\' OR description ILIKE $2 ESCAPE '\'
            ORDER BY CASE WHEN canonical_name = $1 THEN 0 ELSE 1 END, mention_count DESC
            LIMIT 10
            "#,
        )
        .bind(&canon)
        .bind(&pattern)
        .fetch_all(&state.pool)
        .await?
    } else if let Some(ref topic) = input.topic.as_deref().filter(|s| !s.trim().is_empty()) {
        let slug = slugify(topic);
        let pattern = format!("%{}%", escape_like_pattern(topic.trim()));
        sqlx::query_scalar(
            r#"
            SELECT id FROM graph_nodes
            WHERE node_type = 'topic' AND (canonical_name = $1 OR name ILIKE $2 ESCAPE '\' OR properties->>'slug' = $1)
            LIMIT 10
            "#,
        )
        .bind(&slug)
        .bind(&pattern)
        .fetch_all(&state.pool)
        .await?
    } else if let Some(ref agent) = input.agent.as_deref().filter(|s| !s.trim().is_empty()) {
        let canon = canonicalize(agent);
        sqlx::query_scalar(
            "SELECT id FROM graph_nodes WHERE node_type = 'agent' AND canonical_name = $1 LIMIT 5",
        )
        .bind(&canon)
        .fetch_all(&state.pool)
        .await?
    } else {
        sqlx::query_scalar(
            "SELECT id FROM graph_nodes ORDER BY mention_count DESC, last_seen DESC LIMIT 15",
        )
        .fetch_all(&state.pool)
        .await?
    };

    if seed_ids.is_empty() {
        return Ok(GraphQueryResponse {
            nodes: vec![],
            edges: vec![],
            evidence_memories: vec![],
        });
    }

    // Index-friendly multi-hop recursive CTE with split outgoing/incoming joins + cycle prevention
    let nodes = sqlx::query_as::<_, GraphNodeDto>(
        r#"
        WITH RECURSIVE walk(node_id, depth, path) AS (
            SELECT s.id, 0 AS depth, ARRAY[s.id] AS path
            FROM unnest($1::uuid[]) AS s(id)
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
        ORDER BY u.min_depth ASC, gn.mention_count DESC
        LIMIT $3
        "#,
    )
    .bind(&seed_ids)
    .bind(hops)
    .bind(limit)
    .fetch_all(&state.pool)
    .await?;

    let node_ids: Vec<Uuid> = nodes.iter().map(|n| n.id).collect();
    let edges = sqlx::query_as::<_, GraphEdgeDto>(
        r#"
        SELECT id, source_id, target_id, relation, weight, evidence_memory_id, properties, created_at
        FROM graph_edges
        WHERE source_id = ANY($1) AND target_id = ANY($1)
        ORDER BY weight DESC
        LIMIT 300
        "#,
    )
    .bind(&node_ids)
    .fetch_all(&state.pool)
    .await?;

    let evidence_memories = sqlx::query_as::<_, Memory>(
        r#"
        SELECT DISTINCT m.id, m.thread_id, m.topic_id, m.date_bucket, m.role, m.content, m.summary,
               m.source_agent, m.model, m.turn_index, m.token_count, m.pinned, m.is_private,
               m.tags, m.metadata, m.memory_type, m.source_connector_id, m.external_id,
               m.project_id, m.workspace_id, m.embedding_status, m.embedding_error, m.created_at, m.updated_at
        FROM memory_entities me
        JOIN memories m ON m.id = me.memory_id
        WHERE me.node_id = ANY($1) AND NOT m.is_private
        ORDER BY m.created_at DESC
        LIMIT 25
        "#,
    )
    .bind(&node_ids)
    .fetch_all(&state.pool)
    .await?;

    Ok(GraphQueryResponse {
        nodes,
        edges,
        evidence_memories,
    })
}

pub async fn update_thread_handoff(
    state: &AppState,
    thread_id: Uuid,
    title: Option<String>,
    current_goal: Option<String>,
    key_decisions: Option<Value>,
    open_next_steps: Option<Value>,
    summary: Option<String>,
    is_private: Option<bool>,
) -> AppResult<Thread> {
    let thread = sqlx::query_as::<_, Thread>(
        r#"
        UPDATE threads
        SET
            title = COALESCE($2, title),
            current_goal = COALESCE($3, current_goal),
            key_decisions = COALESCE($4, key_decisions),
            open_next_steps = COALESCE($5, open_next_steps),
            summary = COALESCE($6, summary),
            is_private = COALESCE($7, is_private),
            updated_at = now()
        WHERE id = $1
        RETURNING id, topic_id, title, date_bucket, summary, current_goal, key_decisions,
                  open_next_steps, active_agents, last_agent, is_private, metadata, created_at, updated_at
        "#,
    )
    .bind(thread_id)
    .bind(title)
    .bind(current_goal)
    .bind(key_decisions)
    .bind(open_next_steps)
    .bind(summary)
    .bind(is_private)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Thread not found".into()))?;

    record_and_broadcast(
        &state.pool,
        &state.ws,
        "handoff_updated",
        &thread.last_agent,
        &format!("Updated handoff for '{}'", thread.title),
        json!({ "thread_id": thread.id }),
    )
    .await;

    Ok(thread)
}

pub async fn merge_threads(
    state: &AppState,
    target_thread_id: Uuid,
    source_thread_ids: &[Uuid],
    new_title: Option<String>,
) -> AppResult<Thread> {
    let sources: Vec<Uuid> = source_thread_ids
        .iter()
        .copied()
        .filter(|id| *id != target_thread_id)
        .collect();
    if sources.is_empty() {
        return Err(AppError::BadRequest(
            "Provide at least one source_thread_id distinct from target_thread_id".into(),
        ));
    }

    let mut all_thread_ids: Vec<Uuid> = Vec::with_capacity(sources.len() + 1);
    all_thread_ids.push(target_thread_id);
    all_thread_ids.extend_from_slice(&sources);
    all_thread_ids.sort();
    all_thread_ids.dedup();

    let mut tx = state.pool.begin().await?;

    // Lock all involved threads in deterministic ID order to prevent deadlocks
    let _locked: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM threads WHERE id = ANY($1) ORDER BY id ASC FOR UPDATE")
            .bind(&all_thread_ids)
            .fetch_all(&mut *tx)
            .await?;

    let target = sqlx::query_as::<_, Thread>(
        r#"
        SELECT id, topic_id, title, date_bucket, summary, current_goal, key_decisions,
               open_next_steps, active_agents, last_agent, is_private, metadata, created_at, updated_at
        FROM threads WHERE id = $1
        "#,
    )
    .bind(target_thread_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound("Target thread not found".into()))?;

    let source_threads = sqlx::query_as::<_, Thread>(
        r#"
        SELECT id, topic_id, title, date_bucket, summary, current_goal, key_decisions,
               open_next_steps, active_agents, last_agent, is_private, metadata, created_at, updated_at
        FROM threads WHERE id = ANY($1)
        "#,
    )
    .bind(&sources)
    .fetch_all(&mut *tx)
    .await?;

    crate::attachments::merge(&mut tx,target_thread_id,&sources).await?;
    sqlx::query("UPDATE memories SET thread_id = $1, updated_at = now() WHERE thread_id = ANY($2)")
        .bind(target_thread_id)
        .bind(&sources)
        .execute(&mut *tx)
        .await?;

    sqlx::query(
        r#"
        WITH ordered AS (
            SELECT id, ROW_NUMBER() OVER (ORDER BY created_at ASC, turn_index ASC) - 1 AS new_idx
            FROM memories WHERE thread_id = $1
        )
        UPDATE memories m SET turn_index = o.new_idx
        FROM ordered o WHERE m.id = o.id
        "#,
    )
    .bind(target_thread_id)
    .execute(&mut *tx)
    .await?;

    let mut agents = target.active_agents.clone();
    let mut decisions: Vec<String> = target
        .key_decisions
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let mut next_steps: Vec<String> = target
        .open_next_steps
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    for st in &source_threads {
        for a in &st.active_agents {
            if !agents.contains(a) {
                agents.push(a.clone());
            }
        }
        if let Some(arr) = st.key_decisions.as_array() {
            for v in arr.iter().filter_map(|x| x.as_str()) {
                if !decisions.iter().any(|d| d == v) {
                    decisions.push(v.to_string());
                }
            }
        }
        if let Some(arr) = st.open_next_steps.as_array() {
            for v in arr.iter().filter_map(|x| x.as_str()) {
                if !next_steps.iter().any(|d| d == v) {
                    next_steps.push(v.to_string());
                }
            }
        }
    }

    let updated = sqlx::query_as::<_, Thread>(
        r#"
        UPDATE threads
        SET title = COALESCE($5, title),
            active_agents = $2,
            key_decisions = $3,
            open_next_steps = $4,
            updated_at = now()
        WHERE id = $1
        RETURNING id, topic_id, title, date_bucket, summary, current_goal, key_decisions,
                  open_next_steps, active_agents, last_agent, is_private, metadata, created_at, updated_at
        "#,
    )
    .bind(target_thread_id)
    .bind(&agents)
    .bind(json!(decisions))
    .bind(json!(next_steps))
    .bind(&new_title)
    .fetch_one(&mut *tx)
    .await?;

    sqlx::query("DELETE FROM threads WHERE id = ANY($1)")
        .bind(&sources)
        .execute(&mut *tx)
        .await?;

    tx.commit().await?;

    record_and_broadcast(
        &state.pool,
        &state.ws,
        "threads_merged",
        "user",
        &format!("Merged {} thread(s) into '{}'", sources.len(), updated.title),
        json!({ "target_thread_id": target_thread_id, "merged_ids": sources }),
    )
    .await;

    Ok(updated)
}

pub async fn build_timeline(
    state: &AppState,
    date_from: Option<&str>,
    date_to: Option<&str>,
    agent: Option<&str>,
    topic: Option<&str>,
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
    .fetch_all(&state.pool)
    .await?;

    let threads = sqlx::query_as::<_, ThreadListItem>(
        r#"
        SELECT th.id, th.topic_id,
               t.name AS topic_name, t.slug AS topic_slug, t.color AS topic_color,
               th.title, th.date_bucket, th.summary, th.current_goal,
               th.key_decisions, th.open_next_steps, th.active_agents, th.last_agent,
               th.is_private,
               (SELECT COUNT(*)::bigint FROM memories m WHERE m.thread_id = th.id AND ($6::bool OR NOT m.is_private)) AS memory_count,
               th.metadata, th.created_at, th.updated_at
        FROM threads th
        LEFT JOIN topics t ON t.id = th.topic_id
        WHERE ($6::bool OR NOT th.is_private)
          AND ($1::date IS NULL OR th.date_bucket >= $1)
          AND ($2::date IS NULL OR th.date_bucket <= $2)
          AND ($3::text IS NULL OR $3 = ANY(th.active_agents) OR lower(th.last_agent) = $3)
          AND ($4::text IS NULL OR t.slug = $4)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_slugify_and_canonicalize() {
        assert_eq!(slugify("Quantum Compiler! v2"), "quantum-compiler-v2");
        assert_eq!(slugify("   "), "general");
        assert_eq!(canonicalize("  Rust   Axum  "), "rust axum");
        assert_eq!(escape_like_pattern("100%_test\\x"), "100\\%\\_test\\\\x");
    }

    #[test]
    fn test_hybrid_score_exact_fts_beats_unrelated_bge_vector() {
        let exact_fts_fs = normalize_fts_score(0.95);
        let exact_fts = combine_hybrid_score(0, 0.0, 1, exact_fts_fs, 0, 0.0);
        let unrelated_vec = combine_hybrid_score(1, 0.60, 0, 0.0, 0, 0.0);
        assert!(
            exact_fts > unrelated_vec + 0.15,
            "Exact FTS match ({exact_fts:.3}) must decisively outrank unrelated BGE vector ({unrelated_vec:.3})"
        );

        let semantic_hit = combine_hybrid_score(1, 0.78, 0, 0.0, 0, 0.0);
        let semantic_noise = combine_hybrid_score(2, 0.58, 0, 0.0, 0, 0.0);
        assert!(
            semantic_hit > semantic_noise + 0.05,
            "Strong semantic match ({semantic_hit:.3}) must outrank lower cosine neighbor ({semantic_noise:.3})"
        );
    }
}
