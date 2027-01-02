//! Immutable workspace content. A digest is an integrity check, never a read capability.
//! Resolve it from the requested workspace and path before reading any bytes.
use axum::{
    body::{to_bytes, Body},
    extract::{Path, Query, Request, State},
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::{ops::Range, sync::Arc};
use uuid::Uuid;

use crate::{
    auth::require_auth,
    error::{AppError, AppResult},
    models::PushFileItem,
    workspaces::{push_raw_file, validate_relative_path},
    AppState,
};

pub const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;
pub const INLINE_BYTES: i32 = 2 * 1024 * 1024;

pub struct Blob {
    pub hash: String,
    pub text: String,
    pub binary: Option<Vec<u8>>,
    pub byte_size: i32,
}

impl Blob {
    pub fn from_item(item: PushFileItem) -> AppResult<Self> {
        let bytes = match item.encoding.to_ascii_lowercase().as_str() {
            "utf8" | "utf-8" => item.content.into_bytes(),
            "base64" => {
                let data = item.content.trim();
                if data.len() > MAX_FILE_BYTES.div_ceil(3) * 4 {
                    return Err(AppError::BadRequest("File exceeds the 64 MiB limit".into()));
                }
                STANDARD.decode(data).map_err(|_| {
                    AppError::BadRequest(format!("Invalid base64 for '{}'", item.path))
                })?
            }
            _ => {
                return Err(AppError::BadRequest(
                    "Expected utf8 or base64 encoding".into(),
                ))
            }
        };
        Self::from_bytes(bytes)
    }

    pub fn from_bytes(bytes: Vec<u8>) -> AppResult<Self> {
        if bytes.len() > MAX_FILE_BYTES {
            return Err(AppError::BadRequest("File exceeds the 64 MiB limit".into()));
        }
        let byte_size = bytes.len() as i32;
        let hash = hex::encode(Sha256::digest(&bytes));
        // PostgreSQL TEXT cannot represent NUL, even when the bytes are valid UTF-8.
        let (text, binary) = if bytes.contains(&0) {
            (String::new(), Some(bytes))
        } else {
            match String::from_utf8(bytes) {
                Ok(text) => (text, None),
                Err(err) => (String::new(), Some(err.into_bytes())),
            }
        };
        Ok(Self {
            hash,
            text,
            binary,
            byte_size,
        })
    }
}

#[derive(Deserialize)]
pub struct ReadQuery {
    path: String,
    snapshot_id: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WriteQuery {
    path: String,
    expected_snapshot_id: Option<Uuid>,
}

pub async fn put_handler(
    State(state): State<Arc<AppState>>,
    Path(id): Path<Uuid>,
    Query(q): Query<WriteQuery>,
    request: Request,
) -> AppResult<Response> {
    require_auth(&state, request.headers()).await?;
    let path = validate_relative_path(&q.path)?;
    let blob = match read_upload(&state, request).await? {
        Ok(blob) => blob,
        Err(response) => return Ok(response),
    };
    let hash = blob.hash.clone();
    let result = push_raw_file(&state, id, path, blob, q.expected_snapshot_id).await?;
    let mut response = json!(result);
    response["blob_hash"] = json!(hash);
    Ok(Json(response).into_response())
}

pub(crate) async fn read_upload(
    state: &AppState,
    request: Request,
) -> AppResult<Result<Blob, Response>> {
    let limit = state
        .config
        .import_max_body_mb
        .saturating_mul(1024 * 1024)
        .min(MAX_FILE_BYTES);
    if request.headers().contains_key(header::CONTENT_RANGE) {
        return Err(AppError::BadRequest(
            "Send the complete file in one request".into(),
        ));
    }
    let bytes = match to_bytes(request.into_body(), limit).await {
        Ok(data) => data,
        Err(_) => return Ok(Err((StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({"error":format!("Unable to read upload. Maximum file size is {limit} bytes.")}))).into_response())),
    };
    Ok(Ok(Blob::from_bytes(bytes.to_vec())?))
}

#[derive(sqlx::FromRow)]
pub(crate) struct Stored {
    pub hash: String,
    pub byte_size: i32,
    pub is_binary: bool,
}

async fn resolve(
    pool: &PgPool,
    workspace: Uuid,
    path: &str,
    snapshot: Option<Uuid>,
) -> AppResult<Stored> {
    let row = if let Some(id) = snapshot {
        sqlx::query_as::<_, Stored>(
            "SELECT b.hash,b.byte_size,b.is_binary
             FROM workspace_snapshots s CROSS JOIN LATERAL jsonb_array_elements(s.manifest) f
             JOIN code_blobs b ON b.hash=f->>'blob_hash'
             WHERE s.workspace_id=$1 AND s.id=$2 AND f->>'path'=$3
               AND f->>'is_deleted' IS DISTINCT FROM 'true'",
        )
        .bind(workspace)
        .bind(id)
        .bind(path)
        .fetch_optional(pool)
        .await?
    } else {
        sqlx::query_as::<_, Stored>(
            "SELECT b.hash,b.byte_size,b.is_binary FROM workspace_files f
             JOIN code_blobs b ON b.hash=f.blob_hash
             WHERE f.workspace_id=$1 AND f.file_path=$2 AND NOT f.is_deleted",
        )
        .bind(workspace)
        .bind(path)
        .fetch_optional(pool)
        .await?
    };
    row.ok_or_else(|| AppError::NotFound("File not found in this workspace version".into()))
}

impl Stored {
    // Slice bytes, not Unicode characters. Existing releases stored non-UTF8
    // payloads as base64 in content. Reads support those rows without rewriting them.
    async fn bytes(&self, pool: &PgPool, range: Range<usize>) -> AppResult<Vec<u8>> {
        if range.is_empty() {
            return Ok(Vec::new());
        }
        let bytes = sqlx::query_scalar::<_, Vec<u8>>(
            "SELECT CASE
              WHEN binary_data IS NOT NULL THEN substring(binary_data FROM $2 FOR $3)
              WHEN is_binary THEN substring(decode(btrim(content),'base64') FROM $2 FOR $3)
              ELSE substring(convert_to(content,'UTF8') FROM $2 FOR $3)
             END FROM code_blobs WHERE hash=$1",
        )
        .bind(&self.hash)
        .bind((range.start + 1) as i32)
        .bind(range.len() as i32)
        .fetch_one(pool)
        .await?;
        if bytes.len() != range.len() {
            return Err(AppError::Internal("Stored blob length mismatch".into()));
        }
        Ok(bytes)
    }
}

pub async fn read_slice(
    pool: &PgPool,
    workspace: Uuid,
    path: &str,
    snapshot: Option<Uuid>,
    offset: usize,
    limit: usize,
) -> AppResult<Value> {
    let path = validate_relative_path(path)?;
    let blob = resolve(pool, workspace, &path, snapshot).await?;
    page(pool, &blob, &path, offset, limit).await
}

pub(crate) async fn page(
    pool: &PgPool,
    blob: &Stored,
    path: &str,
    offset: usize,
    limit: usize,
) -> AppResult<Value> {
    let size = blob.byte_size as usize;
    if offset > size || !(1..=65536).contains(&limit) {
        return Err(AppError::BadRequest(
            "Offset outside file or byte_limit outside 1–65536".into(),
        ));
    }
    let end = (offset + limit).min(size);
    let data = blob.bytes(pool, offset..end).await?;
    Ok(
        json!({"file_path":path,"blob_hash":blob.hash,"byte_size":size,"is_binary":blob.is_binary,
        "encoding":"base64","byte_offset":offset,"content":STANDARD.encode(data),
        "next_offset":(end<size).then_some(end),"eof":end==size}),
    )
}

// HTTP byte ranges use inclusive ends. Internally use a half-open interval.
fn single_range(raw: &str, size: usize) -> Option<Range<usize>> {
    let (first, last) = raw.strip_prefix("bytes=")?.split_once('-')?;
    let number = |s: &str| {
        if s.bytes().all(|b| b.is_ascii_digit()) {
            s.parse::<usize>().ok()
        } else {
            None
        }
    };
    let range = if first.is_empty() {
        size.saturating_sub(number(last)?)..size
    } else {
        let end = if last.is_empty() {
            size
        } else {
            number(last)?.saturating_add(1).min(size)
        };
        number(first)?..end
    };
    (!range.is_empty()).then_some(range)
}

fn media_type(path: &str) -> &'static str {
    match path
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("avif") => "image/avif",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("flac") => "audio/flac",
        Some("m4a") => "audio/mp4",
        Some("pdf") => "application/pdf",
        _ => "application/octet-stream",
    }
}

