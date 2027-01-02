//! Workspace reference material. Retain only extracted text and its provenance.
//! Resolve names on read against the current checkout so a push, deletion or
//! ambiguity never leaves a dangling or cross-workspace symbol reference.
mod extract;
mod graph;

use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    Json,
};
use base64::Engine;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{PgConnection, PgPool};
use std::sync::Arc;
use uuid::Uuid;

use crate::{
    auth::require_auth,
    error::{AppError, AppResult},
    workspaces::validate_relative_path,
    ws::record_and_broadcast,
    AppState,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Upload {
    path: String,
    content: Option<String>,
    content_base64: Option<String>,
    transcript: Option<String>,
}

#[derive(Deserialize)]
pub struct MediaQuery {
    id: Option<Uuid>,
}

#[derive(sqlx::FromRow)]
struct Document {
    id: Uuid,
    path: String,
    kind: String,
    method: String,
    body: String,
    updated_at: DateTime<Utc>,
    truncated: bool,
    from_workspace: bool,
    source_node: Option<Uuid>,
    stale: bool,
}

#[derive(Default)]
pub struct MediaGraph {
    pub nodes: Vec<MediaNode>,
    pub edges: Vec<MediaEdge>,
}

pub struct MediaNode {
    pub id: Uuid,
    pub file: Uuid,
    pub name: String,
    pub path: String,
    pub kind: String,
    pub line: i32,
}

pub struct MediaEdge {
    pub document: Uuid,
    pub source: Uuid,
    pub target: Uuid,
    pub relation: &'static str,
    pub confidence: &'static str,
    pub evidence: String,
    pub line: i32,
}

async fn read(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    id: Option<Uuid>,
    include_synced: bool,
) -> AppResult<(MediaGraph, Vec<Value>)> {
    let mut docs = sqlx::query_as::<_, Document>(
        "SELECT m.id,m.path,m.kind,m.method,m.body,m.updated_at,m.truncated,
                m.source_blob_hash IS NOT NULL AS from_workspace,
                f.graph_node_id AS source_node,
                m.source_blob_hash IS NOT NULL AND f.id IS NULL AS stale
         FROM workspace_media m
         LEFT JOIN workspace_files f ON f.workspace_id=m.workspace_id AND f.file_path=m.path
           AND NOT f.is_deleted AND f.blob_hash=m.source_blob_hash
         WHERE m.workspace_id=$1 AND ($2::uuid IS NULL OR m.id=$2)
         ORDER BY m.updated_at DESC,m.id",
    )
    .bind(workspace_id)
    .bind(id)
    .fetch_all(&mut *conn)
    .await?;
    if include_synced {
        docs.retain(|doc| !doc.stale);
        // Include prose pushed by the workspace CLI without requiring a second
        // upload. Bound the extra text scanned when opening a large checkout.
        docs.extend(sqlx::query_as::<_,Document>(
            r#"WITH candidates AS (
                SELECT f.graph_node_id AS id, f.file_path AS path, f.updated_at,
                       b.hash,b.byte_size, SUM(LEAST(b.byte_size,262144)) OVER (ORDER BY f.file_path) AS bytes
                FROM workspace_files f JOIN code_blobs b ON b.hash=f.blob_hash
                WHERE f.workspace_id=$1 AND NOT f.is_deleted AND NOT b.is_binary
                  AND f.graph_node_id IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM workspace_media m
                    WHERE m.workspace_id=$1 AND m.path=f.file_path AND m.source_blob_hash=f.blob_hash)
                  AND lower(f.file_path) ~ '\.(md|mdx|markdown|txt|adoc|rst|srt|vtt)$'
                ORDER BY f.file_path LIMIT 128
            ) SELECT c.id,c.path,c.updated_at,'document' AS kind,'workspace' AS method,
                     left(b.content,262144) AS body,c.byte_size>262144 AS truncated,
                     TRUE AS from_workspace,NULL::uuid AS source_node,FALSE AS stale
                FROM candidates c JOIN code_blobs b ON b.hash=c.hash
                WHERE c.bytes<=4194304 ORDER BY c.path"#
        ).bind(workspace_id).fetch_all(&mut *conn).await?);
    }
    if docs.is_empty() {
        return Ok((MediaGraph::default(), vec![]));
    }
    let paths = sqlx::query_as::<_, (Uuid, String)>(
        "SELECT graph_node_id,file_path FROM workspace_files
         WHERE workspace_id=$1 AND NOT is_deleted AND graph_node_id IS NOT NULL
         UNION ALL SELECT id,path FROM workspace_media WHERE workspace_id=$1 AND source_blob_hash IS NULL",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    let symbols = sqlx::query_as::<_, (Uuid, String, String)>(
        "SELECT s.graph_node_id,s.symbol_name,s.qualified_name
         FROM code_symbols s JOIN workspace_files f ON f.id=s.file_id
         WHERE s.workspace_id=$1 AND f.workspace_id=$1 AND NOT f.is_deleted
           AND f.graph_node_id IS NOT NULL AND s.graph_node_id IS NOT NULL",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;
    tokio::task::spawn_blocking(move || {
        graph::build(
            workspace_id,
            docs,
            paths,
            symbols,
            !include_synced,
            id.is_some(),
        )
    })
    .await
    .map_err(|e| AppError::Internal(format!("Media analysis error: {e}")))
}

