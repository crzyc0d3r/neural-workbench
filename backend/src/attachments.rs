//! Attachments follow their owner's visibility and lifetime. Never copy bytes
//! into searchable memory text, graph properties, activity logs or metadata.
use axum::{
    extract::{Path, Query, Request, State},
    http::{HeaderMap, Method},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{PgPool, Postgres, Transaction};
use std::sync::Arc;
use uuid::Uuid;

use crate::{
    auth::{require_admin, require_auth},
    blobs::{self, Blob, Stored, MAX_FILE_BYTES},
    error::{AppError, AppResult},
    models::AttachmentInput,
    AppState,
};

pub fn filename(raw: &str) -> AppResult<String> {
    let name = raw.trim();
    if matches!(name, "" | "." | "..")
        || name.len() > 255
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
    {
        return Err(AppError::BadRequest(
            "Choose a file name up to 255 bytes without directories or control characters".into(),
        ));
    }
    Ok(name.to_owned())
}

pub fn prepare(inputs: &[AttachmentInput]) -> AppResult<Vec<(String, Blob)>> {
    if inputs.len() > 16 {
        return Err(AppError::BadRequest(
            "At most 16 attachments per turn".into(),
        ));
    }
    let mut remaining = MAX_FILE_BYTES;
    inputs
        .iter()
        .map(|item| {
            let name = filename(&item.name)?;
            let data = item.content_base64.trim();
            let too_large =
                || AppError::BadRequest("Attachments exceed the combined 64 MiB limit".into());
            if data.len() > remaining.div_ceil(3) * 4 {
                return Err(too_large());
            }
            let bytes = STANDARD
                .decode(data)
                .map_err(|_| AppError::BadRequest("Invalid base64 attachment".into()))?;
            remaining = remaining.checked_sub(bytes.len()).ok_or_else(too_large)?;
            Ok((name, Blob::from_bytes(bytes)?))
        })
        .collect()
}

#[derive(sqlx::FromRow, Serialize)]
struct Info {
    id: Uuid,
    thread_id: Uuid,
    memory_id: Option<Uuid>,
    source_connector_id: Option<Uuid>,
    name: String,
    byte_size: i32,
    is_binary: bool,
    blob_hash: String,
    created_at: DateTime<Utc>,
}
impl Info {
    fn stored(&self) -> Stored {
        Stored {
            hash: self.blob_hash.clone(),
            byte_size: self.byte_size,
            is_binary: self.is_binary,
        }
    }
}

async fn find(
    pool: &PgPool,
    thread: Option<Uuid>,
    memory: Option<Uuid>,
    id: Option<Uuid>,
    private: bool,
) -> AppResult<Vec<Info>> {
    if thread.is_none() && memory.is_none() && id.is_none() {
        return Err(AppError::BadRequest(
            "Specify an attachment, thread or memory ID".into(),
        ));
    }
    Ok(sqlx::query_as::<_, Info>(
        "SELECT a.id,t.id AS thread_id,a.memory_id,m.source_connector_id,a.name,
                b.byte_size,b.is_binary,a.blob_hash,a.created_at
         FROM file_attachments a
         LEFT JOIN memories m ON m.id=a.memory_id
         JOIN threads t ON t.id=COALESCE(a.thread_id,m.thread_id)
         JOIN code_blobs b ON b.hash=a.blob_hash
         WHERE ($1::uuid IS NULL OR t.id=$1)
           AND ($2::uuid IS NULL OR a.memory_id=$2)
           AND ($3::uuid IS NULL OR a.id=$3)
           AND ($4 OR NOT (a.private_origin OR t.is_private OR COALESCE(m.is_private,false)))
         ORDER BY a.created_at,a.id",
    )
    .bind(thread)
    .bind(memory)
    .bind(id)
    .bind(private)
    .fetch_all(pool)
    .await?)
}

pub async fn list(
    pool: &PgPool,
    thread: Option<Uuid>,
    memory: Option<Uuid>,
    private: bool,
) -> AppResult<Value> {
    let files = find(pool, thread, memory, None, private).await?;
    Ok(json!({"attachments":files}))
}

async fn metadata(pool: &PgPool, id: Uuid, private: bool) -> AppResult<Info> {
    find(pool, None, None, Some(id), private)
        .await?
        .pop()
        .ok_or_else(|| AppError::NotFound("Attachment not found".into()))
}

pub async fn read_slice(
    pool: &PgPool,
    id: Uuid,
    private: bool,
    offset: usize,
    limit: usize,
) -> AppResult<Value> {
    let file = metadata(pool, id, private).await?;
    let mut data = blobs::page(pool, &file.stored(), &file.name, offset, limit).await?;
    data["attachment_id"] = json!(id);
    Ok(data)
}

#[derive(Deserialize, Default)]
pub struct Options {
    #[serde(default)]
    include_private: bool,
}
#[derive(Deserialize)]
pub struct Upload {
    name: String,
}

pub async fn thread_files(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Query(q): Query<Options>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    Ok(Json(
        list(&state.pool, Some(id), None, q.include_private).await?,
    ))
}
pub async fn memory_files(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Query(q): Query<Options>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    Ok(Json(
        list(&state.pool, None, Some(id), q.include_private).await?,
    ))
}
pub async fn download(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    method: Method,
    Path(id): Path<Uuid>,
    Query(q): Query<Options>,
) -> AppResult<Response> {
    require_auth(&state, &headers).await?;
    let file = metadata(&state.pool, id, q.include_private).await?;
    blobs::respond(&state.pool, &file.stored(), &file.name, &headers, method).await
}
pub async fn delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Query(q): Query<Options>,
) -> AppResult<Json<Value>> {
    require_admin(&state, &headers).await?;
    metadata(&state.pool, id, q.include_private).await?;
    let result = sqlx::query("DELETE FROM file_attachments WHERE id=$1")
        .bind(id)
        .execute(&state.pool)
        .await?;
    Ok(Json(json!({"deleted":result.rows_affected()==1})))
}