pub async fn get_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    method: Method,
    Path(id): Path<Uuid>,
    Query(q): Query<ReadQuery>,
) -> AppResult<Response> {
    require_auth(&state, &headers).await?;
    let path = validate_relative_path(&q.path)?;
    let blob = resolve(&state.pool, id, &path, q.snapshot_id).await?;
    respond(&state.pool, &blob, &path, &headers, method).await
}

pub(crate) async fn respond(
    pool: &PgPool,
    blob: &Stored,
    path: &str,
    headers: &HeaderMap,
    method: Method,
) -> AppResult<Response> {
    let size = blob.byte_size as usize;
    let etag = format!("\"{}\"", blob.hash);
    let mut builder = Response::builder()
        .header(header::CACHE_CONTROL, "private, no-store")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::ETAG, &etag)
        .header("x-blob-hash", &blob.hash)
        .header("x-content-type-options", "nosniff");
    let range = if let Some(raw) = headers.get(header::RANGE).filter(|_| {
        method == Method::GET
            && headers
                .get(header::IF_RANGE)
                .is_none_or(|h| h == etag.as_str())
    }) {
        let Some(range) = raw.to_str().ok().and_then(|s| single_range(s, size)) else {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{size}"))],
            )
                .into_response());
        };
        builder = builder.status(StatusCode::PARTIAL_CONTENT).header(
            header::CONTENT_RANGE,
            format!("bytes {}-{}/{size}", range.start, range.end - 1),
        );
        range
    } else {
        0..size
    };
    let name = path.rsplit('/').next().unwrap_or("download");
    let encoded = url::form_urlencoded::byte_serialize(name.as_bytes())
        .collect::<String>()
        .replace('+', "%20");
    let length = range.len();
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(blob.bytes(pool, range).await?)
    };
    builder
        .header(header::CONTENT_TYPE, media_type(path))
        .header(
            header::CONTENT_DISPOSITION,
            format!("attachment; filename*=UTF-8''{encoded}"),
        )
        .header(header::CONTENT_LENGTH, length)
        .body(body)
        .map_err(|_| AppError::Internal("Invalid file response".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn raw_bytes_are_identified_without_loss() {
        for data in [b"txt\0".to_vec(), vec![0xff, 0x80], vec![1, 0, 2]] {
            let blob = Blob::from_bytes(data.clone()).unwrap();
            assert_eq!(blob.binary, Some(data));
            assert!(blob.text.is_empty());
        }
        assert_eq!(Blob::from_bytes("".into()).unwrap().binary, None);
        let encoded = Blob::from_item(PushFileItem {
            path: "a".into(),
            encoding: "base64".into(),
            content: "YQ==".into(),
            change_kind: "added".into(),
        })
        .unwrap();
        assert_eq!(encoded.hash, Blob::from_bytes(b"a".to_vec()).unwrap().hash);
    }
    #[test]
    fn rejects_invalid_ranges_and_handles_suffixes() {
        assert_eq!(single_range("bytes=0-0", 7), Some(0..1));
        assert_eq!(single_range("bytes=3-", 7), Some(3..7));
        assert_eq!(single_range("bytes=-2", 7), Some(5..7));
        assert_eq!(single_range("bytes=4-100", 7), Some(4..7));
        for invalid in [
            "bytes=2-1",
            "bytes=7-",
            "bytes=1-3,5-6",
            "bytes=-0",
            "bytes=-",
            "bytes=+1-3",
        ] {
            assert!(single_range(invalid, 7).is_none());
        }
        assert!(single_range("bytes=0-", 0).is_none());
        assert_eq!(media_type("bad.svg"), "application/octet-stream");
    }
}