pub async fn load_graph(conn: &mut PgConnection, workspace_id: Uuid) -> AppResult<MediaGraph> {
    Ok(read(conn, workspace_id, None, true).await?.0)
}

async fn ensure_workspace(conn: &mut PgConnection, id: Uuid) -> AppResult<()> {
    sqlx::query_scalar::<_, Uuid>("SELECT id FROM workspaces WHERE id=$1")
        .bind(id)
        .fetch_optional(conn)
        .await?
        .ok_or_else(|| AppError::NotFound("Workspace not found".into()))?;
    Ok(())
}

pub async fn list(pool: &PgPool, workspace_id: Uuid, id: Option<Uuid>) -> AppResult<Value> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    ensure_workspace(&mut tx, workspace_id).await?;
    let (_, mut assets) = read(&mut tx, workspace_id, id, false).await?;
    tx.commit().await?;
    if id.is_some() {
        let asset = assets
            .pop()
            .ok_or_else(|| AppError::NotFound("Media not found in this workspace".into()))?;
        Ok(json!({"asset":asset}))
    } else {
        Ok(json!({"assets":assets,"capabilities":extract::capabilities()}))
    }
}

pub async fn list_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Query(q): Query<MediaQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    Ok(Json(list(&state.pool, workspace_id, q.id).await?))
}

// Read the immutable blob through this workspace's current live file, never a
// hash or filesystem path supplied by the caller. Capturing the hash lets us
// reject a race with a workspace push without holding a lock during decoding.
async fn stored_source(
    pool: &PgPool,
    workspace: Uuid,
    upload: &mut Upload,
) -> AppResult<Option<String>> {
    if upload.content.is_some() || upload.content_base64.is_some() || upload.transcript.is_some() {
        return Ok(None);
    }
    let (hash, content) = sqlx::query_as::<_, (String, Option<Vec<u8>>)>(
        "SELECT f.blob_hash, CASE WHEN b.byte_size <= $3 THEN
           COALESCE(b.binary_data, CASE WHEN b.is_binary THEN decode(btrim(b.content),'base64')
             ELSE convert_to(b.content,'UTF8') END) END
         FROM workspace_files f JOIN code_blobs b ON b.hash=f.blob_hash
         WHERE f.workspace_id=$1 AND f.file_path=$2 AND NOT f.is_deleted",
    )
    .bind(workspace)
    .bind(&upload.path)
    .bind(extract::MAX_BINARY as i32)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Synced file not found in this workspace".into()))?;
    let content =
        content.ok_or_else(|| AppError::BadRequest("Maximum media size is 24 MiB.".into()))?;
    upload.content_base64 = Some(base64::engine::general_purpose::STANDARD.encode(content));
    Ok(Some(hash))
}

