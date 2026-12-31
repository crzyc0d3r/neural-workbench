use chrono::{DateTime, Utc};
use pgvector::Vector;
use serde_json::json;
use sqlx::PgPool;
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

use crate::{core::upsert_graph_items, ws::record_and_broadcast, AppState};

#[derive(sqlx::FromRow)]
#[allow(dead_code)]
struct PendingMemory {
    id: Uuid,
    thread_id: Uuid,
    content: String,
    summary: String,
    source_agent: String,
    updated_at: DateTime<Utc>,
}

#[derive(sqlx::FromRow)]
struct PendingNode {
    id: Uuid,
    name: String,
    node_type: String,
    description: String,
}

pub fn spawn_background_worker(state: Arc<AppState>) {
    // 1. Primary embedding worker task
    let embed_state = state.clone();
    tokio::spawn(async move {
        embed_state.embeddings.warmup().await;

        let mut interval = tokio::time::interval(Duration::from_secs(2));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            let (mem_processed, mem_had_err) = process_memory_batch(&embed_state).await;
            let (node_processed, node_had_err) = process_node_batch(&embed_state).await;

            if mem_had_err || node_had_err {
                // Avoid hot-looping when DB or embedding provider returns transient errors
                tokio::time::sleep(Duration::from_millis(500)).await;
                continue;
            }

            if mem_processed > 0 || node_processed > 0 {
                continue;
            }

            tokio::select! {
                _ = embed_state.worker_notify.notified() => {},
                _ = interval.tick() => {},
            }
        }
    });

    // 2. Periodic 60s stale-'processing' reaper (>5 min -> reset to 'pending')
    let reaper_state = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            reap_stale_processing(&reaper_state.pool).await;
        }
    });

    // 3. Independent optional LLM enrichment task (never blocks local ONNX embedding loop)
    if state.enrichment.is_enabled() {
        let enrich_state = state.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(5));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                let processed = process_enrichment_batch(&enrich_state).await;
                if processed > 0 {
                    continue;
                }
                interval.tick().await;
            }
        });
    }
}

async fn reap_stale_processing(pool: &PgPool) {
    match sqlx::query(
        r#"
        UPDATE memories
        SET embedding_status = 'pending', embedding_claimed_at = NULL, updated_at = now()
        WHERE embedding_status = 'processing'
          AND COALESCE(embedding_claimed_at, updated_at) < now() - interval '5 minutes'
        "#,
    )
    .execute(pool)
    .await
    {
        Ok(res) if res.rows_affected() > 0 => {
            tracing::warn!(
                reaped = res.rows_affected(),
                "Reaped stale processing memory rows back to pending"
            );
        }
        Err(e) => tracing::warn!(error = %e, "Failed reaping stale processing memories"),
        _ => {}
    }

    match sqlx::query(
        r#"
        UPDATE graph_nodes
        SET embedding_status = 'pending', embedding_claimed_at = NULL
        WHERE embedding_status = 'processing'
          AND COALESCE(embedding_claimed_at, last_seen) < now() - interval '5 minutes'
        "#,
    )
    .execute(pool)
    .await
    {
        Ok(res) if res.rows_affected() > 0 => {
            tracing::warn!(
                reaped = res.rows_affected(),
                "Reaped stale processing graph_nodes back to pending"
            );
        }
        Err(e) => tracing::warn!(error = %e, "Failed reaping stale processing graph_nodes"),
        _ => {}
    }
}