pub async fn upload_thread(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Query(q): Query<Upload>,
    request: Request,
) -> AppResult<Response> {
    upload(&state, Some(id), None, q, request).await
}
pub async fn upload_memory(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Query(q): Query<Upload>,
    request: Request,
) -> AppResult<Response> {
    upload(&state, None, Some(id), q, request).await
}
async fn upload(
    state: &AppState,
    thread: Option<Uuid>,
    memory: Option<Uuid>,
    q: Upload,
    request: Request,
) -> AppResult<Response> {
    require_auth(state, request.headers()).await?;
    let name = filename(&q.name)?;
    let blob = match blobs::read_upload(state, request).await? {
        Ok(blob) => blob,
        Err(response) => return Ok(response),
    };
    let mut tx = state.pool.begin().await?;
    let owner = if let Some(id) = thread {
        sqlx::query_scalar::<_, Uuid>("SELECT id FROM threads WHERE id=$1 FOR KEY SHARE")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
    } else {
        sqlx::query_scalar::<_, Uuid>("SELECT id FROM memories WHERE id=$1 FOR KEY SHARE")
            .bind(memory)
            .fetch_optional(&mut *tx)
            .await?
    };
    if owner.is_none() {
        return Err(AppError::NotFound("Attachment owner not found".into()));
    }
    let id = insert(&mut tx, thread, memory, &name, &blob, None).await?;
    tx.commit().await?;
    Ok(Json(metadata(&state.pool, id, true).await?).into_response())
}

pub async fn attach_all(
    tx: &mut Transaction<'_, Postgres>,
    memory: Uuid,
    files: &[(String, Blob)],
) -> AppResult<()> {
    for (name, blob) in files {
        insert(tx, None, Some(memory), name, blob, None).await?;
    }
    Ok(())
}