pub async fn ingest_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(mut req): Json<Upload>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    if req.path.len() > 512 || req.path.chars().any(char::is_control) {
        return Err(AppError::BadRequest(
            "Use a relative path of up to 512 bytes without control characters.".into(),
        ));
    }
    let path = validate_relative_path(&req.path)?;
    req.path.clone_from(&path);
    // Never wait for a decoder while holding a pooled connection or a row lock.
    ensure_workspace(&mut *state.pool.acquire().await?, workspace_id).await?;
    let source_hash = stored_source(&state.pool, workspace_id, &mut req).await?;
    let extract::Extracted {
        kind,
        method,
        body,
        truncated,
    } = extract::extract(req).await?;
    let mut tx = state.pool.begin().await?;
    sqlx::query_scalar::<_, Uuid>("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE")
        .bind(workspace_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::NotFound("Workspace not found".into()))?;
    if let Some(expected) = source_hash.as_ref() {
        let current = sqlx::query_scalar::<_, String>(
            "SELECT blob_hash FROM workspace_files
             WHERE workspace_id=$1 AND file_path=$2 AND NOT is_deleted",
        )
        .bind(workspace_id)
        .bind(&path)
        .fetch_optional(&mut *tx)
        .await?;
        if current.as_ref() != Some(expected) {
            return Err(AppError::Conflict(
                "The file changed during extraction. Index the latest version again.".into(),
            ));
        }
    }
    let (count, bytes) = sqlx::query_as::<_, (i64, i64)>(
        "SELECT count(*), COALESCE(sum(octet_length(body)),0)
         FROM workspace_media WHERE workspace_id=$1 AND path<>$2",
    )
    .bind(workspace_id)
    .bind(&path)
    .fetch_one(&mut *tx)
    .await?;
    if count >= 128 || bytes + body.len() as i64 > 8 * 1024 * 1024 {
        return Err(AppError::BadRequest(
            "Workspace media limit is 128 documents and 8 MiB of extracted text.".into(),
        ));
    }
    let id = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO workspace_media (workspace_id,path,kind,method,body,truncated,source_blob_hash)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (workspace_id,path) DO UPDATE SET
          kind=excluded.kind, method=excluded.method, body=excluded.body,
          truncated=excluded.truncated, source_blob_hash=excluded.source_blob_hash, updated_at=now()
        RETURNING id",
    )
    .bind(workspace_id)
    .bind(path)
    .bind(kind)
    .bind(method)
    .bind(body)
    .bind(truncated)
    .bind(source_hash)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    record_and_broadcast(
        &state.pool,
        &state.ws,
        "workspace_media_indexed",
        "system",
        "Workspace reference material indexed",
        json!({"workspace_id":workspace_id,"asset_id":id,"kind":kind,"method":method}),
    )
    .await;
    Ok(Json(list(&state.pool, workspace_id, Some(id)).await?))
}

pub async fn delete_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Query(q): Query<MediaQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let id =
        q.id.ok_or_else(|| AppError::BadRequest("Specify the media ID to remove.".into()))?;
    let deleted = sqlx::query("DELETE FROM workspace_media WHERE workspace_id=$1 AND id=$2")
        .bind(workspace_id)
        .bind(id)
        .execute(&state.pool)
        .await?;
    if deleted.rows_affected() != 1 {
        return Err(AppError::NotFound(
            "Media not found in this workspace".into(),
        ));
    }
    record_and_broadcast(
        &state.pool,
        &state.ws,
        "workspace_media_deleted",
        "system",
        "Workspace reference material removed",
        json!({"workspace_id":workspace_id,"asset_id":id}),
    )
    .await;
    Ok(Json(json!({"deleted":true})))
}