async fn process_memory_batch(state: &Arc<AppState>) -> (usize, bool) {
    let rows = match sqlx::query_as::<_, PendingMemory>(
        r#"
        UPDATE memories
        SET embedding_status = 'processing', embedding_claimed_at = now(), updated_at = now()
        WHERE id IN (
            SELECT id FROM memories
            WHERE embedding_status = 'pending'
            ORDER BY created_at ASC
            LIMIT 32
            FOR UPDATE SKIP LOCKED
        )
        RETURNING id, thread_id, content, summary, source_agent, updated_at
        "#,
    )
    .fetch_all(&state.pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(error = %e, "Worker failed to claim pending memories");
            return (0, true);
        }
    };

    if rows.is_empty() {
        return (0, false);
    }

    let texts: Vec<String> = rows
        .iter()
        .map(|r| {
            if r.summary.is_empty() {
                r.content.clone()
            } else {
                format!("{}\n{}", r.summary, r.content)
            }
        })
        .collect();

    let count = rows.len();
    let mut had_err = false;
    match state.embeddings.embed_batch(&texts).await {
        Ok(vectors) => {
            let mut ids = Vec::with_capacity(count);
            for (row, vec) in rows.into_iter().zip(vectors.into_iter()) {
                let pgv = Vector::from(vec);
                if save_memory_embedding_with_retry(&state.pool, row.id, row.updated_at, &pgv).await
                {
                    ids.push(row.id);
                } else {
                    had_err = true;
                }
            }

            if !ids.is_empty() {
                record_and_broadcast(
                    &state.pool,
                    &state.ws,
                    "memory_embedded",
                    "worker",
                    &format!("Embedded {} memory item(s)", ids.len()),
                    json!({ "memory_ids": ids, "count": ids.len() }),
                )
                .await;
            }
        }
        Err(e) => {
            had_err = true;
            let err_msg = e.to_string();
            tracing::error!(error = %err_msg, count, "Batch memory embedding failed");
            for row in rows {
                if let Err(db_err) = sqlx::query(
                    r#"
                    UPDATE memories
                    SET embedding_status = 'failed',
                        embedding_error = $1,
                        embedding_claimed_at = NULL,
                        updated_at = now()
                    WHERE id = $2 AND embedding_status = 'processing' AND updated_at = $3
                    "#,
                )
                .bind(&err_msg)
                .bind(row.id)
                .bind(row.updated_at)
                .execute(&state.pool)
                .await
                {
                    tracing::warn!(error = %db_err, memory_id = %row.id, "Failed marking memory embedding failed");
                }
            }
        }
    }

    (count, had_err)
}

async fn process_node_batch(state: &Arc<AppState>) -> (usize, bool) {
    let rows = match sqlx::query_as::<_, PendingNode>(
        r#"
        UPDATE graph_nodes
        SET embedding_status = 'processing', embedding_claimed_at = now()
        WHERE id IN (
            SELECT id FROM graph_nodes
            WHERE embedding_status = 'pending'
            ORDER BY first_seen ASC
            LIMIT 32
            FOR UPDATE SKIP LOCKED
        )
        RETURNING id, name, node_type, description
        "#,
    )
    .fetch_all(&state.pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(error = %e, "Worker failed to claim pending graph nodes");
            return (0, true);
        }
    };

    if rows.is_empty() {
        return (0, false);
    }

    let texts: Vec<String> = rows
        .iter()
        .map(|n| {
            if n.description.is_empty() {
                format!("{} ({})", n.name, n.node_type)
            } else {
                format!("{} ({}): {}", n.name, n.node_type, n.description)
            }
        })
        .collect();

    let count = rows.len();
    let mut had_err = false;
    match state.embeddings.embed_batch(&texts).await {
        Ok(vectors) => {
            for (row, vec) in rows.into_iter().zip(vectors.into_iter()) {
                let pgv = Vector::from(vec);
                if !save_node_embedding_with_retry(&state.pool, row.id, &pgv).await {
                    had_err = true;
                }
            }
        }
        Err(e) => {
            had_err = true;
            tracing::error!(error = %e, count, "Batch graph node embedding failed");
            for row in rows {
                if let Err(db_err) = sqlx::query(
                    "UPDATE graph_nodes SET embedding_status = 'failed', embedding_claimed_at = NULL WHERE id = $1 AND embedding_status = 'processing'",
                )
                .bind(row.id)
                .execute(&state.pool)
                .await
                {
                    tracing::warn!(error = %db_err, node_id = %row.id, "Failed marking graph node embedding failed");
                }
            }
        }
    }

    (count, had_err)
}

