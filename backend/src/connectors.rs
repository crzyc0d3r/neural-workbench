use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use base64::Engine;
use chrono::{DateTime, NaiveDate, Utc};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::{Arc, Once};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::rustls::pki_types::ServerName;
use tokio_rustls::TlsConnector;
use uuid::Uuid;

use crate::{
    auth::{require_admin, require_auth},
    core::store_turn,
    error::{AppError, AppResult},
    models::*,
    ws::record_and_broadcast,
    AppState,
};

static RUSTLS_PROVIDER_INIT: Once = Once::new();

#[allow(deprecated)]
fn ensure_rustls_crypto_provider() {
    RUSTLS_PROVIDER_INIT.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

const SECRET_KEYS: &[&str] = &[
    "password",
    "app_password",
    "access_token",
    "refresh_token",
    "client_secret",
    "api_key",
    "bearer_token",
];

const VALID_CONNECTOR_TYPES: &[&str] = &[
    "email_imap",
    "email_gmail",
    "email_mbox",
    "plaud",
    "mcp_source",
];

// =============================================================================
// Secret Redaction, Merging & URL Validation
// =============================================================================

pub fn redact_config(config: &Value) -> Value {
    match config {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                if SECRET_KEYS.contains(&lower.as_str()) {
                    match v {
                        Value::String(s) if !s.is_empty() => {
                            out.insert(k.clone(), Value::String("***".to_string()));
                        }
                        Value::Null => {
                            out.insert(k.clone(), Value::Null);
                        }
                        Value::String(_) => {
                            out.insert(k.clone(), Value::String(String::new()));
                        }
                        _ => {
                            out.insert(k.clone(), Value::String("***".to_string()));
                        }
                    }
                } else {
                    out.insert(k.clone(), redact_config(v));
                }
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(redact_config).collect()),
        other => other.clone(),
    }
}

pub fn redact_connector(mut conn: IngestionConnector) -> IngestionConnector {
    conn.config = redact_config(&conn.config);
    conn
}

pub fn merge_config_preserving_secrets(existing: &Value, incoming: &Value) -> Value {
    let Some(inc_map) = incoming.as_object() else {
        return incoming.clone();
    };
    let existing_map = existing.as_object();
    let mut out = existing_map.cloned().unwrap_or_default();

    for (k, v) in inc_map {
        let lower = k.to_ascii_lowercase();
        if SECRET_KEYS.contains(&lower.as_str()) {
            let preserve = match v {
                Value::Null => true,
                Value::String(s) => s == "***",
                _ => false,
            };
            if preserve {
                if let Some(prev) = existing_map.and_then(|m| m.get(k)) {
                    out.insert(k.clone(), prev.clone());
                }
            } else {
                out.insert(k.clone(), v.clone());
            }
        } else if v.is_object() {
            let prev_sub = existing_map
                .and_then(|m| m.get(k))
                .cloned()
                .unwrap_or(Value::Null);
            out.insert(k.clone(), merge_config_preserving_secrets(&prev_sub, v));
        } else {
            out.insert(k.clone(), v.clone());
        }
    }
    Value::Object(out)
}

pub fn validate_http_url(raw: &str, field_name: &str) -> AppResult<url::Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(format!("{field_name} cannot be empty")));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|e| AppError::BadRequest(format!("Invalid {field_name} URL: {e}")))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => {
            return Err(AppError::BadRequest(format!(
                "Invalid {field_name} URL scheme '{other}': must be http:// or https://"
            )));
        }
    }
    if parsed.host_str().is_none() {
        return Err(AppError::BadRequest(format!(
            "Invalid {field_name} URL: missing host"
        )));
    }
    Ok(parsed)
}

fn validate_connector_type(ct: &str) -> AppResult<String> {
    let norm = ct.trim().to_lowercase();
    if !VALID_CONNECTOR_TYPES.contains(&norm.as_str()) {
        return Err(AppError::BadRequest(format!(
            "Unsupported connector_type '{ct}'. Expected one of: {}",
            VALID_CONNECTOR_TYPES.join(", ")
        )));
    }
    Ok(norm)
}

fn validate_connector_config(connector_type: &str, config: &Value) -> AppResult<()> {
    match connector_type {
        "email_gmail" => {
            if let Some(token_url) = config.get("token_url").and_then(|v| v.as_str()) {
                if !token_url.trim().is_empty() {
                    validate_http_url(token_url, "token_url")?;
                }
            }
            if let Some(api_base) = config.get("api_base").and_then(|v| v.as_str()) {
                if !api_base.trim().is_empty() {
                    validate_http_url(api_base, "api_base")?;
                }
            }
        }
        "plaud" => {
            if let Some(api_url) = config.get("api_url").and_then(|v| v.as_str()) {
                if !api_url.trim().is_empty() {
                    validate_http_url(api_url, "api_url")?;
                }
            }
        }
        "mcp_source" => {
            if let Some(mcp_url) = config.get("mcp_url").and_then(|v| v.as_str()) {
                if !mcp_url.trim().is_empty() {
                    validate_http_url(mcp_url, "mcp_url")?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

// =============================================================================
// Connector CRUD & Run History Handlers
// =============================================================================

pub async fn list_connectors_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let rows = sqlx::query_as::<_, IngestionConnector>(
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

    let connectors: Vec<IngestionConnector> = rows.into_iter().map(redact_connector).collect();
    Ok(Json(json!({ "connectors": connectors })))
}

pub async fn create_connector_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateConnectorRequest>,
) -> AppResult<(StatusCode, Json<IngestionConnector>)> {
    require_admin(&state, &headers).await?;

    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("Connector name is required".into()));
    }
    let connector_type = validate_connector_type(&req.connector_type)?;
    if !req.config.is_object() {
        return Err(AppError::BadRequest(
            "Connector config must be a JSON object".into(),
        ));
    }
    validate_connector_config(&connector_type, &req.config)?;

    let topic_slug = req
        .topic_slug
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("imported-sources")
        .to_string();

    let row = sqlx::query_as::<_, IngestionConnector>(
        r#"
        INSERT INTO ingestion_connectors (name, connector_type, topic_slug, config, enabled)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING id, name, connector_type, topic_slug, config, enabled,
                  last_sync_at, last_status, last_error, items_ingested,
                  created_at, updated_at
        "#,
    )
    .bind(name)
    .bind(&connector_type)
    .bind(&topic_slug)
    .bind(&req.config)
    .bind(req.enabled)
    .fetch_one(&state.pool)
    .await?;

    record_and_broadcast(
        &state.pool,
        &state.ws,
        "connector_created",
        "system",
        &format!("Configured {} connector '{}'", connector_type, name),
        json!({ "connector_id": row.id, "connector_type": connector_type }),
    )
    .await;

    Ok((StatusCode::CREATED, Json(redact_connector(row))))
}

pub async fn patch_connector_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<UpdateConnectorRequest>,
) -> AppResult<Json<IngestionConnector>> {
    require_admin(&state, &headers).await?;

    let existing = sqlx::query_as::<_, IngestionConnector>(
        r#"
        SELECT id, name, connector_type, topic_slug, config, enabled,
               last_sync_at, last_status, last_error, items_ingested,
               created_at, updated_at
        FROM ingestion_connectors
        WHERE id = $1
        "#,
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Connector not found".into()))?;

    let next_name = req
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&existing.name)
        .to_string();

    let next_topic = req
        .topic_slug
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&existing.topic_slug)
        .to_string();

    let next_config = if let Some(ref inc_cfg) = req.config {
        if !inc_cfg.is_object() {
            return Err(AppError::BadRequest(
                "Connector config must be a JSON object".into(),
            ));
        }
        merge_config_preserving_secrets(&existing.config, inc_cfg)
    } else {
        existing.config.clone()
    };

    validate_connector_config(&existing.connector_type, &next_config)?;
    let next_enabled = req.enabled.unwrap_or(existing.enabled);

    let updated = sqlx::query_as::<_, IngestionConnector>(
        r#"
        UPDATE ingestion_connectors
        SET name = $2,
            topic_slug = $3,
            config = $4,
            enabled = $5,
            updated_at = now()
        WHERE id = $1
        RETURNING id, name, connector_type, topic_slug, config, enabled,
                  last_sync_at, last_status, last_error, items_ingested,
                  created_at, updated_at
        "#,
    )
    .bind(id)
    .bind(&next_name)
    .bind(&next_topic)
    .bind(&next_config)
    .bind(next_enabled)
    .fetch_one(&state.pool)
    .await?;

    Ok(Json(redact_connector(updated)))
}

pub async fn delete_connector_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_admin(&state, &headers).await?;

    let deleted = sqlx::query("DELETE FROM ingestion_connectors WHERE id = $1")
        .bind(id)
        .execute(&state.pool)
        .await?;

    if deleted.rows_affected() == 0 {
        return Err(AppError::NotFound("Connector not found".into()));
    }

    Ok(Json(json!({ "deleted": true, "id": id })))
}

pub async fn list_connector_runs_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;

    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM ingestion_connectors WHERE id = $1)")
            .bind(id)
            .fetch_one(&state.pool)
            .await?;
    if !exists {
        return Err(AppError::NotFound("Connector not found".into()));
    }

    let runs = sqlx::query_as::<_, IngestionRun>(
        r#"
        SELECT id, connector_id, connector_type, status, items_processed,
               memories_created, memories_skipped, nodes_created, edges_created,
               error, started_at, finished_at
        FROM ingestion_runs
        WHERE connector_id = $1
        ORDER BY started_at DESC
        LIMIT 100
        "#,
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({ "runs": runs })))
}

pub async fn sync_connector_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<IngestionRun>> {
    require_admin(&state, &headers).await?;

    let connector = sqlx::query_as::<_, IngestionConnector>(
        r#"
        SELECT id, name, connector_type, topic_slug, config, enabled,
               last_sync_at, last_status, last_error, items_ingested,
               created_at, updated_at
        FROM ingestion_connectors
        WHERE id = $1
        "#,
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Connector not found".into()))?;

    let run = sqlx::query_as::<_, IngestionRun>(
        r#"
        INSERT INTO ingestion_runs (connector_id, connector_type, status)
        VALUES ($1, $2, 'running')
        RETURNING id, connector_id, connector_type, status, items_processed,
                  memories_created, memories_skipped, nodes_created, edges_created,
                  error, started_at, finished_at
        "#,
    )
    .bind(connector.id)
    .bind(&connector.connector_type)
    .fetch_one(&state.pool)
    .await?;

    let sync_result: AppResult<(IngestResponse, Option<Value>)> =
        match connector.connector_type.as_str() {
            "email_imap" => sync_imap_connector(&state, &connector).await,
            "email_gmail" => sync_gmail_connector(&state, &connector)
                .await
                .map(|r| (r, None)),
            "email_mbox" => sync_mbox_connector(&state, &connector)
                .await
                .map(|r| (r, None)),
            "plaud" => sync_plaud_connector(&state, &connector)
                .await
                .map(|r| (r, None)),
            "mcp_source" => sync_mcp_connector(&state, &connector)
                .await
                .map(|r| (r, None)),
            other => Err(AppError::BadRequest(format!(
                "Unsupported connector_type: {other}"
            ))),
        };

    match sync_result {
        Ok((res, updated_config)) => {
            let final_run = sqlx::query_as::<_, IngestionRun>(
                r#"
                UPDATE ingestion_runs
                SET status = 'completed',
                    items_processed = $2,
                    memories_created = $3,
                    memories_skipped = $4,
                    nodes_created = $5,
                    edges_created = $6,
                    finished_at = now()
                WHERE id = $1
                RETURNING id, connector_id, connector_type, status, items_processed,
                          memories_created, memories_skipped, nodes_created, edges_created,
                          error, started_at, finished_at
                "#,
            )
            .bind(run.id)
            .bind(res.items_processed as i32)
            .bind(res.memories_created as i32)
            .bind(res.memories_skipped as i32)
            .bind(res.nodes_created as i32)
            .bind(res.edges_created as i32)
            .fetch_one(&state.pool)
            .await?;

            let next_cfg = updated_config.unwrap_or_else(|| connector.config.clone());
            sqlx::query(
                r#"
                UPDATE ingestion_connectors
                SET last_sync_at = now(),
                    last_status = 'ok',
                    last_error = NULL,
                    items_ingested = items_ingested + $2,
                    config = $3,
                    updated_at = now()
                WHERE id = $1
                "#,
            )
            .bind(connector.id)
            .bind(res.memories_created as i32)
            .bind(next_cfg)
            .execute(&state.pool)
            .await?;

            state.worker_notify.notify_one();

            record_and_broadcast(
                &state.pool,
                &state.ws,
                "connector_synced",
                &connector.connector_type,
                &format!(
                    "Synced connector '{}' ({} created, {} skipped)",
                    connector.name, res.memories_created, res.memories_skipped
                ),
                json!({
                    "connector_id": connector.id,
                    "run_id": final_run.id,
                    "items_processed": res.items_processed,
                    "memories_created": res.memories_created,
                    "memories_skipped": res.memories_skipped
                }),
            )
            .await;

            Ok(Json(final_run))
        }
        Err(err) => {
            let err_msg = err.to_string();
            let _ = sqlx::query(
                r#"
                UPDATE ingestion_runs
                SET status = 'failed',
                    error = $2,
                    finished_at = now()
                WHERE id = $1
                "#,
            )
            .bind(run.id)
            .bind(&err_msg)
            .execute(&state.pool)
            .await;

            let _ = sqlx::query(
                r#"
                UPDATE ingestion_connectors
                SET last_sync_at = now(),
                    last_status = 'error',
                    last_error = $2,
                    updated_at = now()
                WHERE id = $1
                "#,
            )
            .bind(connector.id)
            .bind(&err_msg)
            .execute(&state.pool)
            .await;

            Err(err)
        }
    }
}

async fn record_direct_ingestion_run(
    state: &AppState,
    connector_id: Option<Uuid>,
    connector_type: &str,
    res: &IngestResponse,
) {
    let Some(cid) = connector_id else {
        return;
    };
    let _ = sqlx::query(
        r#"
        INSERT INTO ingestion_runs (
            connector_id, connector_type, status, items_processed,
            memories_created, memories_skipped, nodes_created, edges_created,
            finished_at
        )
        VALUES ($1, $2, 'completed', $3, $4, $5, $6, $7, now())
        "#,
    )
    .bind(cid)
    .bind(connector_type)
    .bind(res.items_processed as i32)
    .bind(res.memories_created as i32)
    .bind(res.memories_skipped as i32)
    .bind(res.nodes_created as i32)
    .bind(res.edges_created as i32)
    .execute(&state.pool)
    .await;

    let _ = sqlx::query(
        r#"
        UPDATE ingestion_connectors
        SET last_sync_at = now(),
            last_status = 'ok',
            last_error = NULL,
            items_ingested = items_ingested + $2,
            updated_at = now()
        WHERE id = $1
        "#,
    )
    .bind(cid)
    .bind(res.memories_created as i32)
    .execute(&state.pool)
    .await;
}

// =============================================================================
// Direct Ingestion Handlers & Public Payload Entrypoints
// =============================================================================

pub async fn ingest_email_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<IngestEmailRequest>,
) -> AppResult<(StatusCode, Json<IngestResponse>)> {
    require_auth(&state, &headers).await?;
    let res = ingest_email_payload(&state, req).await?;
    Ok((StatusCode::CREATED, Json(res)))
}