async fn insert(
    tx: &mut Transaction<'_, Postgres>,
    thread: Option<Uuid>,
    memory: Option<Uuid>,
    name: &str,
    blob: &Blob,
    original: Option<&BackupFile>,
) -> AppResult<Uuid> {
    sqlx::query(
        "INSERT INTO code_blobs(hash,content,byte_size,is_binary,binary_data,attachment_only)
                VALUES($1,$2,$3,$4,$5,true) ON CONFLICT(hash) DO NOTHING",
    )
    .bind(&blob.hash)
    .bind(&blob.text)
    .bind(blob.byte_size)
    .bind(blob.binary.is_some())
    .bind(blob.binary.as_deref())
    .execute(&mut **tx)
    .await?;
    Ok(sqlx::query_scalar(
        "INSERT INTO file_attachments(id,thread_id,memory_id,name,blob_hash,created_at,private_origin)
         VALUES(COALESCE($1,gen_random_uuid()),$2,$3,$4,$5,COALESCE($6,now()),$7)
         ON CONFLICT(thread_id,memory_id,name,blob_hash) DO UPDATE SET
            private_origin=file_attachments.private_origin OR EXCLUDED.private_origin
         RETURNING id"
    ).bind(original.map(|a|a.id)).bind(thread).bind(memory).bind(name).bind(&blob.hash)
      .bind(original.map(|a|a.created_at)).bind(original.is_some_and(|a|a.private_origin))
      .fetch_one(&mut **tx).await?)
}

// Thread attachment IDs survive merges unless two owners have the exact
// same file. A private source must not become visible on a public target.
pub async fn merge(
    tx: &mut Transaction<'_, Postgres>,
    target: Uuid,
    sources: &[Uuid],
) -> AppResult<()> {
    sqlx::query(
        "UPDATE file_attachments a SET private_origin=true FROM threads t
         WHERE t.id=ANY($1) AND t.is_private AND
              (a.thread_id=t.id OR EXISTS(SELECT FROM memories m WHERE m.id=a.memory_id AND m.thread_id=t.id))"
    ).bind(sources).execute(&mut **tx).await?;
    for id in sources {
        sqlx::query(
            "DELETE FROM file_attachments a USING file_attachments b
             WHERE a.thread_id=$1 AND b.thread_id=$2 AND a.name=b.name AND a.blob_hash=b.blob_hash",
        )
        .bind(id)
        .bind(target)
        .execute(&mut **tx)
        .await?;
        sqlx::query("UPDATE file_attachments SET thread_id=$1 WHERE thread_id=$2")
            .bind(target)
            .bind(id)
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize, sqlx::FromRow, Debug, Clone)]
pub struct BackupFile {
    id: Uuid,
    thread_id: Option<Uuid>,
    memory_id: Option<Uuid>,
    name: String,
    blob_hash: String,
    content_base64: String,
    created_at: DateTime<Utc>,
    #[serde(default)]
    private_origin: bool,
}

pub async fn export(
    tx: &mut Transaction<'_, Postgres>,
    threads: &[Uuid],
    memories: &[Uuid],
    private: bool,
) -> AppResult<Vec<BackupFile>> {
    Ok(sqlx::query_as(
        "SELECT a.id,a.thread_id,a.memory_id,a.name,a.blob_hash,a.created_at,a.private_origin,
         replace(encode(COALESCE(b.binary_data,CASE WHEN b.is_binary THEN decode(btrim(b.content),'base64')
             ELSE convert_to(b.content,'UTF8') END),'base64'),chr(10),'') AS content_base64
         FROM file_attachments a JOIN code_blobs b ON b.hash=a.blob_hash
         WHERE (a.thread_id=ANY($1) OR a.memory_id=ANY($2)) AND ($3 OR NOT a.private_origin)
         ORDER BY a.created_at,a.id"
    ).bind(threads).bind(memories).bind(private).fetch_all(&mut **tx).await?)
}

pub async fn restore(tx: &mut Transaction<'_, Postgres>, files: &[BackupFile]) -> AppResult<()> {
    for file in files {
        if file.memory_id.is_some() == file.thread_id.is_some() {
            return Err(AppError::BadRequest("Invalid attachment owner".into()));
        }
        let name = filename(&file.name)?;
        let blob = Blob::from_bytes(
            STANDARD
                .decode(&file.content_base64)
                .map_err(|_| AppError::BadRequest("Invalid attachment encoding".into()))?,
        )?;
        if blob.hash != file.blob_hash {
            return Err(AppError::BadRequest("Attachment hash mismatch".into()));
        }
        insert(tx, file.thread_id, file.memory_id, &name, &blob, Some(file)).await?;
    }
    Ok(())
}