async fn process_enrichment_batch(state: &Arc<AppState>) -> usize {
    let rows = match sqlx::query_as::<_, PendingMemory>(
        r#"
        SELECT id, thread_id, content, summary, source_agent, updated_at
        FROM memories
        WHERE (metadata->>'enriched') IS NULL
          AND NOT EXISTS (SELECT 1 FROM memory_entities me WHERE me.memory_id = memories.id)
        ORDER BY created_at ASC
        LIMIT 4
        "#,
    )
    .fetch_all(&state.pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(error = %e, "Enrichment worker failed querying memories");
            return 0;
        }
    };

    let count = rows.len();
    for row in rows {
        if let Err(e) = sqlx::query(
            "UPDATE memories SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{enriched}', 'true'::jsonb) WHERE id = $1",
        )
        .bind(row.id)
        .execute(&state.pool)
        .await
        {
            tracing::warn!(error = %e, memory_id = %row.id, "Failed marking memory enriched");
            continue;
        }

        match state.enrichment.extract(&row.content).await {
            Ok(out) => {
                if !out.summary.is_empty() && row.summary.is_empty() {
                    if let Err(e) = sqlx::query("UPDATE memories SET summary = $1 WHERE id = $2")
                        .bind(&out.summary)
                        .bind(row.id)
                        .execute(&state.pool)
                        .await
                    {
                        tracing::warn!(error = %e, memory_id = %row.id, "Failed updating enriched summary");
                    }
                }
                if !out.entities.is_empty() || !out.relations.is_empty() {
                    if let Ok(mut tx) = state.pool.begin().await {
                        if let Err(e) = upsert_graph_items(
                            &mut tx,
                            row.id,
                            &out.entities,
                            &out.relations,
                            None,
                            None,
                        )
                        .await
                        {
                            tracing::warn!(error = %e, memory_id = %row.id, "Failed upserting enriched graph items");
                        } else if let Err(e) = tx.commit().await {
                            tracing::warn!(error = %e, memory_id = %row.id, "Failed committing enriched graph items");
                        } else {
                            state.worker_notify.notify_one();
                        }
                    }
                }
            }
            Err(e) => {
                tracing::warn!(error = %e, memory_id = %row.id, "Enrichment extraction failed");
            }
        }
    }
    count
}

async fn save_memory_embedding_with_retry(
    pool: &PgPool,
    id: Uuid,
    claimed_updated_at: DateTime<Utc>,
    pgv: &Vector,
) -> bool {
    let delays_ms = [25u64, 75, 150];
    for attempt in 0..=delays_ms.len() {
        match sqlx::query(
            r#"
            UPDATE memories
            SET embedding = $1,
                embedding_status = 'ready',
                embedding_error = NULL,
                embedding_claimed_at = NULL,
                updated_at = now()
            WHERE id = $2
              AND embedding_status = 'processing'
              AND updated_at = $3
            "#,
        )
        .bind(pgv)
        .bind(id)
        .bind(claimed_updated_at)
        .execute(pool)
        .await
        {
            Ok(_) => return true,
            Err(e) => {
                if attempt < delays_ms.len() {
                    tracing::warn!(
                        error = %e,
                        memory_id = %id,
                        attempt = attempt + 1,
                        "Transient DB error storing memory embedding; retrying"
                    );
                    tokio::time::sleep(Duration::from_millis(delays_ms[attempt])).await;
                } else {
                    tracing::error!(
                        error = %e,
                        memory_id = %id,
                        "Failed storing memory embedding after retries; resetting to pending"
                    );
                    if let Err(reset_err) = sqlx::query(
                        "UPDATE memories SET embedding_status = 'pending', embedding_claimed_at = NULL, updated_at = now() WHERE id = $1 AND embedding_status = 'processing' AND updated_at = $2",
                    )
                    .bind(id)
                    .bind(claimed_updated_at)
                    .execute(pool)
                    .await
                    {
                        tracing::error!(error = %reset_err, memory_id = %id, "Failed resetting memory back to pending");
                    }
                }
            }
        }
    }
    false
}

async fn save_node_embedding_with_retry(pool: &PgPool, id: Uuid, pgv: &Vector) -> bool {
    let delays_ms = [25u64, 75, 150];
    for attempt in 0..=delays_ms.len() {
        match sqlx::query(
            "UPDATE graph_nodes SET embedding = $1, embedding_status = 'ready', embedding_claimed_at = NULL WHERE id = $2 AND embedding_status = 'processing'",
        )
        .bind(pgv)
        .bind(id)
        .execute(pool)
        .await
        {
            Ok(_) => return true,
            Err(e) => {
                if attempt < delays_ms.len() {
                    tracing::warn!(
                        error = %e,
                        node_id = %id,
                        attempt = attempt + 1,
                        "Transient DB error storing graph node embedding; retrying"
                    );
                    tokio::time::sleep(Duration::from_millis(delays_ms[attempt])).await;
                } else {
                    tracing::error!(
                        error = %e,
                        node_id = %id,
                        "Failed storing graph node embedding after retries; resetting to pending"
                    );
                    if let Err(reset_err) = sqlx::query(
                        "UPDATE graph_nodes SET embedding_status = 'pending', embedding_claimed_at = NULL WHERE id = $1 AND embedding_status = 'processing'",
                    )
                    .bind(id)
                    .execute(pool)
                    .await
                    {
                        tracing::error!(error = %reset_err, node_id = %id, "Failed resetting graph node back to pending");
                    }
                }
            }
        }
    }
    false
}