pub async fn ingest_plaud_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<IngestPlaudRequest>,
) -> AppResult<(StatusCode, Json<IngestResponse>)> {
    require_auth(&state, &headers).await?;
    let res = ingest_plaud_payload(&state, req).await?;
    Ok((StatusCode::CREATED, Json(res)))
}

pub async fn ingest_mcp_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<IngestMcpRequest>,
) -> AppResult<(StatusCode, Json<IngestResponse>)> {
    if req.fetch_live {
        require_admin(&state, &headers).await?;
    } else {
        require_auth(&state, &headers).await?;
    }
    let res = ingest_mcp_payload(&state, req).await?;
    Ok((StatusCode::CREATED, Json(res)))
}

pub async fn ingest_email_payload(
    state: &AppState,
    req: IngestEmailRequest,
) -> AppResult<IngestResponse> {
    let cid = req.connector_id;
    let res = ingest_email_inner(state, req).await?;
    record_direct_ingestion_run(state, cid, "email_mbox", &res).await;
    state.worker_notify.notify_one();
    Ok(res)
}

pub async fn ingest_plaud_payload(
    state: &AppState,
    req: IngestPlaudRequest,
) -> AppResult<IngestResponse> {
    let cid = req.connector_id;
    let res = ingest_plaud_inner(state, req).await?;
    record_direct_ingestion_run(state, cid, "plaud", &res).await;
    state.worker_notify.notify_one();
    Ok(res)
}

pub async fn ingest_mcp_payload(
    state: &AppState,
    req: IngestMcpRequest,
) -> AppResult<IngestResponse> {
    let cid = req.connector_id;
    let res = ingest_mcp_inner(state, req).await?;
    record_direct_ingestion_run(state, cid, "mcp_source", &res).await;
    state.worker_notify.notify_one();
    Ok(res)
}

// =============================================================================
// Email Parsing (RFC 5322 / MBOX / EML / MIME / Quoted-Printable / Base64)
// =============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmailParticipant {
    pub name: Option<String>,
    pub address: String,
}

impl EmailParticipant {
    pub fn display_name(&self) -> String {
        match &self.name {
            Some(n) if !n.trim().is_empty() => n.trim().to_string(),
            _ => self.address.clone(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ParsedEmail {
    pub message_id: String,
    pub in_reply_to: Option<String>,
    pub subject: String,
    pub from: Vec<EmailParticipant>,
    pub to: Vec<EmailParticipant>,
    pub cc: Vec<EmailParticipant>,
    pub date_iso: Option<String>,
    pub date_bucket: Option<String>,
    pub body_text: String,
}

fn sha256_hex_bytes(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

pub fn split_mbox_messages(raw: &str) -> Vec<String> {
    let normalized = raw.replace("\r\n", "\n");
    let mut messages: Vec<String> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    let mut seen_any_from = false;

    for line in normalized.lines() {
        let is_envelope = is_mbox_from_line(line);
        if is_envelope {
            if !current.is_empty() {
                let joined = current.join("\n");
                if !joined.trim().is_empty() {
                    messages.push(joined);
                }
                current.clear();
            }
            seen_any_from = true;
            continue;
        }
        if let Some(unescaped) = line.strip_prefix(">From ") {
            current.push(format!("From {unescaped}"));
        } else {
            current.push(line.to_string());
        }
    }

    if !current.is_empty() {
        let joined = current.join("\n");
        if !joined.trim().is_empty() {
            messages.push(joined);
        }
    }

    if !seen_any_from && messages.is_empty() && !normalized.trim().is_empty() {
        messages.push(normalized);
    }

    messages
}

fn is_mbox_from_line(line: &str) -> bool {
    let Some(rest) = line.strip_prefix("From ") else {
        return false;
    };
    // Envelope line in MBOX: `From <sender-or-dash> <timestamp...>`
    // Ensure there's no colon right after `From` (which would be `From: header`) and has >= 2 tokens
    let mut parts = rest.split_whitespace();
    let Some(sender) = parts.next() else {
        return false;
    };
    let Some(_second) = parts.next() else {
        return false;
    };
    !sender.is_empty()
}

fn split_headers_and_body(raw: &str) -> (&str, &str) {
    if let Some(idx) = raw.find("\r\n\r\n") {
        (&raw[..idx], &raw[idx + 4..])
    } else if let Some(idx) = raw.find("\n\n") {
        (&raw[..idx], &raw[idx + 2..])
    } else {
        (raw, "")
    }
}

fn parse_headers_map(header_block: &str) -> Vec<(String, String)> {
    let normalized = header_block.replace("\r\n", "\n");
    let mut unfolded: Vec<String> = Vec::new();
    for line in normalized.lines() {
        if (line.starts_with(' ') || line.starts_with('\t')) && !unfolded.is_empty() {
            if let Some(last) = unfolded.last_mut() {
                last.push(' ');
                last.push_str(line.trim());
            }
        } else if !line.trim().is_empty() {
            unfolded.push(line.to_string());
        }
    }

    let mut headers = Vec::with_capacity(unfolded.len());
    for line in unfolded {
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
        }
    }
    headers
}

fn get_header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    let target = name.to_ascii_lowercase();
    headers
        .iter()
        .find(|(k, _)| k == &target)
        .map(|(_, v)| v.as_str())
}

fn decode_rfc2047_words(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("=?") {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 2..];
        if let Some(q1) = after_start.find('?') {
            let after_charset = &after_start[q1 + 1..];
            if let Some(q2) = after_charset.find('?') {
                let enc = &after_charset[..q2];
                let after_enc = &after_charset[q2 + 1..];
                if let Some(end) = after_enc.find("?=") {
                    let payload = &after_enc[..end];
                    let decoded_bytes = if enc.eq_ignore_ascii_case("B") {
                        decode_base64_lenient(payload)
                    } else if enc.eq_ignore_ascii_case("Q") {
                        let replaced = payload.replace('_', " ");
                        decode_quoted_printable_bytes(&replaced)
                    } else {
                        payload.as_bytes().to_vec()
                    };
                    out.push_str(&String::from_utf8_lossy(&decoded_bytes));
                    rest = &after_enc[end + 2..];
                    // RFC 2047: whitespace between adjacent encoded-words is ignored
                    let trimmed = rest.trim_start_matches([' ', '\t']);
                    if trimmed.starts_with("=?") {
                        rest = trimmed;
                    }
                    continue;
                }
            }
        }
        out.push_str("=?");
        rest = after_start;
    }
    out.push_str(rest);
    out
}

fn decode_base64_lenient(input: &str) -> Vec<u8> {
    let cleaned: String = input.chars().filter(|c| !c.is_whitespace()).collect();
    base64::engine::general_purpose::STANDARD
        .decode(cleaned.as_bytes())
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(cleaned.as_bytes()))
        .unwrap_or_else(|_| input.as_bytes().to_vec())
}

pub fn decode_quoted_printable_bytes(input: &str) -> Vec<u8> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'=' {
            if i + 2 < bytes.len() && bytes[i + 1] == b'\r' && bytes[i + 2] == b'\n' {
                i += 3;
                continue;
            }
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 2;
                continue;
            }
            if i + 2 < bytes.len() {
                let h1 = (bytes[i + 1] as char).to_digit(16);
                let h2 = (bytes[i + 2] as char).to_digit(16);
                if let (Some(d1), Some(d2)) = (h1, h2) {
                    out.push(((d1 << 4) | d2) as u8);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

fn extract_content_type_and_boundary(ct_header: Option<&str>) -> (String, Option<String>) {
    let Some(raw) = ct_header else {
        return ("text/plain".to_string(), None);
    };
    let mut parts = raw.split(';');
    let mime = parts
        .next()
        .unwrap_or("text/plain")
        .trim()
        .to_ascii_lowercase();
    let mut boundary = None;
    for param in parts {
        let p = param.trim();
        if let Some((k, v)) = p.split_once('=') {
            if k.trim().eq_ignore_ascii_case("boundary") {
                let b = v.trim().trim_matches('"').trim_matches('\'').to_string();
                if !b.is_empty() {
                    boundary = Some(b);
                }
            }
        }
    }
    (mime, boundary)
}

fn strip_html_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    let mut in_style_or_script = false;
    let lower = html.to_ascii_lowercase();
    let bytes = html.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        if !in_tag && bytes[i] == b'<' {
            let rest_lower = &lower[i..];
            if rest_lower.starts_with("<script") || rest_lower.starts_with("<style") {
                in_style_or_script = true;
            } else if rest_lower.starts_with("</script") || rest_lower.starts_with("</style") {
                in_style_or_script = false;
            } else if rest_lower.starts_with("<br")
                || rest_lower.starts_with("</p")
                || rest_lower.starts_with("</div")
                || rest_lower.starts_with("</li")
            {
                out.push('\n');
            }
            in_tag = true;
            i += 1;
            continue;
        }
        if in_tag {
            if bytes[i] == b'>' {
                in_tag = false;
            }
            i += 1;
            continue;
        }
        if !in_style_or_script {
            let ch = html[i..].chars().next().unwrap_or(' ');
            out.push(ch);
            i += ch.len_utf8();
        } else {
            i += 1;
        }
    }

    out.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn decode_body_part(raw_body: &str, transfer_encoding: Option<&str>) -> String {
    let enc = transfer_encoding
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match enc.as_str() {
        "base64" => {
            let bytes = decode_base64_lenient(raw_body);
            String::from_utf8_lossy(&bytes).to_string()
        }
        "quoted-printable" => {
            let bytes = decode_quoted_printable_bytes(raw_body);
            String::from_utf8_lossy(&bytes).to_string()
        }
        _ => raw_body.to_string(),
    }
}

fn extract_mime_text(headers: &[(String, String)], body: &str) -> (Vec<String>, Vec<String>) {
    let (mime, boundary) = extract_content_type_and_boundary(get_header(headers, "content-type"));
    let cte = get_header(headers, "content-transfer-encoding");

    if mime.starts_with("multipart/") {
        if let Some(bound) = boundary {
            let marker = format!("--{bound}");
            let end_marker = format!("--{bound}--");
            let mut plain_parts = Vec::new();
            let mut html_parts = Vec::new();

            let norm_body = body.replace("\r\n", "\n");
            let mut segments = norm_body.split(&marker);
            let _preamble = segments.next();
            for seg in segments {
                let trimmed = seg.trim_start_matches(['\r', '\n']);
                if trimmed.is_empty() || trimmed.starts_with("--") || seg.starts_with(&end_marker) {
                    continue;
                }
                let (part_hdr_str, part_body) = split_headers_and_body(trimmed);
                let part_headers = parse_headers_map(part_hdr_str);
                let (p, h) = extract_mime_text(&part_headers, part_body);
                plain_parts.extend(p);
                html_parts.extend(h);
            }
            return (plain_parts, html_parts);
        }
    }

    if mime.starts_with("text/plain") || mime.is_empty() {
        let decoded = decode_body_part(body, cte).trim().to_string();
        if decoded.is_empty() {
            (vec![], vec![])
        } else {
            (vec![decoded], vec![])
        }
    } else if mime.starts_with("text/html") {
        let decoded = decode_body_part(body, cte);
        let stripped = strip_html_tags(&decoded);
        if stripped.is_empty() {
            (vec![], vec![])
        } else {
            (vec![], vec![stripped])
        }
    } else {
        (vec![], vec![])
    }
}

fn parse_participants(raw: Option<&str>) -> Vec<EmailParticipant> {
    let Some(val) = raw else {
        return Vec::new();
    };
    let decoded = decode_rfc2047_words(val);
    let mut participants = Vec::new();
    // Split on commas outside double quotes
    let mut chunks = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for ch in decoded.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                cur.push(ch);
            }
            ',' if !in_quotes => {
                chunks.push(cur.clone());
                cur.clear();
            }
            other => cur.push(other),
        }
    }
    if !cur.trim().is_empty() {
        chunks.push(cur);
    }

    for chunk in chunks {
        let item = chunk.trim();
        if item.is_empty() {
            continue;
        }
        if let (Some(lt), Some(gt)) = (item.rfind('<'), item.rfind('>')) {
            if lt < gt {
                let addr = item[lt + 1..gt].trim().to_ascii_lowercase();
                let name_part = item[..lt].trim().trim_matches('"').trim();
                let name = if name_part.is_empty() {
                    None
                } else {
                    Some(name_part.to_string())
                };
                if !addr.is_empty() {
                    participants.push(EmailParticipant { name, address: addr });
                    continue;
                }
            }
        }
        if item.contains('@') {
            let addr = item
                .trim_matches(['<', '>', '"', '\''])
                .trim()
                .to_ascii_lowercase();
            if !addr.is_empty() {
                participants.push(EmailParticipant {
                    name: None,
                    address: addr,
                });
            }
        }
    }
    participants
}

fn parse_email_date(raw: Option<&str>) -> (Option<String>, Option<String>) {
    let Some(val) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return (None, None);
    };
    if let Ok(dt) = DateTime::parse_from_rfc2822(val) {
        let utc = dt.with_timezone(&Utc);
        return (
            Some(utc.to_rfc3339()),
            Some(utc.date_naive().format("%Y-%m-%d").to_string()),
        );
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(val) {
        let utc = dt.with_timezone(&Utc);
        return (
            Some(utc.to_rfc3339()),
            Some(utc.date_naive().format("%Y-%m-%d").to_string()),
        );
    }
    if let Ok(nd) = NaiveDate::parse_from_str(val, "%Y-%m-%d") {
        return (None, Some(nd.format("%Y-%m-%d").to_string()));
    }
    (Some(val.to_string()), None)
}

fn clean_message_id(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .map(|s| s.trim_matches(['<', '>']).trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn parse_rfc5322_email(raw: &str) -> ParsedEmail {
    let (hdr_str, body_str) = split_headers_and_body(raw);
    let headers = parse_headers_map(hdr_str);

    let subject = get_header(&headers, "subject")
        .map(decode_rfc2047_words)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "(No Subject)".to_string());

    let from = parse_participants(get_header(&headers, "from"));
    let to = parse_participants(get_header(&headers, "to"));
    let cc = parse_participants(get_header(&headers, "cc"));

    let (date_iso, date_bucket) = parse_email_date(get_header(&headers, "date"));
    let in_reply_to = clean_message_id(get_header(&headers, "in-reply-to"));

    let (plain_parts, html_parts) = extract_mime_text(&headers, body_str);
    let body_text = if !plain_parts.is_empty() {
        plain_parts.join("\n\n")
    } else if !html_parts.is_empty() {
        html_parts.join("\n\n")
    } else {
        body_str.trim().to_string()
    };

    let message_id = clean_message_id(get_header(&headers, "message-id")).unwrap_or_else(|| {
        let from_addr = from.first().map(|p| p.address.as_str()).unwrap_or("");
        let fp = format!(
            "{}|{}|{}|{}",
            from_addr,
            subject,
            date_iso.as_deref().unwrap_or(""),
            &body_text.chars().take(512).collect::<String>()
        );
        format!("email-sha256:{}", sha256_hex_bytes(fp.as_bytes()))
    });

    ParsedEmail {
        message_id,
        in_reply_to,
        subject,
        from,
        to,
        cc,
        date_iso,
        date_bucket,
        body_text,
    }
}

fn email_json_to_parsed(val: &Value) -> AppResult<ParsedEmail> {
    if let Some(raw_eml) = val
        .get("raw_eml")
        .or_else(|| val.get("raw"))
        .and_then(|v| v.as_str())
    {
        if !raw_eml.trim().is_empty() {
            return Ok(parse_rfc5322_email(raw_eml));
        }
    }

    let subject = val
        .get("subject")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("(No Subject)")
        .to_string();

    let from_str = val.get("from").and_then(|v| v.as_str());
    let to_str = val.get("to").and_then(|v| v.as_str());
    let cc_str = val.get("cc").and_then(|v| v.as_str());

    let mut from = parse_participants(from_str);
    if from.is_empty() {
        if let Some(arr) = val.get("from").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    from.extend(parse_participants(Some(s)));
                }
            }
        }
    }
    let mut to = parse_participants(to_str);
    if to.is_empty() {
        if let Some(arr) = val.get("to").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    to.extend(parse_participants(Some(s)));
                }
            }
        }
    }
    let mut cc = parse_participants(cc_str);
    if cc.is_empty() {
        if let Some(arr) = val.get("cc").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(s) = item.as_str() {
                    cc.extend(parse_participants(Some(s)));
                }
            }
        }
    }

    let (date_iso, date_bucket) = parse_email_date(val.get("date").and_then(|v| v.as_str()));
    let in_reply_to = clean_message_id(val.get("in_reply_to").and_then(|v| v.as_str()));
    let body_text = val
        .get("body")
        .or_else(|| val.get("text"))
        .or_else(|| val.get("content"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    if body_text.is_empty() && subject == "(No Subject)" {
        return Err(AppError::BadRequest(
            "Email JSON message missing both subject and body/text/content".into(),
        ));
    }

    let message_id = clean_message_id(
        val.get("message_id")
            .or_else(|| val.get("external_id"))
            .or_else(|| val.get("id"))
            .and_then(|v| v.as_str()),
    )
    .unwrap_or_else(|| {
        let from_addr = from.first().map(|p| p.address.as_str()).unwrap_or("");
        let fp = format!(
            "{}|{}|{}|{}",
            from_addr,
            subject,
            date_iso.as_deref().unwrap_or(""),
            &body_text.chars().take(512).collect::<String>()
        );
        format!("email-sha256:{}", sha256_hex_bytes(fp.as_bytes()))
    });

    Ok(ParsedEmail {
        message_id,
        in_reply_to,
        subject,
        from,
        to,
        cc,
        date_iso,
        date_bucket,
        body_text,
    })
}

fn parsed_email_to_store_input(
    email: &ParsedEmail,
    topic: &str,
    connector_id: Option<Uuid>,
    project_id: Option<Uuid>,
    workspace_id: Option<Uuid>,
) -> StoreTurnInput {
    let from_line = if email.from.is_empty() {
        "Unknown".to_string()
    } else {
        email
            .from
            .iter()
            .map(|p| match &p.name {
                Some(n) => format!("{n} <{}>", p.address),
                None => p.address.clone(),
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    let to_line = email
        .to
        .iter()
        .map(|p| match &p.name {
            Some(n) => format!("{n} <{}>", p.address),
            None => p.address.clone(),
        })
        .collect::<Vec<_>>()
        .join(", ");
    let cc_line = email
        .cc
        .iter()
        .map(|p| match &p.name {
            Some(n) => format!("{n} <{}>", p.address),
            None => p.address.clone(),
        })
        .collect::<Vec<_>>()
        .join(", ");

    let mut content = format!("Subject: {}\nFrom: {}\n", email.subject, from_line);
    if !to_line.is_empty() {
        content.push_str(&format!("To: {}\n", to_line));
    }
    if !cc_line.is_empty() {
        content.push_str(&format!("Cc: {}\n", cc_line));
    }
    if let Some(ref d) = email.date_iso {
        content.push_str(&format!("Date: {}\n", d));
    }
    content.push_str(&format!("Message-ID: <{}>\n", email.message_id));
    if let Some(ref irt) = email.in_reply_to {
        content.push_str(&format!("In-Reply-To: <{}>\n", irt));
    }
    content.push('\n');
    content.push_str(email.body_text.trim());

    let mut entities: Vec<EntityInput> = Vec::new();
    let mut relations: Vec<RelationInput> = Vec::new();
    let mut seen_people: HashSet<String> = HashSet::new();

    let email_node_name = email.subject.clone();
    entities.push(EntityInput {
        name: email_node_name.clone(),
        node_type: "email".to_string(),
        description: Some(format!("Email from {} — {}", from_line, email.subject)),
        properties: Some(json!({
            "message_id": email.message_id,
            "subject": email.subject,
            "from": from_line,
            "to": to_line,
            "date": email.date_iso,
            "in_reply_to": email.in_reply_to,
        })),
    });

    for p in &email.from {
        if seen_people.insert(p.address.clone()) {
            entities.push(EntityInput {
                name: p.display_name(),
                node_type: "person".to_string(),
                description: Some(format!("Email participant <{}>", p.address)),
                properties: Some(json!({ "email": p.address })),
            });
        }
        relations.push(RelationInput {
            source: p.display_name(),
            source_type: Some("person".to_string()),
            relation: "sent".to_string(),
            target: email_node_name.clone(),
            target_type: Some("email".to_string()),
            weight: Some(1.0),
        });
    }

    for p in email.to.iter().chain(email.cc.iter()) {
        if seen_people.insert(p.address.clone()) {
            entities.push(EntityInput {
                name: p.display_name(),
                node_type: "person".to_string(),
                description: Some(format!("Email participant <{}>", p.address)),
                properties: Some(json!({ "email": p.address })),
            });
        }
        relations.push(RelationInput {
            source: email_node_name.clone(),
            source_type: Some("email".to_string()),
            relation: "sent_to".to_string(),
            target: p.display_name(),
            target_type: Some("person".to_string()),
            weight: Some(0.9),
        });
    }

    let summary = email.body_text.trim().chars().take(200).collect::<String>();

    StoreTurnInput {
        source_agent: "email-connector".to_string(),
        topic: topic.to_string(),
        user_message: None,
        assistant_message: None,
        content: Some(content),
        role: Some("email".to_string()),
        thread_id: None,
        thread_title: Some(email.subject.clone()),
        date: email.date_bucket.clone(),
        model: None,
        summary: Some(summary.clone()),
        tags: vec!["email".to_string()],
        is_private: false,
        pinned: false,
        handoff: Some(HandoffInput {
            current_goal: None,
            key_decisions: None,
            open_next_steps: None,
            summary: Some(summary),
        }),
        entities,
        relations,
        metadata: Some(json!({
            "message_id": email.message_id,
            "in_reply_to": email.in_reply_to,
            "from": from_line,
            "to": to_line,
            "cc": cc_line,
            "subject": email.subject,
            "date": email.date_iso,
        })),
        memory_type: Some("email".to_string()),
        source_connector_id: connector_id,
        external_id: Some(email.message_id.clone()),
        project_id,
        workspace_id,
    }
}

async fn ingest_email_inner(state: &AppState, req: IngestEmailRequest) -> AppResult<IngestResponse> {
    let topic = req
        .topic
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("imported-emails")
        .to_string();

    let fmt = req
        .format
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();

    let mut parsed_emails: Vec<ParsedEmail> = Vec::new();

    if let Some(ref msgs) = req.messages {
        for m in msgs {
            parsed_emails.push(email_json_to_parsed(m)?);
        }
    }

    if let Some(ref raw_content) = req.content {
        if !raw_content.trim().is_empty() {
            if fmt == "json" {
                let val: Value = serde_json::from_str(raw_content)
                    .map_err(|e| AppError::BadRequest(format!("Invalid email JSON: {e}")))?;
                if let Some(arr) = val.as_array() {
                    for item in arr {
                        parsed_emails.push(email_json_to_parsed(item)?);
                    }
                } else {
                    parsed_emails.push(email_json_to_parsed(&val)?);
                }
            } else if fmt == "eml" {
                parsed_emails.push(parse_rfc5322_email(raw_content));
            } else {
                // "mbox" or auto-detect
                let chunks = split_mbox_messages(raw_content);
                for chunk in chunks {
                    parsed_emails.push(parse_rfc5322_email(&chunk));
                }
            }
        }
    }

    if parsed_emails.is_empty() {
        return Err(AppError::BadRequest(
            "Provide email 'content' (MBOX/EML) or 'messages' array".into(),
        ));
    }

    ingest_parsed_emails(
        state,
        &parsed_emails,
        &topic,
        req.connector_id,
        req.project_id,
        req.workspace_id,
    )
    .await
}

async fn ingest_parsed_emails(
    state: &AppState,
    parsed_emails: &[ParsedEmail],
    topic: &str,
    connector_id: Option<Uuid>,
    project_id: Option<Uuid>,
    workspace_id: Option<Uuid>,
) -> AppResult<IngestResponse> {
    let mut items_processed = 0usize;
    let mut memories_created = 0usize;
    let mut memories_skipped = 0usize;
    let mut nodes_created = 0usize;
    let mut edges_created = 0usize;
    let mut memory_ids = Vec::new();

    for email in parsed_emails {
        items_processed += 1;
        let input = parsed_email_to_store_input(email, topic, connector_id, project_id, workspace_id);
        let res = store_turn(state, input).await?;
        if res.skipped {
            memories_skipped += 1;
        } else {
            memories_created += res.memory_ids.len();
            nodes_created += res.graph_nodes_upserted;
            edges_created += res.graph_edges_upserted;
            memory_ids.extend(res.memory_ids);
        }
    }

    Ok(IngestResponse {
        items_processed,
        memories_created,
        memories_skipped,
        nodes_created,
        edges_created,
        memory_ids,
    })
}

// =============================================================================
// IMAPv4 Protocol & RFC 3501 Literal Framing
// =============================================================================

enum ImapTransport {
    Tls(tokio_rustls::client::TlsStream<TcpStream>),
    Plain(TcpStream),
}

impl ImapTransport {
    async fn read_buf(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            ImapTransport::Tls(s) => s.read(buf).await,
            ImapTransport::Plain(s) => s.read(buf).await,
        }
    }

    async fn write_all(&mut self, buf: &[u8]) -> std::io::Result<()> {
        match self {
            ImapTransport::Tls(s) => {
                s.write_all(buf).await?;
                s.flush().await
            }
            ImapTransport::Plain(s) => {
                s.write_all(buf).await?;
                s.flush().await
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct ImapResponseBlock {
    pub raw_bytes: Vec<u8>,
    pub literals: Vec<Vec<u8>>,
    pub status_ok: bool,
    pub status_line: String,
}

/// Parses an `{N}` or `{N+}` literal size suffix at the end of a CRLF/LF line.
fn parse_imap_literal_len(line: &[u8]) -> Option<usize> {
    let trimmed = if let Some(s) = line.strip_suffix(b"\r\n") {
        s
    } else if let Some(s) = line.strip_suffix(b"\n") {
        s
    } else {
        line
    };
    if !trimmed.ends_with(b"}") {
        return None;
    }
    let open = trimmed.iter().rposition(|&b| b == b'{')?;
    let inner = std::str::from_utf8(&trimmed[open + 1..trimmed.len() - 1]).ok()?;
    let num_str = inner.strip_suffix('+').unwrap_or(inner);
    num_str.parse::<usize>().ok()
}

/// Reads an IMAP response from any `AsyncRead` stream until the tagged completion line (`tag OK/NO/BAD`),
/// preserving exact `{N}\r\n<N bytes>` literal blocks without misinterpreting `\r\n` inside literals.
pub async fn read_imap_tagged_response<R: AsyncRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    tag: &str,
) -> AppResult<ImapResponseBlock> {
    let mut raw_bytes = Vec::new();
    let mut literals = Vec::new();

    loop {
        let line = read_crlf_line(reader, buf).await?;
        if line.is_empty() {
            return Err(AppError::Internal(
                "Unexpected EOF from IMAP server while waiting for tagged response".into(),
            ));
        }
        raw_bytes.extend_from_slice(&line);

        if let Some(lit_len) = parse_imap_literal_len(&line) {
            if lit_len > 32 * 1024 * 1024 {
                return Err(AppError::BadRequest(format!(
                    "IMAP literal size {lit_len} exceeds 32MB safety cap"
                )));
            }
            let lit_data = read_exact_bytes(reader, buf, lit_len).await?;
            raw_bytes.extend_from_slice(&lit_data);
            literals.push(lit_data);
            continue;
        }

        let line_str = String::from_utf8_lossy(&line);
        let trimmed = line_str.trim();
        if let Some(rest) = trimmed.strip_prefix(tag) {
            if rest.starts_with(' ') {
                let upper = rest.trim().to_ascii_uppercase();
                let status_ok = upper.starts_with("OK");
                if upper.starts_with("OK") || upper.starts_with("NO") || upper.starts_with("BAD") {
                    return Ok(ImapResponseBlock {
                        raw_bytes,
                        literals,
                        status_ok,
                        status_line: trimmed.to_string(),
                    });
                }
            }
        }
    }
}

/// Parses raw IMAP FETCH response bytes (handling RFC 3501 `{N}\r\n<N bytes>` literals)
/// into `(Option<uid>, rfc822_bytes)` pairs.
pub fn parse_imap_fetch_literals(data: &[u8]) -> Vec<(Option<u64>, Vec<u8>)> {
    let mut results = Vec::new();
    let mut pos = 0usize;
    let mut current_uid: Option<u64> = None;

    while pos < data.len() {
        // Scan to end of current line
        let line_end = data[pos..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|p| pos + p + 1)
            .unwrap_or(data.len());
        let line = &data[pos..line_end];
        let line_str = String::from_utf8_lossy(line);

        if line_str.starts_with("* ") && line_str.to_ascii_uppercase().contains("FETCH") {
            current_uid = extract_uid_from_line(&line_str);
        } else if let Some(u) = extract_uid_from_line(&line_str) {
            if current_uid.is_none() {
                current_uid = Some(u);
            }
        }

        pos = line_end;

        if let Some(lit_len) = parse_imap_literal_len(line) {
            let end = pos.saturating_add(lit_len).min(data.len());
            let lit_bytes = data[pos..end].to_vec();
            pos = end;
            let upper_line = line_str.to_ascii_uppercase();
            if upper_line.contains("RFC822") || upper_line.contains("BODY[]") {
                results.push((current_uid, lit_bytes));
            }
            // Check trailing segment after literal for UID if it appeared after literal
            let rem_end = data[pos..]
                .iter()
                .position(|&b| b == b'\n')
                .map(|p| pos + p + 1)
                .unwrap_or(data.len());
            if rem_end > pos {
                let rem_str = String::from_utf8_lossy(&data[pos..rem_end]);
                if let Some(last) = results.last_mut() {
                    if last.0.is_none() {
                        last.0 = extract_uid_from_line(&rem_str);
                    }
                }
                pos = rem_end;
            }
            current_uid = None;
        }
    }

    results
}

fn extract_uid_from_line(line: &str) -> Option<u64> {
    let upper = line.to_ascii_uppercase();
    let idx = upper.find("UID ")?;
    let after = &line[idx + 4..];
    let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u64>().ok()
}

async fn read_crlf_line<R: AsyncRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
) -> AppResult<Vec<u8>> {
    loop {
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=pos).collect();
            return Ok(line);
        }
        let mut tmp = [0u8; 4096];
        let n = tokio::time::timeout(Duration::from_secs(30), reader.read(&mut tmp))
            .await
            .map_err(|_| AppError::Internal("IMAP read timed out".into()))?
            .map_err(|e| AppError::Internal(format!("IMAP read error: {e}")))?;
        if n == 0 {
            if buf.is_empty() {
                return Ok(Vec::new());
            }
            return Ok(std::mem::take(buf));
        }
        buf.extend_from_slice(&tmp[..n]);
    }
}

async fn read_exact_bytes<R: AsyncRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    len: usize,
) -> AppResult<Vec<u8>> {
    while buf.len() < len {
        let mut tmp = [0u8; 8192];
        let n = tokio::time::timeout(Duration::from_secs(30), reader.read(&mut tmp))
            .await
            .map_err(|_| AppError::Internal("IMAP literal read timed out".into()))?
            .map_err(|e| AppError::Internal(format!("IMAP literal read error: {e}")))?;
        if n == 0 {
            return Err(AppError::Internal(format!(
                "Unexpected EOF reading IMAP literal ({} / {} bytes)",
                buf.len(),
                len
            )));
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    Ok(buf.drain(..len).collect())
}

async fn read_imap_line_transport(
    stream: &mut ImapTransport,
    buf: &mut Vec<u8>,
) -> AppResult<Vec<u8>> {
    loop {
        if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            return Ok(buf.drain(..=pos).collect());
        }
        let mut tmp = [0u8; 4096];
        let n = tokio::time::timeout(Duration::from_secs(30), stream.read_buf(&mut tmp))
            .await
            .map_err(|_| AppError::Internal("IMAP read timed out".into()))?
            .map_err(|e| AppError::Internal(format!("IMAP read error: {e}")))?;
        if n == 0 {
            if buf.is_empty() {
                return Ok(Vec::new());
            }
            return Ok(std::mem::take(buf));
        }
        buf.extend_from_slice(&tmp[..n]);
    }
}

async fn read_imap_exact_transport(
    stream: &mut ImapTransport,
    buf: &mut Vec<u8>,
    len: usize,
) -> AppResult<Vec<u8>> {
    while buf.len() < len {
        let mut tmp = [0u8; 8192];
        let n = tokio::time::timeout(Duration::from_secs(30), stream.read_buf(&mut tmp))
            .await
            .map_err(|_| AppError::Internal("IMAP literal read timed out".into()))?
            .map_err(|e| AppError::Internal(format!("IMAP literal read error: {e}")))?;
        if n == 0 {
            return Err(AppError::Internal("Unexpected EOF in IMAP literal".into()));
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    Ok(buf.drain(..len).collect())
}

async fn send_imap_cmd(
    stream: &mut ImapTransport,
    buf: &mut Vec<u8>,
    tag: &str,
    cmd: &str,
) -> AppResult<ImapResponseBlock> {
    let wire = format!("{tag} {cmd}\r\n");
    stream
        .write_all(wire.as_bytes())
        .await
        .map_err(|e| AppError::Internal(format!("IMAP write error: {e}")))?;

    let mut raw_bytes = Vec::new();
    let mut literals = Vec::new();

    loop {
        let line = read_imap_line_transport(stream, buf).await?;
        if line.is_empty() {
            return Err(AppError::Internal("IMAP connection closed unexpectedly".into()));
        }
        raw_bytes.extend_from_slice(&line);

        if let Some(lit_len) = parse_imap_literal_len(&line) {
            if lit_len > 32 * 1024 * 1024 {
                return Err(AppError::BadRequest(format!(
                    "IMAP literal size {lit_len} exceeds 32MB safety cap"
                )));
            }
            let lit_data = read_imap_exact_transport(stream, buf, lit_len).await?;
            raw_bytes.extend_from_slice(&lit_data);
            literals.push(lit_data);
            continue;
        }

        let line_str = String::from_utf8_lossy(&line);
        let trimmed = line_str.trim();
        if let Some(rest) = trimmed.strip_prefix(tag) {
            if rest.starts_with(' ') {
                let upper = rest.trim().to_ascii_uppercase();
                let status_ok = upper.starts_with("OK");
                if upper.starts_with("OK") || upper.starts_with("NO") || upper.starts_with("BAD") {
                    return Ok(ImapResponseBlock {
                        raw_bytes,
                        literals,
                        status_ok,
                        status_line: trimmed.to_string(),
                    });
                }
            }
        }
    }
}

fn escape_imap_quoted(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

async fn sync_imap_connector(
    state: &AppState,
    connector: &IngestionConnector,
) -> AppResult<(IngestResponse, Option<Value>)> {
    let cfg = &connector.config;
    let host = cfg
        .get("host")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("IMAP connector config missing 'host'".into()))?;
    let use_tls = cfg.get("tls").and_then(|v| v.as_bool()).unwrap_or(true);
    let port = cfg
        .get("port")
        .and_then(|v| v.as_u64())
        .unwrap_or(if use_tls { 993 } else { 143 }) as u16;
    let username = cfg
        .get("username")
        .or_else(|| cfg.get("user"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("IMAP connector config missing 'username'".into()))?;
    let password = cfg
        .get("app_password")
        .or_else(|| cfg.get("password"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("IMAP connector config missing 'password' or 'app_password'".into())
        })?;
    let mailbox = cfg
        .get("mailbox")
        .or_else(|| cfg.get("folder"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("INBOX");
    let max_messages = cfg
        .get("max_messages")
        .and_then(|v| v.as_u64())
        .unwrap_or(50)
        .clamp(1, 200) as usize;
    let last_uid = cfg.get("last_uid").and_then(|v| v.as_u64()).unwrap_or(0);

    let tcp = tokio::time::timeout(
        Duration::from_secs(15),
        TcpStream::connect((host, port)),
    )
    .await
    .map_err(|_| AppError::Internal(format!("IMAP connect timed out to {host}:{port}")))?
    .map_err(|e| AppError::Internal(format!("IMAP TCP connect failed to {host}:{port}: {e}")))?;

    let mut stream = if use_tls {
        ensure_rustls_crypto_provider();
        let root_store = rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        };
        #[allow(deprecated)]
        let tls_cfg = rustls::ClientConfig::builder()
            .with_root_certificates(root_store)
            .with_no_client_auth();
        let connector_tls = TlsConnector::from(Arc::new(tls_cfg));
        let server_name = ServerName::try_from(host.to_string())
            .map_err(|_| AppError::BadRequest(format!("Invalid TLS hostname '{host}'")))?;
        let tls_stream = tokio::time::timeout(
            Duration::from_secs(15),
            connector_tls.connect(server_name, tcp),
        )
        .await
        .map_err(|_| AppError::Internal("IMAP TLS handshake timed out".into()))?
        .map_err(|e| AppError::Internal(format!("IMAP TLS handshake failed: {e}")))?;
        ImapTransport::Tls(tls_stream)
    } else {
        ImapTransport::Plain(tcp)
    };

    let mut buf = Vec::new();
    let greeting = read_imap_line_transport(&mut stream, &mut buf).await?;
    let greeting_str = String::from_utf8_lossy(&greeting);
    if !greeting_str.trim_start().starts_with("* OK")
        && !greeting_str.trim_start().starts_with("* PREAUTH")
    {
        return Err(AppError::Internal(format!(
            "Unexpected IMAP greeting: {}",
            greeting_str.trim()
        )));
    }

    let login_resp = send_imap_cmd(
        &mut stream,
        &mut buf,
        "A001",
        &format!(
            "LOGIN \"{}\" \"{}\"",
            escape_imap_quoted(username),
            escape_imap_quoted(password)
        ),
    )
    .await?;
    if !login_resp.status_ok {
        return Err(AppError::Unauthorized(format!(
            "IMAP LOGIN failed: {}",
            login_resp.status_line
        )));
    }

    let select_resp = send_imap_cmd(
        &mut stream,
        &mut buf,
        "A002",
        &format!("SELECT \"{}\"", escape_imap_quoted(mailbox)),
    )
    .await?;
    if !select_resp.status_ok {
        return Err(AppError::BadRequest(format!(
            "IMAP SELECT '{}' failed: {}",
            mailbox, select_resp.status_line
        )));
    }

    let search_cmd = if last_uid > 0 {
        format!("UID SEARCH UID {}:*", last_uid + 1)
    } else {
        "UID SEARCH ALL".to_string()
    };
    let search_resp = send_imap_cmd(&mut stream, &mut buf, "A003", &search_cmd).await?;
    if !search_resp.status_ok {
        return Err(AppError::Internal(format!(
            "IMAP UID SEARCH failed: {}",
            search_resp.status_line
        )));
    }

    let search_text = String::from_utf8_lossy(&search_resp.raw_bytes);
    let mut uids: Vec<u64> = Vec::new();
    for line in search_text.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("* SEARCH") {
            for tok in rest.split_whitespace() {
                if let Ok(u) = tok.parse::<u64>() {
                    if u > last_uid {
                        uids.push(u);
                    }
                }
            }
        }
    }

    if uids.len() > max_messages {
        let start = uids.len() - max_messages;
        uids = uids[start..].to_vec();
    }

    let mut parsed_emails = Vec::new();
    let mut max_uid_seen = last_uid;

    for (chunk_idx, chunk) in uids.chunks(25).enumerate() {
        let uid_set = chunk
            .iter()
            .map(|u| u.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let tag = format!("A{:03}", 4 + chunk_idx);
        let fetch_resp = send_imap_cmd(
            &mut stream,
            &mut buf,
            &tag,
            &format!("UID FETCH {uid_set} (UID RFC822)"),
        )
        .await?;
        if !fetch_resp.status_ok {
            return Err(AppError::Internal(format!(
                "IMAP UID FETCH failed: {}",
                fetch_resp.status_line
            )));
        }

        let messages = parse_imap_fetch_literals(&fetch_resp.raw_bytes);
        for (uid_opt, raw_msg) in messages {
            if let Some(u) = uid_opt {
                if u > max_uid_seen {
                    max_uid_seen = u;
                }
            }
            let raw_str = String::from_utf8_lossy(&raw_msg);
            parsed_emails.push(parse_rfc5322_email(&raw_str));
        }
    }

    let _ = send_imap_cmd(&mut stream, &mut buf, "A999", "LOGOUT").await;

    let res = ingest_parsed_emails(
        state,
        &parsed_emails,
        &connector.topic_slug,
        Some(connector.id),
        None,
        None,
    )
    .await?;

    let updated_cfg = if max_uid_seen > last_uid {
        let mut next = connector.config.clone();
        if let Some(obj) = next.as_object_mut() {
            obj.insert("last_uid".to_string(), json!(max_uid_seen));
        }
        Some(next)
    } else {
        None
    };

    Ok((res, updated_cfg))
}

// =============================================================================
// Gmail REST API + OAuth2 Refresh Token Sync
// =============================================================================

async fn sync_gmail_connector(
    state: &AppState,
    connector: &IngestionConnector,
) -> AppResult<IngestResponse> {
    let cfg = &connector.config;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

    let static_token = cfg
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let access_token = if let Some(tok) = static_token {
        tok
    } else {
        let refresh_token = cfg
            .get("refresh_token")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest(
                    "Gmail connector requires 'access_token' or 'refresh_token'".into(),
                )
            })?;
        let client_id = cfg
            .get("client_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest(
                    "Gmail OAuth2 refresh requires 'client_id'".into(),
                )
            })?;
        let client_secret = cfg
            .get("client_secret")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest(
                    "Gmail OAuth2 refresh requires 'client_secret'".into(),
                )
            })?;

        let token_url = cfg
            .get("token_url")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("https://oauth2.googleapis.com/token");
        validate_http_url(token_url, "token_url")?;

        let resp = client
            .post(token_url)
            .form(&[
                ("client_id", client_id),
                ("client_secret", client_secret),
                ("refresh_token", refresh_token),
                ("grant_type", "refresh_token"),
            ])
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("Gmail OAuth2 token request failed: {e}")))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(AppError::Unauthorized(format!(
                "Gmail OAuth2 token exchange failed ({status}): {body}"
            )));
        }

        let token_json: Value = resp
            .json()
            .await
            .map_err(|e| AppError::Internal(format!("Invalid Gmail token JSON: {e}")))?;
        token_json
            .get("access_token")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .ok_or_else(|| {
                AppError::Internal("Gmail OAuth2 response missing access_token".into())
            })?
    };

    let api_base = cfg
        .get("api_base")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("https://gmail.googleapis.com");
    validate_http_url(api_base, "api_base")?;
    let api_base = api_base.trim_end_matches('/');

    let max_messages = cfg
        .get("max_messages")
        .and_then(|v| v.as_u64())
        .unwrap_or(50)
        .clamp(1, 200);
    let query = cfg
        .get("query")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();

    let mut list_url = format!(
        "{api_base}/gmail/v1/users/me/messages?maxResults={max_messages}"
    );
    if !query.is_empty() {
        let encoded_q: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
        list_url.push_str(&format!("&q={encoded_q}"));
    }

    let list_resp = client
        .get(&list_url)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("Gmail list request failed: {e}")))?;
    if !list_resp.status().is_success() {
        let status = list_resp.status();
        let body = list_resp.text().await.unwrap_or_default();
        return Err(AppError::Internal(format!(
            "Gmail messages list failed ({status}): {body}"
        )));
    }
    let list_json: Value = list_resp
        .json()
        .await
        .map_err(|e| AppError::Internal(format!("Invalid Gmail list JSON: {e}")))?;

    let msg_refs = list_json
        .get("messages")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut parsed_emails = Vec::new();
    for item in msg_refs {
        let Some(msg_id) = item.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let msg_url = format!("{api_base}/gmail/v1/users/me/messages/{msg_id}?format=raw");
        let msg_resp = client
            .get(&msg_url)
            .bearer_auth(&access_token)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("Gmail message fetch failed: {e}")))?;
        if !msg_resp.status().is_success() {
            let status = msg_resp.status();
            let body = msg_resp.text().await.unwrap_or_default();
            return Err(AppError::Internal(format!(
                "Gmail message fetch {msg_id} failed ({status}): {body}"
            )));
        }
        let msg_json: Value = msg_resp
            .json()
            .await
            .map_err(|e| AppError::Internal(format!("Invalid Gmail message JSON: {e}")))?;
        if let Some(raw_b64) = msg_json.get("raw").and_then(|v| v.as_str()) {
            let raw_bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(raw_b64.as_bytes())
                .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(raw_b64.as_bytes()))
                .map_err(|e| AppError::Internal(format!("Invalid Gmail base64url payload: {e}")))?;
            let raw_str = String::from_utf8_lossy(&raw_bytes);
            parsed_emails.push(parse_rfc5322_email(&raw_str));
        }
    }

    ingest_parsed_emails(
        state,
        &parsed_emails,
        &connector.topic_slug,
        Some(connector.id),
        None,
        None,
    )
    .await
}

// =============================================================================
// MBOX Connector Sync
// =============================================================================

async fn sync_mbox_connector(
    state: &AppState,
    connector: &IngestionConnector,
) -> AppResult<IngestResponse> {
    let cfg = &connector.config;
    let inline_content = cfg
        .get("content")
        .or_else(|| cfg.get("mbox"))
        .or_else(|| cfg.get("eml"))
        .and_then(|v| v.as_str())
        .map(String::from);

    let file_content = if inline_content.is_none() {
        if let Some(path) = cfg
            .get("path")
            .or_else(|| cfg.get("file_path"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(tokio::fs::read_to_string(path).await.map_err(|e| {
                AppError::BadRequest(format!("Failed reading MBOX/EML file '{path}': {e}"))
            })?)
        } else {
            None
        }
    } else {
        inline_content
    };

    let messages = cfg
        .get("messages")
        .and_then(|v| v.as_array())
        .cloned();

    let format = cfg
        .get("format")
        .and_then(|v| v.as_str())
        .map(String::from);

    ingest_email_inner(
        state,
        IngestEmailRequest {
            format,
            content: file_content,
            messages,
            topic: Some(connector.topic_slug.clone()),
            connector_id: Some(connector.id),
            project_id: None,
            workspace_id: None,
        },
    )
    .await
}

// =============================================================================
// Plaud Recording Normalization & Live Sync
// =============================================================================

#[derive(Debug, Clone)]
pub struct NormalizedPlaudRecording {
    pub external_id: String,
    pub title: String,
    pub transcript: String,
    pub summary: String,
    pub highlights: Vec<String>,
    pub action_items: Vec<String>,
    pub speakers: Vec<String>,
    pub duration_seconds: Option<u64>,
    pub recorded_at: Option<String>,
    pub date_bucket: Option<String>,
    pub audio_url: Option<String>,
    pub raw_metadata: Value,
}

fn extract_string_list(val: Option<&Value>) -> Vec<String> {
    let Some(v) = val else {
        return Vec::new();
    };
    if let Some(arr) = v.as_array() {
        arr.iter()
            .filter_map(|item| {
                item.as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .or_else(|| {
                        item.get("text")
                            .or_else(|| item.get("title"))
                            .or_else(|| item.get("name"))
                            .and_then(|x| x.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(String::from)
                    })
            })
            .collect()
    } else if let Some(s) = v.as_str() {
        s.lines()
            .map(|l| l.trim().trim_start_matches(['-', '*', '•']).trim().to_string())
            .filter(|l| !l.is_empty())
            .collect()
    } else {
        Vec::new()
    }
}

pub fn normalize_plaud_recording(val: &Value) -> AppResult<NormalizedPlaudRecording> {
    let obj = val
        .as_object()
        .ok_or_else(|| AppError::BadRequest("Plaud recording entry must be a JSON object".into()))?;

    let title = obj
        .get("title")
        .or_else(|| obj.get("name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Plaud Recording")
        .to_string();

    let transcript = obj
        .get("transcript")
        .or_else(|| obj.get("content"))
        .or_else(|| obj.get("text"))
        .and_then(|v| {
            v.as_str().map(String::from).or_else(|| {
                v.as_array().map(|arr| {
                    arr.iter()
                        .filter_map(|seg| {
                            let spk = seg.get("speaker").and_then(|s| s.as_str());
                            let txt = seg
                                .get("text")
                                .or_else(|| seg.get("content"))
                                .and_then(|s| s.as_str())?;
                            Some(match spk {
                                Some(s) if !s.trim().is_empty() => format!("{}: {}", s.trim(), txt.trim()),
                                _ => txt.trim().to_string(),
                            })
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                })
            })
        })
        .unwrap_or_default()
        .trim()
        .to_string();

    let summary = obj
        .get("summary")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();

    let highlights = extract_string_list(obj.get("highlights"));
    let action_items = extract_string_list(obj.get("action_items"));
    let speakers = extract_string_list(obj.get("speakers"));

    if transcript.is_empty() && summary.is_empty() && highlights.is_empty() {
        return Err(AppError::BadRequest(
            "Plaud recording missing transcript, summary, and highlights".into(),
        ));
    }

    let duration_seconds = obj.get("duration_seconds").and_then(|v| v.as_u64());
    let recorded_at = obj
        .get("recorded_at")
        .or_else(|| obj.get("created_at"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let date_bucket = recorded_at.as_deref().and_then(|s| {
        DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|dt| dt.with_timezone(&Utc).date_naive().format("%Y-%m-%d").to_string())
            .or_else(|| {
                NaiveDate::parse_from_str(s.get(..10).unwrap_or(s), "%Y-%m-%d")
                    .ok()
                    .map(|d| d.format("%Y-%m-%d").to_string())
            })
    });

    let audio_url = obj
        .get("audio_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let external_id = obj
        .get("recording_id")
        .or_else(|| obj.get("external_id"))
        .or_else(|| obj.get("id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            let fp = format!(
                "{}|{}|{}",
                title,
                recorded_at.as_deref().unwrap_or(""),
                &transcript.chars().take(512).collect::<String>()
            );
            format!("plaud-sha256:{}", sha256_hex_bytes(fp.as_bytes()))
        });

    let raw_metadata = json!({
        "recording_id": obj.get("recording_id").or_else(|| obj.get("id")),
        "duration_seconds": duration_seconds,
        "recorded_at": recorded_at,
        "audio_url": audio_url,
        "speakers": speakers,
        "highlights": highlights,
        "action_items": action_items,
    });

    Ok(NormalizedPlaudRecording {
        external_id,
        title,
        transcript,
        summary,
        highlights,
        action_items,
        speakers,
        duration_seconds,
        recorded_at,
        date_bucket,
        audio_url,
        raw_metadata,
    })
}

pub fn plaud_to_store_input(
    rec: &NormalizedPlaudRecording,
    topic: &str,
    connector_id: Option<Uuid>,
    project_id: Option<Uuid>,
    workspace_id: Option<Uuid>,
) -> StoreTurnInput {
    let mut content = format!("# Plaud Recording: {}\n", rec.title);
    if let Some(ref ts) = rec.recorded_at {
        content.push_str(&format!("Recorded At: {ts}\n"));
    }
    if let Some(dur) = rec.duration_seconds {
        content.push_str(&format!("Duration: {}s\n", dur));
    }
    if !rec.speakers.is_empty() {
        content.push_str(&format!("Speakers: {}\n", rec.speakers.join(", ")));
    }
    if let Some(ref url) = rec.audio_url {
        content.push_str(&format!("Audio URL: {url}\n"));
    }
    if !rec.summary.is_empty() {
        content.push_str(&format!("\n## Summary\n{}\n", rec.summary));
    }
    if !rec.highlights.is_empty() {
        content.push_str("\n## Highlights\n");
        for h in &rec.highlights {
            content.push_str(&format!("- {h}\n"));
        }
    }
    if !rec.action_items.is_empty() {
        content.push_str("\n## Action Items\n");
        for a in &rec.action_items {
            content.push_str(&format!("- {a}\n"));
        }
    }
    if !rec.transcript.is_empty() {
        content.push_str(&format!("\n## Transcript\n{}\n", rec.transcript));
    }

    let mut entities = Vec::new();
    let mut relations = Vec::new();

    entities.push(EntityInput {
        name: rec.title.clone(),
        node_type: "plaud".to_string(),
        description: Some(if rec.summary.is_empty() {
            format!("Plaud recording {}", rec.title)
        } else {
            rec.summary.clone()
        }),
        properties: Some(json!({
            "recording_id": rec.external_id,
            "duration_seconds": rec.duration_seconds,
            "recorded_at": rec.recorded_at,
            "audio_url": rec.audio_url,
        })),
    });

    for spk in &rec.speakers {
        entities.push(EntityInput {
            name: spk.clone(),
            node_type: "person".to_string(),
            description: Some(format!("Speaker in Plaud recording '{}'", rec.title)),
            properties: Some(json!({})),
        });
        relations.push(RelationInput {
            source: spk.clone(),
            source_type: Some("person".to_string()),
            relation: "spoke_in".to_string(),
            target: rec.title.clone(),
            target_type: Some("plaud".to_string()),
            weight: Some(1.0),
        });
    }

    for action in &rec.action_items {
        entities.push(EntityInput {
            name: action.clone(),
            node_type: "decision".to_string(),
            description: Some(format!("Action item from Plaud '{}'", rec.title)),
            properties: Some(json!({ "source": "plaud_action_item" })),
        });
        relations.push(RelationInput {
            source: rec.title.clone(),
            source_type: Some("plaud".to_string()),
            relation: "produced_action".to_string(),
            target: action.clone(),
            target_type: Some("decision".to_string()),
            weight: Some(1.0),
        });
    }

    let effective_summary = if !rec.summary.is_empty() {
        rec.summary.clone()
    } else {
        rec.transcript.chars().take(200).collect()
    };

    StoreTurnInput {
        source_agent: "plaud".to_string(),
        topic: topic.to_string(),
        user_message: None,
        assistant_message: None,
        content: Some(content),
        role: Some("transcript".to_string()),
        thread_id: None,
        thread_title: Some(rec.title.clone()),
        date: rec.date_bucket.clone(),
        model: None,
        summary: Some(effective_summary.clone()),
        tags: vec!["plaud".to_string(), "recording".to_string()],
        is_private: false,
        pinned: false,
        handoff: Some(HandoffInput {
            current_goal: None,
            key_decisions: if rec.highlights.is_empty() {
                None
            } else {
                Some(rec.highlights.clone())
            },
            open_next_steps: if rec.action_items.is_empty() {
                None
            } else {
                Some(rec.action_items.clone())
            },
            summary: Some(effective_summary),
        }),
        entities,
        relations,
        metadata: Some(rec.raw_metadata.clone()),
        memory_type: Some("plaud".to_string()),
        source_connector_id: connector_id,
        external_id: Some(rec.external_id.clone()),
        project_id,
        workspace_id,
    }
}

async fn ingest_plaud_inner(state: &AppState, req: IngestPlaudRequest) -> AppResult<IngestResponse> {
    let topic = req
        .topic
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("plaud-recordings")
        .to_string();

    let mut raw_recordings: Vec<Value> = Vec::new();
    if let Some(arr) = req.recordings {
        raw_recordings.extend(arr);
    }
    if let Some(single) = req.recording {
        raw_recordings.push(single);
    }
    if raw_recordings.is_empty() {
        return Err(AppError::BadRequest(
            "Provide 'recording' or non-empty 'recordings' array".into(),
        ));
    }

    let mut items_processed = 0usize;
    let mut memories_created = 0usize;
    let mut memories_skipped = 0usize;
    let mut nodes_created = 0usize;
    let mut edges_created = 0usize;
    let mut memory_ids = Vec::new();

    for raw in raw_recordings {
        items_processed += 1;
        let rec = normalize_plaud_recording(&raw)?;
        let input = plaud_to_store_input(
            &rec,
            &topic,
            req.connector_id,
            req.project_id,
            req.workspace_id,
        );
        let res = store_turn(state, input).await?;
        if res.skipped {
            memories_skipped += 1;
        } else {
            memories_created += res.memory_ids.len();
            nodes_created += res.graph_nodes_upserted;
            edges_created += res.graph_edges_upserted;
            memory_ids.extend(res.memory_ids);
        }
    }

    Ok(IngestResponse {
        items_processed,
        memories_created,
        memories_skipped,
        nodes_created,
        edges_created,
        memory_ids,
    })
}

async fn sync_plaud_connector(
    state: &AppState,
    connector: &IngestionConnector,
) -> AppResult<IngestResponse> {
    let cfg = &connector.config;
    if let Some(api_url) = cfg
        .get("api_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_http_url(api_url, "api_url")?;
        let api_key = cfg
            .get("api_key")
            .or_else(|| cfg.get("bearer_token"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

        let mut req_builder = client.get(api_url);
        if let Some(key) = api_key {
            req_builder = req_builder
                .bearer_auth(key)
                .header("x-api-key", key);
        }

        let resp = req_builder
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("Plaud API request failed: {e}")))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(AppError::Internal(format!(
                "Plaud API returned {status}: {body}"
            )));
        }

        let body_json: Value = resp
            .json()
            .await
            .map_err(|e| AppError::Internal(format!("Invalid Plaud API JSON: {e}")))?;
        let recordings = if let Some(arr) = body_json.as_array() {
            arr.clone()
        } else if let Some(arr) = body_json
            .get("recordings")
            .or_else(|| body_json.get("data"))
            .or_else(|| body_json.get("items"))
            .and_then(|v| v.as_array())
        {
            arr.clone()
        } else {
            vec![body_json]
        };

        return ingest_plaud_inner(
            state,
            IngestPlaudRequest {
                recordings: Some(recordings),
                recording: None,
                topic: Some(connector.topic_slug.clone()),
                connector_id: Some(connector.id),
                project_id: None,
                workspace_id: None,
            },
        )
        .await;
    }

    if let Some(arr) = cfg.get("recordings").and_then(|v| v.as_array()) {
        return ingest_plaud_inner(
            state,
            IngestPlaudRequest {
                recordings: Some(arr.clone()),
                recording: None,
                topic: Some(connector.topic_slug.clone()),
                connector_id: Some(connector.id),
                project_id: None,
                workspace_id: None,
            },
        )
        .await;
    }

    Err(AppError::BadRequest(
        "Plaud connector requires 'api_url' (or embedded 'recordings')".into(),
    ))
}

// =============================================================================
// External MCP Source Client & Normalization
// =============================================================================

#[derive(Debug, Clone)]
pub struct NormalizedMcpItem {
    pub external_id: String,
    pub source_name: String,
    pub uri: Option<String>,
    pub title: String,
    pub content: String,
    pub summary: String,
    pub mime_type: Option<String>,
    pub tags: Vec<String>,
    pub metadata: Value,
}

pub fn normalize_mcp_item(val: &Value, default_source: &str) -> AppResult<NormalizedMcpItem> {
    let obj = val
        .as_object()
        .ok_or_else(|| AppError::BadRequest("MCP item must be a JSON object".into()))?;

    let source_name = obj
        .get("source_name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_source)
        .to_string();

    let uri = obj
        .get("uri")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let title = obj
        .get("title")
        .or_else(|| obj.get("name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| uri.clone())
        .unwrap_or_else(|| "MCP Item".to_string());

    let content = obj
        .get("content")
        .or_else(|| obj.get("text"))
        .and_then(|v| {
            v.as_str()
                .map(String::from)
                .or_else(|| serde_json::to_string_pretty(v).ok())
        })
        .unwrap_or_default()
        .trim()
        .to_string();

    if content.is_empty() {
        return Err(AppError::BadRequest(format!(
            "MCP item '{title}' has empty content/text"
        )));
    }

    let summary = obj
        .get("summary")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| content.chars().take(200).collect());

    let mime_type = obj
        .get("mime_type")
        .or_else(|| obj.get("mimeType"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let tags = {
        let mut t = extract_string_list(obj.get("tags"));
        if !t.iter().any(|x| x == "mcp") {
            t.push("mcp".to_string());
        }
        t
    };

    let external_id = obj
        .get("external_id")
        .or_else(|| obj.get("id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| uri.clone())
        .unwrap_or_else(|| {
            let fp = format!(
                "{}|{}|{}",
                source_name,
                title,
                &content.chars().take(512).collect::<String>()
            );
            format!("mcp-sha256:{}", sha256_hex_bytes(fp.as_bytes()))
        });

    let mut metadata = obj
        .get("metadata")
        .cloned()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));
    if let Some(m) = metadata.as_object_mut() {
        m.insert("source_name".to_string(), json!(source_name));
        if let Some(ref u) = uri {
            m.insert("uri".to_string(), json!(u));
        }
        if let Some(ref mt) = mime_type {
            m.insert("mime_type".to_string(), json!(mt));
        }
    }

    Ok(NormalizedMcpItem {
        external_id,
        source_name,
        uri,
        title,
        content,
        summary,
        mime_type,
        tags,
        metadata,
    })
}

pub fn mcp_item_to_store_input(
    item: &NormalizedMcpItem,
    mcp_url: Option<&str>,
    topic: &str,
    connector_id: Option<Uuid>,
    project_id: Option<Uuid>,
    workspace_id: Option<Uuid>,
) -> StoreTurnInput {
    let mut formatted = format!("# {}: {}\n", item.source_name, item.title);
    if let Some(ref uri) = item.uri {
        formatted.push_str(&format!("URI: {uri}\n"));
    }
    if let Some(ref mt) = item.mime_type {
        formatted.push_str(&format!("MIME Type: {mt}\n"));
    }
    formatted.push('\n');
    formatted.push_str(&item.content);

    let entities = vec![
        EntityInput {
            name: item.source_name.clone(),
            node_type: "mcp_source".to_string(),
            description: Some(format!("External MCP source: {}", item.source_name)),
            properties: Some(json!({ "mcp_url": mcp_url })),
        },
        EntityInput {
            name: item.title.clone(),
            node_type: "mcp".to_string(),
            description: Some(item.summary.clone()),
            properties: Some(json!({
                "external_id": item.external_id,
                "uri": item.uri,
                "mime_type": item.mime_type,
            })),
        },
    ];

    let relations = vec![RelationInput {
        source: item.source_name.clone(),
        source_type: Some("mcp_source".to_string()),
        relation: "provides".to_string(),
        target: item.title.clone(),
        target_type: Some("mcp".to_string()),
        weight: Some(1.0),
    }];

    StoreTurnInput {
        source_agent: format!("mcp:{}", item.source_name),
        topic: topic.to_string(),
        user_message: None,
        assistant_message: None,
        content: Some(formatted),
        role: Some("resource".to_string()),
        thread_id: None,
        thread_title: Some(format!("{} — {}", item.source_name, item.title)),
        date: None,
        model: None,
        summary: Some(item.summary.clone()),
        tags: item.tags.clone(),
        is_private: false,
        pinned: false,
        handoff: Some(HandoffInput {
            current_goal: None,
            key_decisions: None,
            open_next_steps: None,
            summary: Some(item.summary.clone()),
        }),
        entities,
        relations,
        metadata: Some(item.metadata.clone()),
        memory_type: Some("mcp".to_string()),
        source_connector_id: connector_id,
        external_id: Some(item.external_id.clone()),
        project_id,
        workspace_id,
    }
}

fn parse_mcp_jsonrpc_body(content_type: &str, body: &str) -> AppResult<Value> {
    if content_type.to_ascii_lowercase().contains("text/event-stream") || body.trim_start().starts_with("data:") {
        let mut last_json: Option<Value> = None;
        for line in body.lines() {
            let trimmed = line.trim();
            if let Some(data) = trimmed.strip_prefix("data:") {
                let payload = data.trim();
                if payload.is_empty() || payload == "[DONE]" {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(payload) {
                    last_json = Some(v);
                }
            }
        }
        return last_json.ok_or_else(|| {
            AppError::Internal("MCP SSE response did not contain a valid JSON-RPC payload".into())
        });
    }

    serde_json::from_str::<Value>(body)
        .map_err(|e| AppError::Internal(format!("Invalid MCP JSON-RPC response: {e}")))
}

async fn post_mcp_jsonrpc(
    client: &reqwest::Client,
    mcp_url: &str,
    bearer_token: Option<&str>,
    session_id: &mut Option<String>,
    payload: Value,
) -> AppResult<Option<Value>> {
    let mut req = client
        .post(mcp_url)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .json(&payload);

    if let Some(tok) = bearer_token.filter(|s| !s.trim().is_empty()) {
        req = req.bearer_auth(tok);
    }
    if let Some(ref sid) = session_id {
        req = req.header("mcp-session-id", sid.as_str());
    }

    let resp = req
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("MCP HTTP request to {mcp_url} failed: {e}")))?;

    if let Some(hdr) = resp.headers().get("mcp-session-id") {
        if let Ok(s) = hdr.to_str() {
            if !s.trim().is_empty() {
                *session_id = Some(s.trim().to_string());
            }
        }
    }

    let status = resp.status();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let body = resp.text().await.unwrap_or_default();

    if !status.is_success() {
        return Err(AppError::Internal(format!(
            "MCP server {mcp_url} returned HTTP {status}: {body}"
        )));
    }

    if status == reqwest::StatusCode::ACCEPTED || body.trim().is_empty() {
        return Ok(None);
    }

    let rpc_val = parse_mcp_jsonrpc_body(&content_type, &body)?;
    if let Some(err_obj) = rpc_val.get("error").filter(|e| !e.is_null()) {
        let msg = err_obj
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("Unknown MCP JSON-RPC error");
        return Err(AppError::Internal(format!("MCP JSON-RPC error: {msg}")));
    }

    Ok(rpc_val.get("result").cloned().or(Some(rpc_val)))
}

async fn fetch_mcp_items_live(
    mcp_url: &str,
    bearer_token: Option<&str>,
    source_name: &str,
    tool_name: Option<&str>,
    tool_arguments: Option<&Value>,
    max_items: usize,
) -> AppResult<Vec<Value>> {
    validate_http_url(mcp_url, "mcp_url")?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

    let mut session_id: Option<String> = None;
    let mut rpc_id: i64 = 1;

    // 1. initialize
    let _init_res = post_mcp_jsonrpc(
        &client,
        mcp_url,
        bearer_token,
        &mut session_id,
        json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {
                    "name": "brain-mcp-connector",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        }),
    )
    .await?;
    rpc_id += 1;

    // 2. notifications/initialized
    let _ = post_mcp_jsonrpc(
        &client,
        mcp_url,
        bearer_token,
        &mut session_id,
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {}
        }),
    )
    .await?;

    let mut collected_items: Vec<Value> = Vec::new();

    // 3. Optional tools/call
    if let Some(tname) = tool_name.map(str::trim).filter(|s| !s.is_empty()) {
        let args = tool_arguments.cloned().unwrap_or_else(|| json!({}));
        if let Some(tool_res) = post_mcp_jsonrpc(
            &client,
            mcp_url,
            bearer_token,
            &mut session_id,
            json!({
                "jsonrpc": "2.0",
                "id": rpc_id,
                "method": "tools/call",
                "params": {
                    "name": tname,
                    "arguments": args
                }
            }),
        )
        .await?
        {
            rpc_id += 1;
            let text_joined = tool_res
                .get("content")
                .and_then(|c| c.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|part| part.get("text").and_then(|t| t.as_str()))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .filter(|s| !s.trim().is_empty())
                .or_else(|| {
                    tool_res
                        .get("structuredContent")
                        .and_then(|sc| serde_json::to_string_pretty(sc).ok())
                });
            if let Some(text) = text_joined {
                collected_items.push(json!({
                    "external_id": format!("mcp-tool:{source_name}:{tname}:{}", sha256_hex_bytes(text.as_bytes())),
                    "source_name": source_name,
                    "uri": format!("mcp://tool/{tname}"),
                    "title": format!("Tool {tname} output"),
                    "content": text,
                    "mime_type": "text/plain"
                }));
            }
        }
    }

    // 4. resources/list -> resources/read
    let list_res_opt = match post_mcp_jsonrpc(
        &client,
        mcp_url,
        bearer_token,
        &mut session_id,
        json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": "resources/list",
            "params": {}
        }),
    )
    .await
    {
        Ok(res) => res,
        Err(e) if !collected_items.is_empty() => {
            tracing::debug!(
                error = %e,
                mcp_url = %mcp_url,
                "MCP resources/list returned error after tools/call produced items; continuing with tool items"
            );
            None
        }
        Err(e) => return Err(e),
    };

    if let Some(list_res) = list_res_opt {
        rpc_id += 1;
        let resources = list_res
            .get("resources")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        for res in resources.into_iter().take(max_items) {
            let Some(uri) = res.get("uri").and_then(|v| v.as_str()).map(String::from) else {
                continue;
            };
            let res_name = res
                .get("name")
                .or_else(|| res.get("title"))
                .and_then(|v| v.as_str())
                .map(String::from)
                .unwrap_or_else(|| uri.clone());
            let res_desc = res
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let res_mime = res
                .get("mimeType")
                .and_then(|v| v.as_str())
                .map(String::from);

            let read_res = post_mcp_jsonrpc(
                &client,
                mcp_url,
                bearer_token,
                &mut session_id,
                json!({
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "method": "resources/read",
                    "params": { "uri": uri }
                }),
            )
            .await?;
            rpc_id += 1;

            if let Some(rr) = read_res {
                let contents = rr
                    .get("contents")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();

                let mut text_parts = Vec::new();
                let mut content_mime = res_mime.clone();
                for c in contents {
                    if content_mime.is_none() {
                        content_mime = c
                            .get("mimeType")
                            .and_then(|v| v.as_str())
                            .map(String::from);
                    }
                    if let Some(txt) = c.get("text").and_then(|v| v.as_str()) {
                        if !txt.trim().is_empty() {
                            text_parts.push(txt.to_string());
                        }
                    } else if let Some(blob) = c.get("blob").and_then(|v| v.as_str()) {
                        let decoded = decode_base64_lenient(blob);
                        text_parts.push(String::from_utf8_lossy(&decoded).to_string());
                    }
                }

                let joined = text_parts.join("\n\n");
                if !joined.trim().is_empty() {
                    collected_items.push(json!({
                        "external_id": uri,
                        "uri": uri,
                        "source_name": source_name,
                        "title": res_name,
                        "summary": if res_desc.is_empty() { None } else { Some(res_desc) },
                        "content": joined,
                        "mime_type": content_mime,
                    }));
                }
            }
        }
    }

    Ok(collected_items)
}

async fn ingest_mcp_inner(state: &AppState, req: IngestMcpRequest) -> AppResult<IngestResponse> {
    let topic = req
        .topic
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("mcp-sources")
        .to_string();

    let source_name = req
        .source_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("external-mcp")
        .to_string();

    let mut raw_items = req.items.unwrap_or_default();

    if req.fetch_live {
        let mcp_url = req
            .mcp_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest("mcp_url is required when fetch_live is true".into())
            })?;
        let live_items = fetch_mcp_items_live(
            mcp_url,
            req.bearer_token.as_deref(),
            &source_name,
            None,
            None,
            50,
        )
        .await?;
        raw_items.extend(live_items);
    }

    if raw_items.is_empty() {
        return Err(AppError::BadRequest(
            "Provide non-empty 'items' array or set fetch_live=true with 'mcp_url'".into(),
        ));
    }

    let mut items_processed = 0usize;
    let mut memories_created = 0usize;
    let mut memories_skipped = 0usize;
    let mut nodes_created = 0usize;
    let mut edges_created = 0usize;
    let mut memory_ids = Vec::new();

    for raw in raw_items {
        items_processed += 1;
        let item = normalize_mcp_item(&raw, &source_name)?;
        let input = mcp_item_to_store_input(
            &item,
            req.mcp_url.as_deref(),
            &topic,
            req.connector_id,
            req.project_id,
            req.workspace_id,
        );
        let res = store_turn(state, input).await?;
        if res.skipped {
            memories_skipped += 1;
        } else {
            memories_created += res.memory_ids.len();
            nodes_created += res.graph_nodes_upserted;
            edges_created += res.graph_edges_upserted;
            memory_ids.extend(res.memory_ids);
        }
    }

    Ok(IngestResponse {
        items_processed,
        memories_created,
        memories_skipped,
        nodes_created,
        edges_created,
        memory_ids,
    })
}

async fn sync_mcp_connector(
    state: &AppState,
    connector: &IngestionConnector,
) -> AppResult<IngestResponse> {
    let cfg = &connector.config;
    let mcp_url = cfg
        .get("mcp_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("MCP connector config missing 'mcp_url'".into()))?;
    validate_http_url(mcp_url, "mcp_url")?;

    let bearer_token = cfg
        .get("bearer_token")
        .or_else(|| cfg.get("api_key"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let source_name = cfg
        .get("source_name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&connector.name);

    let tool_name = cfg.get("tool_name").and_then(|v| v.as_str());
    let tool_arguments = cfg.get("tool_arguments");
    let max_items = cfg
        .get("max_items")
        .and_then(|v| v.as_u64())
        .unwrap_or(50)
        .clamp(1, 200) as usize;

    let live_items = fetch_mcp_items_live(
        mcp_url,
        bearer_token,
        source_name,
        tool_name,
        tool_arguments,
        max_items,
    )
    .await?;

    if live_items.is_empty() {
        return Ok(IngestResponse {
            items_processed: 0,
            memories_created: 0,
            memories_skipped: 0,
            nodes_created: 0,
            edges_created: 0,
            memory_ids: Vec::new(),
        });
    }

    ingest_mcp_inner(
        state,
        IngestMcpRequest {
            source_name: Some(source_name.to_string()),
            mcp_url: Some(mcp_url.to_string()),
            bearer_token: bearer_token.map(String::from),
            fetch_live: false,
            items: Some(live_items),
            topic: Some(connector.topic_slug.clone()),
            connector_id: Some(connector.id),
            project_id: None,
            workspace_id: None,
        },
    )
    .await
}

// =============================================================================
// Unit Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_secret_redaction_and_patch_preservation() {
        let raw = json!({
            "host": "imap.example.com",
            "port": 993,
            "username": "alice@example.com",
            "password": "my-secret-password",
            "app_password": "abcd efgh ijkl mnop",
            "access_token": "ya29.token",
            "refresh_token": "1//refresh",
            "client_secret": "gocspx-secret",
            "api_key": "plaud_live_123",
            "bearer_token": "brn_token_xyz",
            "nested": {
                "api_key": "nested-key",
                "label": "keep-me"
            }
        });

        let redacted = redact_config(&raw);
        assert_eq!(redacted["host"], "imap.example.com");
        assert_eq!(redacted["username"], "alice@example.com");
        assert_eq!(redacted["password"], "***");
        assert_eq!(redacted["app_password"], "***");
        assert_eq!(redacted["access_token"], "***");
        assert_eq!(redacted["refresh_token"], "***");
        assert_eq!(redacted["client_secret"], "***");
        assert_eq!(redacted["api_key"], "***");
        assert_eq!(redacted["bearer_token"], "***");
        assert_eq!(redacted["nested"]["api_key"], "***");
        assert_eq!(redacted["nested"]["label"], "keep-me");

        // PATCH with "***" and omitted secret preserves existing secret, while updating non-secrets and explicit new secrets
        let patch = json!({
            "port": 1993,
            "password": "***",
            "bearer_token": "new_bearer_token"
        });
        let merged = merge_config_preserving_secrets(&raw, &patch);
        assert_eq!(merged["port"], 1993);
        assert_eq!(merged["password"], "my-secret-password");
        assert_eq!(merged["app_password"], "abcd efgh ijkl mnop");
        assert_eq!(merged["bearer_token"], "new_bearer_token");
    }

    #[test]
    fn test_url_validation() {
        assert!(validate_http_url("https://api.plaud.ai/v1/recordings", "api_url").is_ok());
        assert!(validate_http_url("http://127.0.0.1:9090/mcp", "mcp_url").is_ok());
        assert!(validate_http_url("ftp://example.com/file", "api_url").is_err());
        assert!(validate_http_url("file:///etc/passwd", "mcp_url").is_err());
        assert!(validate_http_url("not-a-url", "mcp_url").is_err());

        // email_gmail token_url and api_base validation at create/patch time
        assert!(validate_connector_config(
            "email_gmail",
            &json!({
                "token_url": "https://oauth2.googleapis.com/token",
                "api_base": "https://gmail.googleapis.com"
            })
        )
        .is_ok());
        assert!(validate_connector_config(
            "email_gmail",
            &json!({ "token_url": "file:///etc/passwd" })
        )
        .is_err());
        assert!(validate_connector_config(
            "email_gmail",
            &json!({ "api_base": "javascript:alert(1)" })
        )
        .is_err());
    }

    #[tokio::test]
    async fn test_fetch_mcp_items_live_tools_only_server_tolerates_resources_list_error() {
        use axum::{routing::post, Json as AxumJson, Router};

        async fn mock_mcp(AxumJson(req): AxumJson<Value>) -> AxumJson<Value> {
            let id = req.get("id").cloned().unwrap_or(Value::Null);
            let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");
            match method {
                "initialize" => AxumJson(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "protocolVersion": "2025-03-26", "capabilities": { "tools": {} } }
                })),
                "notifications/initialized" => AxumJson(json!({ "jsonrpc": "2.0", "result": {} })),
                "tools/call" => AxumJson(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "content": [{ "type": "text", "text": "Tool result payload" }] }
                })),
                "resources/list" => AxumJson(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": "Method not found: resources/list" }
                })),
                _ => AxumJson(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": "Unknown method" }
                })),
            }
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock mcp");
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route("/mcp", post(mock_mcp));
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let items = fetch_mcp_items_live(
            &format!("http://{addr}/mcp"),
            None,
            "tools-only-mcp",
            Some("fetch_notes"),
            None,
            50,
        )
        .await
        .expect("tools-only MCP server should succeed even when resources/list returns -32601");

        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["content"], "Tool result payload");
        server.abort();
    }

    #[test]
    fn test_mbox_split_and_rfc5322_mime_parsing() {
        let mbox = concat!(
            "From alice@example.com Mon Dec 28 10:00:00 2026\n",
            "From: \"Alice Smith\" <alice@example.com>\n",
            "To: Bob <bob@example.com>, carol@example.com\n",
            "Cc: Dave <dave@example.com>\n",
            "Subject: =?UTF-8?B?UmU6IEJyYWluIFVwZ3JhZGUgUGxhbg==?=\n",
            "Date: Mon, 28 Dec 2026 10:00:00 +0000\n",
            "Message-ID: <msg-001@example.com>\n",
            "In-Reply-To: <msg-000@example.com>\n",
            "MIME-Version: 1.0\n",
            "Content-Type: multipart/alternative; boundary=\"bound42\"\n",
            "\n",
            "--bound42\n",
            "Content-Type: text/plain; charset=utf-8\n",
            "Content-Transfer-Encoding: quoted-printable\n",
            "\n",
            "Hello Bob=2C\n",
            "Line wrap=\n",
            " continued!\n",
            ">From the team.\n",
            "\n",
            "--bound42\n",
            "Content-Type: text/html; charset=utf-8\n",
            "\n",
            "<html><body><p>HTML fallback</p></body></html>\n",
            "--bound42--\n",
            "\n",
            "From bob@example.com Mon Dec 28 11:30:00 2026\n",
            "From: bob@example.com\n",
            "To: alice@example.com\n",
            "Subject: Base64 Body Test\n",
            "Date: Mon, 28 Dec 2026 11:30:00 +0000\n",
            "Message-ID: <msg-002@example.com>\n",
            "Content-Type: text/plain; charset=utf-8\n",
            "Content-Transfer-Encoding: base64\n",
            "\n",
            "SGVsbG8gZnJvbSBiYXNlNjQh\n"
        );

        let raw_msgs = split_mbox_messages(mbox);
        assert_eq!(raw_msgs.len(), 2);

        let p1 = parse_rfc5322_email(&raw_msgs[0]);
        assert_eq!(p1.message_id, "msg-001@example.com");
        assert_eq!(p1.in_reply_to.as_deref(), Some("msg-000@example.com"));
        assert_eq!(p1.subject, "Re: Brain Upgrade Plan");
        assert_eq!(p1.date_bucket.as_deref(), Some("2026-12-28"));
        assert_eq!(p1.from.len(), 1);
        assert_eq!(p1.from[0].address, "alice@example.com");
        assert_eq!(p1.from[0].name.as_deref(), Some("Alice Smith"));
        assert_eq!(p1.to.len(), 2);
        assert_eq!(p1.cc.len(), 1);
        assert!(p1.body_text.contains("Hello Bob,"));
        assert!(p1.body_text.contains("Line wrap continued!"));
        assert!(p1.body_text.contains("From the team."));

        let p2 = parse_rfc5322_email(&raw_msgs[1]);
        assert_eq!(p2.message_id, "msg-002@example.com");
        assert_eq!(p2.subject, "Base64 Body Test");
        assert_eq!(p2.body_text.trim(), "Hello from base64!");
    }

    #[tokio::test]
    async fn test_imap_literal_framing_and_fetch_parser() {
        let msg1 = b"From: a@example.com\r\nSubject: Lit 1\r\nMessage-ID: <1@ex>\r\n\r\nBody\r\nWith CRLF\r\n";
        let msg2 = b"From: b@example.com\r\nSubject: Lit 2\r\nMessage-ID: <2@ex>\r\n\r\nSecond\r\n";

        let mut wire = Vec::new();
        wire.extend_from_slice(format!("* 1 FETCH (UID 101 RFC822 {{{}}}\r\n", msg1.len()).as_bytes());
        wire.extend_from_slice(msg1);
        wire.extend_from_slice(b")\r\n");
        wire.extend_from_slice(format!("* 2 FETCH (UID 102 RFC822 {{{}}}\r\n", msg2.len()).as_bytes());
        wire.extend_from_slice(msg2);
        wire.extend_from_slice(b")\r\n");
        wire.extend_from_slice(b"A004 OK UID FETCH completed\r\n");

        let mut cursor = std::io::Cursor::new(wire.clone());
        let mut buf = Vec::new();
        let block = read_imap_tagged_response(&mut cursor, &mut buf, "A004")
            .await
            .expect("valid tagged response");
        assert!(block.status_ok);
        assert_eq!(block.literals.len(), 2);
        assert_eq!(block.literals[0], msg1);
        assert_eq!(block.literals[1], msg2);

        let extracted = parse_imap_fetch_literals(&block.raw_bytes);
        assert_eq!(extracted.len(), 2);
        assert_eq!(extracted[0].0, Some(101));
        assert_eq!(extracted[0].1, msg1);
        assert_eq!(extracted[1].0, Some(102));
        assert_eq!(extracted[1].1, msg2);
    }

    #[test]
    fn test_plaud_normalization_and_store_input() {
        let raw = json!({
            "recording_id": "plaud-rec-9001",
            "title": "Architecture Sync",
            "recorded_at": "2026-12-29T14:30:00Z",
            "duration_seconds": 1845,
            "audio_url": "https://cdn.plaud.ai/rec-9001.mp3",
            "speakers": ["Alice", "Bob"],
            "summary": "Agreed on graph-first agent execution.",
            "highlights": ["Graph-first retrieval saves disk I/O"],
            "action_items": ["Deploy brain-server v2", "Run e2e suite"],
            "transcript": "Alice: Let's use the code graph.\nBob: Sounds great."
        });

        let norm = normalize_plaud_recording(&raw).expect("valid plaud");
        assert_eq!(norm.external_id, "plaud-rec-9001");
        assert_eq!(norm.date_bucket.as_deref(), Some("2026-12-29"));
        assert_eq!(norm.action_items.len(), 2);

        let input = plaud_to_store_input(&norm, "plaud-recordings", None, None, None);
        assert_eq!(input.memory_type.as_deref(), Some("plaud"));
        assert_eq!(input.external_id.as_deref(), Some("plaud-rec-9001"));
        assert_eq!(
            input.handoff.as_ref().and_then(|h| h.open_next_steps.as_ref()),
            Some(&vec![
                "Deploy brain-server v2".to_string(),
                "Run e2e suite".to_string()
            ])
        );
        assert!(input.entities.iter().any(|e| e.node_type == "plaud" && e.name == "Architecture Sync"));
        assert!(input.entities.iter().any(|e| e.node_type == "person" && e.name == "Alice"));
        assert!(input.entities.iter().any(|e| e.node_type == "decision" && e.name == "Deploy brain-server v2"));
    }

    #[test]
    fn test_mcp_item_normalization_and_store_input() {
        let raw = json!({
            "uri": "notion://pages/abc-123",
            "title": "Q1 Roadmap Spec",
            "content": "Milestone targets and deliverables.",
            "mime_type": "text/markdown",
            "tags": ["roadmap"]
        });

        let norm = normalize_mcp_item(&raw, "notion-mcp").expect("valid mcp item");
        assert_eq!(norm.external_id, "notion://pages/abc-123");
        assert_eq!(norm.source_name, "notion-mcp");

        let input = mcp_item_to_store_input(
            &norm,
            Some("http://127.0.0.1:9090/mcp"),
            "mcp-sources",
            None,
            None,
            None,
        );
        assert_eq!(input.memory_type.as_deref(), Some("mcp"));
        assert_eq!(input.external_id.as_deref(), Some("notion://pages/abc-123"));
        assert!(input.entities.iter().any(|e| e.node_type == "mcp_source" && e.name == "notion-mcp"));
        assert!(input.entities.iter().any(|e| e.node_type == "mcp" && e.name == "Q1 Roadmap Spec"));
        assert!(input.relations.iter().any(|r| r.relation == "provides"));
    }
}
