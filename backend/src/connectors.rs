use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::Html,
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

mod files;
pub(crate) mod history;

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
    "code_verifier",
    "device_code",
    "oauth_state",
    "authorization",
    "secret",
    "token",
    "apikey",
    "x-api-key",
    "clientsecret",
    "accesstoken",
    "refreshtoken",
    "bearertoken",
    "content_base64",
    "contentbytes",
    "blob",
];

// GET /api/connectors supplies both the picker and the generic settings form.
// Each native source needs an execution adapter below. Custom sources accept
// mapped JSON from an external adapter without executing any user-supplied code.
#[derive(serde::Serialize)]
struct ConnectorDefinition {
    connector_type: &'static str,
    label: &'static str,
    category: &'static str,
    description: &'static str,
    default_topic: &'static str,
    mode: &'static str,
    fields: &'static [ConfigField],
}

#[derive(serde::Serialize)]
struct ConfigField {
    key: &'static str,
    label: &'static str,
    kind: &'static str,
    placeholder: &'static str,
    required: bool,
}

const fn field(
    key: &'static str,
    label: &'static str,
    kind: &'static str,
    placeholder: &'static str,
    required: bool,
) -> ConfigField {
    ConfigField {
        key,
        label,
        kind,
        placeholder,
        required,
    }
}

const RETAIN_FILES: ConfigField = field(
    "retain_attachments",
    "Keep original attachments",
    "boolean",
    "Save files with imported memories",
    false,
);

const CONNECTOR_CATALOG: &[ConnectorDefinition] = &[
    ConnectorDefinition {
        connector_type: "mcp_source",
        label: "MCP server",
        category: "Integration",
        description: "Read resources or call a tool on a remote MCP server.",
        default_topic: "mcp-sources",
        mode: "sync",
        fields: &[
            field(
                "mcp_url",
                "Server URL",
                "url",
                "https://example.com/mcp",
                true,
            ),
            field(
                "bearer_token",
                "Bearer token",
                "password",
                "Optional",
                false,
            ),
            field(
                "source_name",
                "Source label",
                "text",
                "Use connector name",
                false,
            ),
            field("max_items", "Resource limit", "number", "50", false),
            field("tool_name", "Tool name", "text", "Optional", false),
            field("tool_arguments", "Tool arguments", "json", "{}", false),
            RETAIN_FILES,
        ],
    },
    ConnectorDefinition {
        connector_type: "custom",
        label: "Custom JSON",
        category: "Integration",
        description: "Map fields from any application and send records over HTTP.",
        default_topic: "imported-sources",
        mode: "push",
        fields: &[
            field("content_path", "Content field", "text", "content", false),
            field("title_path", "Title field", "text", "title", false),
            field("id_path", "Unique ID field", "text", "id", false),
        ],
    },
    ConnectorDefinition {
        connector_type: "plaud",
        label: "Plaud",
        category: "Voice",
        description: "Sync meeting transcripts, summaries and action items.",
        default_topic: "plaud-notes",
        mode: "sync",
        fields: &[
            field("max_items", "Recording limit", "number", "50", false),
            RETAIN_FILES,
        ],
    },
    ConnectorDefinition {
        connector_type: "email_m365",
        label: "Microsoft 365",
        category: "Email",
        description: "Sign in to a personal or work Outlook mailbox.",
        default_topic: "m365-email",
        mode: "sync",
        fields: &[
            field("folder", "Folder", "text", "Inbox", false),
            field("max_messages", "Message limit", "number", "50", false),
            RETAIN_FILES,
        ],
    },
    ConnectorDefinition {
        connector_type: "email_gmail",
        label: "Gmail",
        category: "Email",
        description: "Connect with a Google app password or OAuth.",
        default_topic: "gmail-email",
        mode: "sync",
        fields: &[
            field("query", "Gmail search", "text", "All messages", false),
            field("max_messages", "Message limit", "number", "50", false),
            RETAIN_FILES,
        ],
    },
    ConnectorDefinition {
        connector_type: "email_imap",
        label: "IMAP",
        category: "Email",
        description: "Sync a mailbox with automatic server detection.",
        default_topic: "email",
        mode: "sync",
        fields: &[
            field(
                "username",
                "Email or username",
                "text",
                "you@example.com",
                true,
            ),
            field("password", "Password or app password", "password", "", true),
            field("host", "IMAP server", "text", "Detect from email", false),
            field("port", "Port", "number", "993", false),
            field("folder", "Folder", "text", "INBOX", false),
            field("max_messages", "Message limit", "number", "50", false),
            RETAIN_FILES,
        ],
    },
    ConnectorDefinition {
        connector_type: "email_mbox",
        label: "Mail archive",
        category: "Files",
        description: "Read an MBOX or EML file on the Brain server.",
        default_topic: "email",
        mode: "sync",
        fields: &[
            field("path", "Server path", "text", "/data/mail/archive.mbox", true),
            RETAIN_FILES,
        ],
    },
];

fn is_secret_key(lower: &str) -> bool {
    SECRET_KEYS.contains(&lower)
        || CONNECTOR_CATALOG.iter().any(|definition| {
            definition
                .fields
                .iter()
                .any(|field| field.kind == "password" && field.key.eq_ignore_ascii_case(lower))
        })
}

// =============================================================================
// Secret Redaction, Merging & URL Validation
// =============================================================================

pub fn redact_config(config: &Value) -> Value {
    match config {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                if is_secret_key(&lower) {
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
    merge_config(existing, incoming, true)
}

// A PATCH updates the supplied settings only. Tool arguments are edited as
// one JSON document, so removing a key in the form must remove it on disk.
fn merge_config(existing: &Value, incoming: &Value, partial: bool) -> Value {
    match incoming {
        Value::Array(items) => Value::Array(
            items
                .iter()
                .enumerate()
                .map(|(i, value)| merge_config(&existing[i], value, false))
                .collect(),
        ),
        Value::Object(items) => {
            let mut out = if partial {
                existing.as_object().cloned().unwrap_or_default()
            } else {
                Map::new()
            };
            for (key, value) in items {
                if is_secret_key(&key.to_ascii_lowercase()) {
                    if value.is_null() || value.as_str() == Some("***") {
                        if let Some(prev) = existing.get(key) {
                            out.insert(key.clone(), prev.clone());
                        }
                    } else {
                        out.insert(key.clone(), value.clone());
                    }
                } else {
                    out.insert(
                        key.clone(),
                        merge_config(&existing[key], value, partial && key != "tool_arguments"),
                    );
                }
            }
            Value::Object(out)
        }
        _ => incoming.clone(),
    }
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
    if let Some(slug) = norm.strip_prefix("custom:") {
        if !(1..=64).contains(&slug.len())
            || !slug.as_bytes()[0].is_ascii_alphanumeric()
            || !slug
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(AppError::BadRequest(
                "Use a source ID of 1–64 letters, digits, hyphens or underscores, starting with a letter or digit.".into(),
            ));
        }
    } else if !CONNECTOR_CATALOG
        .iter()
        .any(|def| def.mode != "push" && def.connector_type == norm)
    {
        return Err(AppError::BadRequest(format!(
            "Unsupported connector_type '{ct}'. Choose a catalog entry or use custom:<source-id>."
        )));
    }
    Ok(norm)
}

pub fn infer_imap_host_from_email(email_or_user: &str) -> Option<&'static str> {
    let trimmed = email_or_user.trim().trim_end_matches('>');
    let (_, raw_domain) = trimmed.rsplit_once('@')?;
    let domain = raw_domain.trim().to_ascii_lowercase();
    match domain.as_str() {
        "gmail.com" | "googlemail.com" => Some("imap.gmail.com"),
        "outlook.com" | "hotmail.com" | "live.com" | "msn.com" | "office365.com"
        | "hotmail.co.uk" | "outlook.co.uk" => Some("outlook.office365.com"),
        "icloud.com" | "me.com" | "mac.com" => Some("imap.mail.me.com"),
        "yahoo.com" | "ymail.com" | "rocketmail.com" | "yahoo.co.uk" => Some("imap.mail.yahoo.com"),
        "fastmail.com" | "fastmail.fm" => Some("imap.fastmail.com"),
        "zoho.com" => Some("imap.zoho.com"),
        "aol.com" => Some("imap.aol.com"),
        _ => None,
    }
}

pub fn normalize_imap_config(cfg: &mut Value) {
    let Some(obj) = cfg.as_object_mut() else {
        return;
    };

    let candidate_user = obj
        .get("username")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            obj.get("user")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            obj.get("email")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(String::from);

    let has_username = obj
        .get("username")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();
    if !has_username {
        if let Some(ref u) = candidate_user {
            obj.insert("username".to_string(), json!(u));
        }
    }

    let has_host = obj
        .get("host")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();

    if !has_host {
        if let Some(ref u) = candidate_user {
            if let Some(inferred_host) = infer_imap_host_from_email(u) {
                obj.insert("host".to_string(), json!(inferred_host));
                let has_port = obj
                    .get("port")
                    .and_then(|v| v.as_u64())
                    .filter(|&p| p > 0)
                    .is_some();
                if !has_port {
                    obj.insert("port".to_string(), json!(993));
                }
                if obj.get("tls").and_then(|v| v.as_bool()).is_none() {
                    obj.insert("tls".to_string(), json!(true));
                }
            }
        }
    }
}

fn validate_connector_config(connector_type: &str, config: &Value) -> AppResult<()> {
    if config.get("retain_attachments").is_some_and(|v| !v.is_boolean()) {
        return Err(AppError::BadRequest("retain_attachments must be a boolean.".into()));
    }
    match connector_type {
        "email_gmail" => {
            for field in [
                "auth_base_url",
                "token_url",
                "api_base",
                "api_base_url",
                "redirect_uri",
            ] {
                if let Some(raw_url) = config.get(field).and_then(|v| v.as_str()) {
                    if !raw_url.trim().is_empty() {
                        validate_http_url(raw_url, field)?;
                    }
                }
            }
        }
        "email_m365" => {
            if let Some(auth_base) = config.get("auth_base_url").and_then(|v| v.as_str()) {
                if !auth_base.trim().is_empty() {
                    validate_http_url(auth_base, "auth_base_url")?;
                }
            }
            if let Some(graph_base) = config.get("graph_base_url").and_then(|v| v.as_str()) {
                if !graph_base.trim().is_empty() {
                    validate_http_url(graph_base, "graph_base_url")?;
                }
            }
            if let Some(redirect_uri) = config.get("redirect_uri").and_then(|v| v.as_str()) {
                if !redirect_uri.trim().is_empty() {
                    validate_http_url(redirect_uri, "redirect_uri")?;
                }
            }
        }
        "plaud" => {
            for field in [
                "mcp_url",
                "api_url",
                "auth_base_url",
                "token_url",
                "registration_url",
                "redirect_uri",
            ] {
                if let Some(raw_url) = config.get(field).and_then(|v| v.as_str()) {
                    if !raw_url.trim().is_empty() {
                        validate_http_url(raw_url, field)?;
                    }
                }
            }
        }
        kind if kind.starts_with("custom:") => {
            for (key, value) in config.as_object().ok_or_else(|| {
                AppError::BadRequest("Connector config must be a JSON object".into())
            })? {
                if !matches!(key.as_str(), "content_path" | "title_path" | "id_path") {
                    return Err(AppError::BadRequest("Unknown custom mapping field.".into()));
                }
                if !value.as_str().is_some_and(|s| {
                    s.is_empty()
                        || (s.len() <= 256 && s.split('.').all(|part| !part.trim().is_empty()))
                }) {
                    return Err(AppError::BadRequest(format!(
                        "Invalid field path for {key}."
                    )));
                }
            }
        }
        "mcp_source" => {
            if config
                .get("tool_arguments")
                .is_some_and(|v| !v.is_object() && !v.is_null())
            {
                return Err(AppError::BadRequest(
                    "Tool arguments must be a JSON object.".into(),
                ));
            }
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
    let has_google_id = state
        .config
        .google_client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();
    Ok(Json(json!({
        "connectors": connectors,
        "sync_jobs": history::list(&state.pool).await?,
        "catalog": CONNECTOR_CATALOG,
        "oauth_defaults": {
            "google_client_id_configured": has_google_id,
            "m365_client_id_configured": true,
            "plaud_mcp_oauth_supported": true,
            "plaud_default_mcp_url": DEFAULT_PLAUD_MCP_URL
        }
    })))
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
    let mut config = req.config;
    if connector_type == "email_imap" {
        normalize_imap_config(&mut config);
    }
    validate_connector_config(&connector_type, &config)?;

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
    .bind(&config)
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
    let _guard = history::idle(&state.pool, id).await?;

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

    let next_type = if let Some(ref ct) = req.connector_type {
        let trimmed = ct.trim();
        if trimmed.is_empty() {
            existing.connector_type.clone()
        } else {
            validate_connector_type(trimmed)?
        }
    } else {
        existing.connector_type.clone()
    };

    let mut next_config = if let Some(ref inc_cfg) = req.config {
        if !inc_cfg.is_object() {
            return Err(AppError::BadRequest(
                "Connector config must be a JSON object".into(),
            ));
        }
        merge_config_preserving_secrets(&existing.config, inc_cfg)
    } else {
        existing.config.clone()
    };
    if existing.connector_type != next_type && next_type == "email_imap" {
        if let Some(obj) = next_config.as_object_mut() {
            obj.remove("oauth_state");
            obj.remove("code_verifier");
        }
    }
    if next_type == "email_imap" {
        normalize_imap_config(&mut next_config);
    }

    validate_connector_config(&next_type, &next_config)?;
    let next_enabled = req.enabled.unwrap_or(existing.enabled);

    let updated = sqlx::query_as::<_, IngestionConnector>(
        r#"
        UPDATE ingestion_connectors
        SET name = $2,
            topic_slug = $3,
            config = $4,
            enabled = $5,
            connector_type = $6,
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
    .bind(&next_type)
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
    let _guard = history::idle(&state.pool, id).await?;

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

    let final_run = execute_connector_sync(&state, &connector).await?;
    Ok(Json(final_run))
}

fn cfg_has_usable_secret_or_str(cfg: &Value, keys: &[&str]) -> bool {
    keys.iter().any(|k| {
        cfg.get(*k)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "***")
            .is_some()
    })
}

pub fn connector_ready_for_auto_sync(connector: &IngestionConnector) -> bool {
    if !connector.enabled {
        return false;
    }
    let st = connector.last_status.trim().to_ascii_lowercase();
    if st == "pending_oauth" || st == "pending_device_code" {
        return false;
    }
    let cfg = &connector.config;
    match connector.connector_type.as_str() {
        "plaud" => {
            if cfg
                .get("recordings")
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false)
            {
                return true;
            }
            if cfg_has_usable_secret_or_str(
                cfg,
                &["access_token", "refresh_token", "bearer_token", "api_key"],
            ) {
                return true;
            }
            let url = cfg
                .get("mcp_url")
                .or_else(|| cfg.get("api_url"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or(DEFAULT_PLAUD_MCP_URL);
            !url.is_empty() && !url.contains("://mcp.plaud.ai")
        }
        "email_m365" | "email_gmail" => {
            cfg_has_usable_secret_or_str(cfg, &["access_token", "refresh_token"])
        }
        "email_imap" => {
            let has_host = cfg_has_usable_secret_or_str(cfg, &["host"])
                || ["username", "user", "email"].iter().any(|k| {
                    cfg.get(*k)
                        .and_then(|v| v.as_str())
                        .and_then(infer_imap_host_from_email)
                        .is_some()
                });
            has_host
                && cfg_has_usable_secret_or_str(cfg, &["username", "user", "email"])
                && cfg_has_usable_secret_or_str(cfg, &["password", "app_password"])
        }
        "email_mbox" => {
            cfg_has_usable_secret_or_str(cfg, &["path", "file_path", "mbox_path", "content"])
        }
        "mcp_source" => cfg_has_usable_secret_or_str(cfg, &["mcp_url"]),
        _ => false,
    }
}

pub async fn run_due_connector_syncs(state: &Arc<AppState>, sync_interval_secs: u64) {
    let interval_i64 = (sync_interval_secs.max(30)) as i64;
    let due = match sqlx::query_as::<_, IngestionConnector>(
        r#"
        SELECT c.id, c.name, c.connector_type, c.topic_slug, c.config, c.enabled,
               c.last_sync_at, c.last_status, c.last_error, c.items_ingested,
               c.created_at, c.updated_at
        FROM ingestion_connectors c
        WHERE c.enabled = true
          AND c.connector_type NOT LIKE 'custom:%'
          AND NOT EXISTS (SELECT 1 FROM connector_sync_jobs j WHERE j.connector_id=c.id
              AND j.status IN ('queued','running','retrying','paused'))
          AND c.last_status NOT IN ('pending_oauth', 'pending_device_code')
          AND (
              (c.last_sync_at IS NULL AND c.created_at < now() - interval '120 seconds')
              OR (c.last_sync_at < now() - ($1 * interval '1 second'))
          )
          AND NOT EXISTS (
              SELECT 1 FROM ingestion_runs r
              WHERE r.connector_id = c.id
                AND r.status = 'running'
                AND r.started_at > now() - interval '10 minutes'
          )
        ORDER BY COALESCE(c.last_sync_at, c.created_at) ASC
        LIMIT 5
        "#,
    )
    .bind(interval_i64)
    .fetch_all(&state.pool)
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!(error = %e, "Failed querying due ingestion connectors for auto-sync");
            return;
        }
    };

    for connector in due {
        if !connector_ready_for_auto_sync(&connector) {
            continue;
        }
        match history::schedule(&state.pool, connector.id).await {
            Ok(true) => continue,
            Ok(false) => {}
            Err(e) => {
                tracing::warn!(connector_id = %connector.id, error = %e, "Cannot schedule incremental sync");
                continue;
            }
        }
        match execute_connector_sync(state, &connector).await {
            Ok(run) => {
                tracing::info!(
                    connector_id = %connector.id,
                    connector_type = %connector.connector_type,
                    name = %connector.name,
                    created = run.memories_created,
                    skipped = run.memories_skipped,
                    "Background auto-sync completed for connector"
                );
            }
            Err(e) => {
                tracing::warn!(
                    connector_id = %connector.id,
                    connector_type = %connector.connector_type,
                    name = %connector.name,
                    error = %e,
                    "Background auto-sync failed for connector"
                );
            }
        }
    }
}

// Custom adapters push a single record or a batch. Resolve dot-separated paths
// only within each JSON object and persist just the fields the operator selected.
fn custom_record_input(
    connector: &IngestionConnector,
    mut record: Value,
    index: usize,
) -> AppResult<StoreTurnInput> {
    let attachments = files::take_files(&mut record, true)?;
    let lookup = |key: &str, fallback: &str| {
        connector
            .config
            .get(key)
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .unwrap_or(fallback)
            .split('.')
            .try_fold(&record, |node, segment| node.get(segment))
            .filter(|v| !v.is_null())
    };
    let content = lookup("content_path", "content")
        .map(|v| match v {
            Value::String(text) => text.trim().to_owned(),
            value => value.to_string(),
        })
        .filter(|text| !text.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest(format!(
                "Record {index} has no content. Check the content field mapping."
            ))
        })?;
    let title = lookup("title_path", "title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&connector.name);
    let record_id = match lookup("id_path", "id") {
        Some(Value::String(id)) if !id.trim().is_empty() => id.trim().to_owned(),
        Some(Value::Number(id)) => id.to_string(),
        None => format!(
            "hash:{}",
            sha256_hex_bytes(format!("{title}\n{content}").as_bytes())
        ),
        _ => {
            return Err(AppError::BadRequest(format!(
                "Record {index} needs a string or numeric ID."
            )))
        }
    };
    if record_id.len() > 512 {
        return Err(AppError::BadRequest(format!(
            "Record {index} ID exceeds 512 bytes."
        )));
    }
    let summary: String = content.chars().take(200).collect();
    Ok(StoreTurnInput {
        attachments,
        source_agent: connector.connector_type.clone(),
        topic: connector.topic_slug.clone(),
        content: Some(content),
        role: Some("resource".into()),
        thread_title: Some(title.chars().take(240).collect()),
        summary: Some(summary),
        memory_type: Some("note".into()),
        source_connector_id: Some(connector.id),
        external_id: Some(format!("connector:{}:{record_id}", connector.id)),
        metadata: Some(json!({"source_name": connector.name, "record_id": record_id})),
        tags: vec![connector.connector_type.clone()],
        user_message: None,
        assistant_message: None,
        thread_id: None,
        date: None,
        model: None,
        is_private: false,
        pinned: false,
        handoff: None,
        entities: vec![],
        relations: vec![],
        project_id: None,
        workspace_id: None,
    })
}

async fn ingest_custom_records(
    state: &AppState,
    connector: &IngestionConnector,
    payload: Value,
) -> AppResult<IngestResponse> {
    let records = match payload {
        Value::Array(records) => records,
        record @ Value::Object(_) => vec![record],
        _ => {
            return Err(AppError::BadRequest(
                "Send a JSON object or array of objects.".into(),
            ))
        }
    };
    if !(1..=200).contains(&records.len()) {
        return Err(AppError::BadRequest(
            "Send 1 to 200 records per request.".into(),
        ));
    }
    // Validate all mappings before writing any records in the batch.
    let inputs = records
        .into_iter()
        .enumerate()
        .map(|(index, record)| custom_record_input(connector, record, index + 1))
        .collect::<AppResult<Vec<_>>>()?;
    let mut result = IngestResponse {
        items_processed: inputs.len(),
        memories_created: 0,
        memories_skipped: 0,
        nodes_created: 0,
        edges_created: 0,
        memory_ids: vec![],
    };
    for input in inputs {
        let stored = store_turn(state, input).await?;
        if stored.skipped {
            result.memories_skipped += 1;
        } else {
            result.memories_created += stored.memory_ids.len();
            result.nodes_created += stored.graph_nodes_upserted;
            result.edges_created += stored.graph_edges_upserted;
            result.memory_ids.extend(stored.memory_ids);
        }
    }
    Ok(result)
}

pub async fn ingest_custom_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(payload): Json<Value>,
) -> AppResult<Json<IngestionRun>> {
    require_auth(&state, &headers).await?;
    let connector =
        sqlx::query_as::<_, IngestionConnector>("SELECT * FROM ingestion_connectors WHERE id = $1")
            .bind(id)
            .fetch_optional(&state.pool)
            .await?
            .ok_or_else(|| AppError::NotFound("Connector not found".into()))?;
    if !connector.connector_type.starts_with("custom:") {
        return Err(AppError::BadRequest(
            "This connector does not receive JSON.".into(),
        ));
    }
    if !connector.enabled {
        return Err(AppError::BadRequest("This connector is paused.".into()));
    }
    execute_connector_run(&state, &connector, Some(payload))
        .await
        .map(Json)
}

pub async fn execute_connector_sync(
    state: &Arc<AppState>,
    connector: &IngestionConnector,
) -> AppResult<IngestionRun> {
    if connector.connector_type.starts_with("custom:") {
        return Err(AppError::BadRequest(
            "Send records to this connector’s /ingest endpoint.".into(),
        ));
    }
    let _guard = history::idle(&state.pool, connector.id).await?;
    let connector = history::connector(&state.pool, connector.id).await?;
    execute_connector_run(state, &connector, None).await
}

async fn pull_page(
    state: &AppState,
    connector: &IngestionConnector,
    page: Option<&mut history::Page>,
) -> AppResult<(IngestResponse, Option<Value>)> {
    match connector.connector_type.as_str() {
        "email_imap" => sync_imap_connector(state, connector, page).await,
        "email_gmail" => sync_gmail_connector(state, connector, page).await,
        "email_m365" => sync_m365_connector(state, connector, page).await,
        "email_mbox" => sync_mbox_connector(state, connector, page).await.map(|r| (r,None)),
        "plaud" => sync_plaud_connector(state, connector, page).await,
        "mcp_source" => sync_mcp_connector(state, connector, page).await.map(|r| (r,None)),
        other => Err(AppError::BadRequest(format!("Unsupported connector_type: {other}"))),
    }
}

async fn execute_connector_run(
    state: &Arc<AppState>,
    connector: &IngestionConnector,
    payload: Option<Value>,
) -> AppResult<IngestionRun> {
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

    let sync_result: AppResult<(IngestResponse, Option<Value>)> = if let Some(records) = payload {
        ingest_custom_records(state, connector, records)
            .await
            .map(|r| (r, None))
    } else {
        pull_page(state, connector, None).await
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

            sqlx::query(
                r#"
                UPDATE ingestion_connectors
                SET last_sync_at = now(),
                    last_status = 'ok',
                    last_error = NULL,
                    items_ingested = items_ingested + $2,
                    config = COALESCE($3, config),
                    updated_at = now()
                WHERE id = $1
                "#,
            )
            .bind(connector.id)
            .bind(res.memories_created as i32)
            .bind(updated_config)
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

            Ok(final_run)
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
    let res = ingest_plaud_inner(state, req, true).await?;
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
    pub attachments: Vec<AttachmentInput>,
}

fn sha256_hex_bytes(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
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

fn email_json_to_parsed(mut val: Value, retain: bool) -> AppResult<ParsedEmail> {
    let attachments = files::take_files(&mut val, retain)?;
    if let Some(raw_eml) = val
        .get("raw_eml")
        .or_else(|| val.get("raw"))
        .and_then(|v| v.as_str())
    {
        if !raw_eml.trim().is_empty() {
            let mut parsed = files::parse_email(raw_eml.as_bytes(), retain)?;
            parsed.attachments.extend(attachments);
            return Ok(parsed);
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
        attachments,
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
    email: ParsedEmail,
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
        attachments: email.attachments,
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

fn parse_mail_payload(
    messages: Vec<Value>, content: Option<&[u8]>, format: &str, retain: bool,
) -> AppResult<Vec<ParsedEmail>> {
    let mut parsed = messages.into_iter()
        .map(|msg| email_json_to_parsed(msg, retain))
        .collect::<AppResult<Vec<_>>>()?;
    if let Some(raw) = content.filter(|data| !data.trim_ascii().is_empty()) {
        match format {
            "json" => {
                let value: Value = serde_json::from_slice(raw)
                    .map_err(|_| AppError::BadRequest("Invalid email JSON.".into()))?;
                match value {
                    Value::Array(items) => {
                        for item in items { parsed.push(email_json_to_parsed(item, retain)?); }
                    }
                    item => parsed.push(email_json_to_parsed(item, retain)?),
                }
            }
            "eml" => parsed.push(files::parse_email(raw, retain)?),
            _ => {
                for chunk in files::mail_chunks(raw) {
                    parsed.push(files::parse_email(&chunk, retain)?);
                }
            }
        }
    }
    Ok(parsed)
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

    let parsed_emails = parse_mail_payload(
        req.messages.unwrap_or_default(),
        req.content.as_deref().map(str::as_bytes),
        &fmt,
        true,
    )?;

    if parsed_emails.is_empty() {
        return Err(AppError::BadRequest(
            "Provide email 'content' (MBOX/EML) or 'messages' array".into(),
        ));
    }

    ingest_parsed_emails(
        state,
        parsed_emails,
        &topic,
        req.connector_id,
        req.project_id,
        req.workspace_id,
    )
    .await
}

async fn ingest_parsed_emails(
    state: &AppState,
    parsed_emails: Vec<ParsedEmail>,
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
    imap_fetch_slices(data)
        .into_iter()
        .map(|(uid, bytes)| (uid, bytes.to_vec()))
        .collect()
}

fn imap_fetch_slices(data: &[u8]) -> Vec<(Option<u64>, &[u8])> {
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
            let lit_bytes = &data[pos..end];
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

// Read directly into one response buffer. Keep the bytes following the
// literal in the line reader for the next FETCH attribute or completion.
async fn append_imap_literal(
    stream: &mut ImapTransport,
    buf: &mut Vec<u8>,
    len: usize,
    raw: &mut Vec<u8>,
) -> AppResult<()> {
    let end = raw.len() + len;
    raw.reserve_exact(len + 1024);
    raw.extend(buf.drain(..buf.len().min(len)));
    let mut tmp = [0u8; 16384];
    while raw.len() < end {
        let remaining = (end - raw.len()).min(tmp.len());
        let n = tokio::time::timeout(Duration::from_secs(30), stream.read_buf(&mut tmp[..remaining]))
            .await
            .map_err(|_| AppError::Internal("IMAP literal read timed out".into()))?
            .map_err(|e| AppError::Internal(format!("IMAP literal read error: {e}")))?;
        if n == 0 {
            return Err(AppError::Internal("Unexpected EOF in IMAP literal".into()));
        }
        raw.extend_from_slice(&tmp[..n]);
    }
    Ok(())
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

    loop {
        let line = read_imap_line_transport(stream, buf).await?;
        if line.is_empty() {
            return Err(AppError::Internal("IMAP connection closed unexpectedly".into()));
        }
        raw_bytes.extend_from_slice(&line);

        if let Some(lit_len) = parse_imap_literal_len(&line) {
            mail_history::check_literal_size(lit_len, history::active().is_some())?;
            append_imap_literal(stream, buf, lit_len, &mut raw_bytes).await?;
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
                        literals: Vec::new(),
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

pub fn format_imap_login_error(host: &str, status_line: &str) -> AppError {
    let host_lower = host.to_ascii_lowercase();
    let status_lower = status_line.to_ascii_lowercase();
    let trimmed_status = status_line.trim();
    if host_lower.contains("gmail")
        || host_lower.contains("googlemail")
        || status_lower.contains("application-specific password required")
        || status_lower.contains("invalid credentials")
    {
        AppError::BadRequest(format!(
            "Google rejected this password because Gmail requires a 16-character Google App Password (regular Google account passwords are blocked on IMAP). Create one in 10 seconds at https://myaccount.google.com/apppasswords and paste it here. [Server: {trimmed_status}]"
        ))
    } else {
        AppError::BadRequest(format!("Mail server rejected login: {trimmed_status}"))
    }
}

mod mail_history;

async fn sync_imap_connector(
    state: &AppState,
    connector: &IngestionConnector,
    mut page: Option<&mut history::Page>,
) -> AppResult<(IngestResponse, Option<Value>)> {
    let mut effective_cfg = connector.config.clone();
    let had_explicit_host = effective_cfg
        .get("host")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();
    normalize_imap_config(&mut effective_cfg);
    let cfg = &effective_cfg;

    let username = cfg
        .get("username")
        .or_else(|| cfg.get("user"))
        .or_else(|| cfg.get("email"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("IMAP connector config missing 'username'".into()))?;
    let host = cfg
        .get("host")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest(
                "IMAP host could not be auto-detected from username; please specify 'host' (e.g. imap.yourdomain.com)".into(),
            )
        })?;
    let use_tls = cfg.get("tls").and_then(|v| v.as_bool()).unwrap_or(true);
    let port = cfg
        .get("port")
        .and_then(|v| v.as_u64())
        .filter(|&p| p > 0)
        .unwrap_or(if use_tls { 993 } else { 143 }) as u16;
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
    if [username, password, mailbox]
        .iter()
        .any(|v| v.contains(['\n', '\r', '\0']))
    {
        return Err(AppError::BadRequest(
            "Invalid control character in IMAP configuration.".into(),
        ));
    }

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
        return Err(format_imap_login_error(host, &login_resp.status_line));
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

    let validity = mail_history::uid_validity(&select_resp.raw_bytes)?;
    let scope = sha256_hex_bytes(
        json!([host, port, username, mailbox, validity]).to_string().as_bytes(),
    );
    let (last_uid, through) = mail_history::imap_checkpoint(cfg, &scope, page.as_deref())?;
    let search_cmd = mail_history::imap_search(
        last_uid,
        through,
        page.as_ref().and_then(|p| p.since),
        page.as_ref().and_then(|p| p.until),
    )?;
    let search_resp = send_imap_cmd(&mut stream, &mut buf, "A003", &search_cmd).await?;
    if !search_resp.status_ok {
        return Err(AppError::Internal(format!(
            "IMAP UID SEARCH failed: {}",
            search_resp.status_line
        )));
    }

    let (uids, available, high) = mail_history::imap_batch(
        &search_resp.raw_bytes,
        last_uid,
        through,
        page.as_ref().map_or(max_messages, |p| p.batch_size),
        page.is_none() && last_uid == 0 && cfg.get("last_uid_scope").is_none(),
    )?;
    let mut res = IngestResponse {
        items_processed: 0,
        memories_created: 0,
        memories_skipped: 0,
        nodes_created: 0,
        edges_created: 0,
        memory_ids: Vec::new(),
    };
    // Small fetch groups bound raw memory independently of the job page size.
    // Only durable imports can commit each group before finishing the page.
    let mut parsed_emails = Vec::new();
    for (chunk_idx, chunk) in uids.chunks(4).enumerate() {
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
            &format!("UID FETCH {uid_set} (UID BODY.PEEK[])"),
        )
        .await?;
        if !fetch_resp.status_ok {
            return Err(AppError::Internal(format!(
                "IMAP UID FETCH failed: {}",
                fetch_resp.status_line
            )));
        }

        for raw_msg in mail_history::imap_bodies(&fetch_resp.raw_bytes, chunk)? {
            parsed_emails.push(files::parse_email(raw_msg, files::enabled(&connector.config))?);
        }
        drop(fetch_resp);
        if page.is_some() || chunk.last() == uids.last() {
            let group = ingest_parsed_emails(
                state,
                std::mem::take(&mut parsed_emails),
                &connector.topic_slug,
                Some(connector.id),
                None,
                None,
            )
            .await?;
            res.items_processed += group.items_processed;
            res.memories_created += group.memories_created;
            res.memories_skipped += group.memories_skipped;
            res.nodes_created += group.nodes_created;
            res.edges_created += group.edges_created;
            res.memory_ids.extend(group.memory_ids);
        }
    }

    let _ = send_imap_cmd(&mut stream, &mut buf, "A999", "LOGOUT").await;

    let max_uid_seen = uids.last().copied().unwrap_or(last_uid);
    if let Some(p) = page.as_deref_mut() {
        p.scanned = uids.len();
        if through.is_none() {
            p.available = Some(available);
        }
        if available > uids.len() {
            // Set a finite upper bound on the first page, even for a busy inbox.
            let through = through.unwrap_or(high);
            p.next = Some(json!({"scope":scope,"last_uid":max_uid_seen,"through":through}));
        } else {
            p.next_watermark = Some(json!({"scope":scope,"last_uid":max_uid_seen}));
        }
        // Backfilling older dates must not advance the scheduled IMAP cursor.
        return Ok((res, None));
    }
    let updated_cfg = if max_uid_seen > last_uid
        || !had_explicit_host
        || cfg["last_uid_scope"] != scope
    {
        effective_cfg["last_uid"] = json!(max_uid_seen);
        effective_cfg["last_uid_scope"] = json!(scope);
        Some(effective_cfg)
    } else {
        None
    };

    Ok((res, updated_cfg))
}

// =============================================================================
// Google / Gmail OAuth 2.0 (PKCE) & Gmail REST API Sync
// =============================================================================

const DEFAULT_GMAIL_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const DEFAULT_GMAIL_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const DEFAULT_GMAIL_API_BASE: &str = "https://gmail.googleapis.com";
const GMAIL_OAUTH_SCOPES: &str = "openid email https://www.googleapis.com/auth/gmail.readonly";
pub const GMAIL_MISSING_CLIENT_ID_MSG: &str = "Google OAuth Client ID is not configured on the server; connect instantaneously with your Gmail address + Google App Password, or set GOOGLE_CLIENT_ID in .env";

fn render_gmail_oauth_callback_html(
    ok: bool,
    connector_id: Option<Uuid>,
    account_email: Option<&str>,
    error_message: Option<&str>,
) -> Html<String> {
    let payload = if ok {
        json!({
            "type": "brain_gmail_oauth_complete",
            "ok": true,
            "connector_id": connector_id,
            "account_email": account_email,
        })
    } else {
        json!({
            "type": "brain_gmail_oauth_complete",
            "ok": false,
            "connector_id": connector_id,
            "error": error_message.unwrap_or("Authorization failed"),
        })
    };
    let safe_json = serde_json::to_string(&payload)
        .unwrap_or_else(|_| "{\"type\":\"brain_gmail_oauth_complete\",\"ok\":false}".into())
        .replace('<', "\\u003c");

    let (badge_color, heading, detail) = if ok {
        let acct = account_email.unwrap_or("Google Gmail Account");
        (
            "#10b981",
            "Connected — you can close this window",
            format!(
                "Gmail account <strong>{}</strong> is now linked to Brain.",
                html_escape_m365(acct)
            ),
        )
    } else {
        (
            "#ef4444",
            "Google Gmail authorization did not complete",
            html_escape_m365(error_message.unwrap_or("Authorization failed or was cancelled.")),
        )
    };

    let html = format!(
        r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Brain — Google Gmail</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif;">
  <div style="width:100%;max-width:440px;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;padding:28px;box-shadow:0 10px 30px rgba(15,23,42,0.08);text-align:center;">
    <div style="display:inline-block;width:12px;height:12px;border-radius:9999px;background:{badge_color};margin-bottom:10px;"></div>
    <div style="font-size:12px;letter-spacing:0.06em;text-transform:uppercase;color:#4f46e5;font-weight:600;">Brain Email Connector</div>
    <h1 style="margin:8px 0 10px;font-size:19px;font-weight:600;color:#0f172a;">{heading}</h1>
    <p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#475569;">{detail}</p>
    <button onclick="window.close()" style="padding:9px 18px;background:#4f46e5;color:#ffffff;font-weight:600;border:none;border-radius:8px;cursor:pointer;font-size:14px;">
      Close Window
    </button>
  </div>
  <script>
    (function() {{
      var msg = {safe_json};
      try {{
        if (window.opener && typeof window.opener.postMessage === "function") {{
          window.opener.postMessage(msg, "*");
        }}
      }} catch (_) {{}}
    }})();
  </script>
</body>
</html>"#
    );

    Html(html)
}

async fn fetch_gmail_profile(
    client: &reqwest::Client,
    api_base: &str,
    access_token: &str,
) -> AppResult<String> {
    let profile_url = format!("{}/gmail/v1/users/me/profile", api_base.trim_end_matches('/'));
    let resp = client
        .get(&profile_url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("Gmail profile fetch failed: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadGateway(format!(
            "Gmail /gmail/v1/users/me/profile returned {status}: {body}"
        )));
    }

    let profile: Value = resp
        .json()
        .await
        .map_err(|e| AppError::Internal(format!("Invalid Gmail profile JSON: {e}")))?;

    let email = profile
        .get("emailAddress")
        .or_else(|| profile.get("email"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown@gmail.com")
        .to_string();

    Ok(email)
}

async fn upsert_gmail_connector_record(
    state: &AppState,
    connector_id: Option<Uuid>,
    name: Option<&str>,
    topic_slug: Option<&str>,
    patch_cfg: Value,
    status: &str,
) -> AppResult<IngestionConnector> {
    if let Some(cid) = connector_id {
        let existing = sqlx::query_as::<_, IngestionConnector>(
            r#"
            SELECT id, name, connector_type, topic_slug, config, enabled,
                   last_sync_at, last_status, last_error, items_ingested,
                   created_at, updated_at
            FROM ingestion_connectors
            WHERE id = $1
            "#,
        )
        .bind(cid)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Connector not found".into()))?;

        if existing.connector_type != "email_gmail" && existing.connector_type != "email_imap" {
            return Err(AppError::BadRequest(format!(
                "Connector {} has type '{}', expected 'email_gmail' or 'email_imap'",
                cid, existing.connector_type
            )));
        }

        let next_name = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&existing.name)
            .to_string();
        let next_topic = topic_slug
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&existing.topic_slug)
            .to_string();
        let mut base_cfg = existing.config.clone();
        if existing.connector_type == "email_imap" {
            if let Some(obj) = base_cfg.as_object_mut() {
                for stale_key in [
                    "host",
                    "port",
                    "tls",
                    "password",
                    "app_password",
                    "username",
                    "user",
                    "email",
                    "mailbox",
                    "last_uid",
                    "last_uid_scope",
                ] {
                    obj.remove(stale_key);
                }
            }
        }
        let merged_cfg = merge_config_preserving_secrets(&base_cfg, &patch_cfg);
        validate_connector_config("email_gmail", &merged_cfg)?;

        let updated = sqlx::query_as::<_, IngestionConnector>(
            r#"
            UPDATE ingestion_connectors
            SET connector_type = 'email_gmail',
                name = $2,
                topic_slug = $3,
                config = $4,
                last_status = $5,
                last_error = NULL,
                updated_at = now()
            WHERE id = $1
            RETURNING id, name, connector_type, topic_slug, config, enabled,
                      last_sync_at, last_status, last_error, items_ingested,
                      created_at, updated_at
            "#,
        )
        .bind(cid)
        .bind(&next_name)
        .bind(&next_topic)
        .bind(&merged_cfg)
        .bind(status)
        .fetch_one(&state.pool)
        .await?;

        Ok(updated)
    } else {
        let final_name = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Google Gmail")
            .to_string();
        let final_topic = topic_slug
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("gmail")
            .to_string();
        validate_connector_config("email_gmail", &patch_cfg)?;

        let created = sqlx::query_as::<_, IngestionConnector>(
            r#"
            INSERT INTO ingestion_connectors (name, connector_type, topic_slug, config, enabled, last_status)
            VALUES ($1, 'email_gmail', $2, $3, true, $4)
            RETURNING id, name, connector_type, topic_slug, config, enabled,
                      last_sync_at, last_status, last_error, items_ingested,
                      created_at, updated_at
            "#,
        )
        .bind(&final_name)
        .bind(&final_topic)
        .bind(&patch_cfg)
        .bind(status)
        .fetch_one(&state.pool)
        .await?;

        Ok(created)
    }
}

pub async fn gmail_oauth_start_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<GmailOAuthStartRequest>,
) -> AppResult<Json<GmailOAuthStartResponse>> {
    require_auth(&state, &headers).await?;

    let existing_connector = if let Some(cid) = req.connector_id {
        let row = sqlx::query_as::<_, IngestionConnector>(
            r#"
            SELECT id, name, connector_type, topic_slug, config, enabled,
                   last_sync_at, last_status, last_error, items_ingested,
                   created_at, updated_at
            FROM ingestion_connectors
            WHERE id = $1
            "#,
        )
        .bind(cid)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Connector not found".into()))?;
        if row.connector_type != "email_gmail" && row.connector_type != "email_imap" {
            return Err(AppError::BadRequest(format!(
                "Connector {} has type '{}', expected 'email_gmail' or 'email_imap'",
                cid, row.connector_type
            )));
        }
        Some(row)
    } else {
        None
    };
    let existing_cfg = existing_connector.as_ref().map(|c| &c.config);

    let client_id = req
        .client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            existing_cfg
                .and_then(|c| c.get("client_id"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            state
                .config
                .google_client_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| AppError::BadRequest(GMAIL_MISSING_CLIENT_ID_MSG.to_string()))?
        .to_string();

    let resolved_secret = req
        .client_secret
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "***")
        .or_else(|| {
            existing_cfg
                .and_then(|c| c.get("client_secret"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "***")
        })
        .or_else(|| {
            state
                .config
                .google_client_secret
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(String::from);

    let auth_base_url = req
        .auth_base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            existing_cfg
                .and_then(|c| c.get("auth_base_url"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(DEFAULT_GMAIL_AUTH_URL)
        .to_string();
    let mut authorize_url = validate_http_url(&auth_base_url, "auth_base_url")?;

    let token_url = req
        .token_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            existing_cfg
                .and_then(|c| c.get("token_url"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(DEFAULT_GMAIL_TOKEN_URL)
        .to_string();
    validate_http_url(&token_url, "token_url")?;

    let api_base_url = req
        .api_base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            existing_cfg
                .and_then(|c| c.get("api_base_url").or_else(|| c.get("api_base")))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(DEFAULT_GMAIL_API_BASE)
        .trim_end_matches('/')
        .to_string();
    validate_http_url(&api_base_url, "api_base_url")?;

    let redirect_uri = req
        .redirect_uri
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            format!(
                "{}/api/connectors/gmail/oauth/callback",
                state.config.public_url.trim_end_matches('/')
            )
        });
    validate_http_url(&redirect_uri, "redirect_uri")?;

    let query = req
        .query
        .as_deref()
        .map(str::trim)
        .or_else(|| {
            existing_cfg
                .and_then(|c| c.get("query"))
                .and_then(|v| v.as_str())
                .map(str::trim)
        })
        .unwrap_or("")
        .to_string();

    let code_verifier = generate_pkce_verifier();
    let code_challenge = crate::oauth::pkce_s256(&code_verifier);
    let oauth_state = crate::auth::random_token("gmail_st_", 16);

    authorize_url
        .query_pairs_mut()
        .append_pair("client_id", &client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("scope", GMAIL_OAUTH_SCOPES)
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent")
        .append_pair("state", &oauth_state)
        .append_pair("code_challenge", &code_challenge)
        .append_pair("code_challenge_method", "S256");

    let mut cfg = json!({
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "query": query,
        "auth_base_url": auth_base_url,
        "token_url": token_url,
        "api_base_url": api_base_url,
        "api_base": api_base_url,
        "code_verifier": code_verifier,
        "oauth_state": oauth_state,
    });
    if let Some(sec) = resolved_secret {
        cfg["client_secret"] = json!(sec);
    }

    let connector = upsert_gmail_connector_record(
        &state,
        req.connector_id,
        req.name.as_deref(),
        req.topic_slug.as_deref(),
        cfg,
        "pending_oauth",
    )
    .await?;

    Ok(Json(GmailOAuthStartResponse {
        connector_id: connector.id,
        auth_url: authorize_url.to_string(),
        state: oauth_state,
        redirect_uri,
    }))
}

#[derive(Debug, serde::Deserialize)]
pub struct GmailOAuthCallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
    pub error_description: Option<String>,
}

pub async fn gmail_oauth_callback_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<GmailOAuthCallbackQuery>,
) -> (StatusCode, Html<String>) {
    let Some(provided_state) = q.state.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            render_gmail_oauth_callback_html(
                false,
                None,
                None,
                Some("Missing OAuth state parameter."),
            ),
        );
    };

    let candidates = match sqlx::query_as::<_, IngestionConnector>(
        r#"
        SELECT id, name, connector_type, topic_slug, config, enabled,
               last_sync_at, last_status, last_error, items_ingested,
               created_at, updated_at
        FROM ingestion_connectors
        WHERE connector_type = 'email_gmail'
        "#,
    )
    .fetch_all(&state.pool)
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                render_gmail_oauth_callback_html(
                    false,
                    None,
                    None,
                    Some(&format!("Database error: {e}")),
                ),
            );
        }
    };

    let matched = candidates.into_iter().find(|c| {
        c.config
            .get("oauth_state")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|stored| crate::auth::constant_time_eq(stored, provided_state))
            .unwrap_or(false)
    });

    let Some(connector) = matched else {
        return (
            StatusCode::BAD_REQUEST,
            render_gmail_oauth_callback_html(
                false,
                None,
                None,
                Some("Invalid or expired OAuth state."),
            ),
        );
    };

    if let Some(oauth_err) = q.error.as_deref().filter(|s| !s.trim().is_empty()) {
        let desc = q
            .error_description
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(oauth_err);
        let mut next_cfg = connector.config.clone();
        if let Some(obj) = next_cfg.as_object_mut() {
            obj.remove("oauth_state");
            obj.remove("code_verifier");
        }
        let _ = sqlx::query(
            "UPDATE ingestion_connectors SET config = $2, last_status = 'error', last_error = $3, updated_at = now() WHERE id = $1",
        )
        .bind(connector.id)
        .bind(&next_cfg)
        .bind(desc)
        .execute(&state.pool)
        .await;

        return (
            StatusCode::OK,
            render_gmail_oauth_callback_html(false, Some(connector.id), None, Some(desc)),
        );
    }

    let Some(code) = q.code.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            render_gmail_oauth_callback_html(
                false,
                Some(connector.id),
                None,
                Some("Missing authorization code."),
            ),
        );
    };

    match complete_gmail_code_exchange(&state, &connector, code).await {
        Ok(account_email) => (
            StatusCode::OK,
            render_gmail_oauth_callback_html(
                true,
                Some(connector.id),
                Some(&account_email),
                None,
            ),
        ),
        Err(err) => {
            let msg = err.to_string();
            let mut next_cfg = connector.config.clone();
            if let Some(obj) = next_cfg.as_object_mut() {
                obj.remove("oauth_state");
                obj.remove("code_verifier");
            }
            let _ = sqlx::query(
                "UPDATE ingestion_connectors SET config = $2, last_status = 'error', last_error = $3, updated_at = now() WHERE id = $1",
            )
            .bind(connector.id)
            .bind(&next_cfg)
            .bind(&msg)
            .execute(&state.pool)
            .await;

            (
                StatusCode::BAD_GATEWAY,
                render_gmail_oauth_callback_html(false, Some(connector.id), None, Some(&msg)),
            )
        }
    }
}

async fn complete_gmail_code_exchange(
    state: &AppState,
    connector: &IngestionConnector,
    code: &str,
) -> AppResult<String> {
    let cfg = &connector.config;
    let client_id = cfg
        .get("client_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            state
                .config
                .google_client_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| AppError::BadRequest("Missing client_id on Gmail connector".into()))?;
    let redirect_uri = cfg
        .get("redirect_uri")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("Missing redirect_uri on Gmail connector".into()))?;
    let code_verifier = cfg
        .get("code_verifier")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("Missing PKCE code_verifier on Gmail connector".into())
        })?;
    let token_url = cfg
        .get("token_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_GMAIL_TOKEN_URL);
    let api_base = cfg
        .get("api_base_url")
        .or_else(|| cfg.get("api_base"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_GMAIL_API_BASE)
        .trim_end_matches('/');
    validate_http_url(token_url, "token_url")?;
    validate_http_url(api_base, "api_base_url")?;

    let client_secret = cfg
        .get("client_secret")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "***")
        .or_else(|| {
            state
                .config
                .google_client_secret
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });

    let mut form: Vec<(&str, &str)> = vec![
        ("client_id", client_id),
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("code_verifier", code_verifier),
    ];
    if let Some(sec) = client_secret {
        form.push(("client_secret", sec));
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

    let resp = client
        .post(token_url)
        .form(&form)
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("Gmail token exchange failed: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadGateway(format!(
            "Gmail token exchange returned {status}: {body}"
        )));
    }

    let token_json: Value = resp
        .json()
        .await
        .map_err(|e| AppError::Internal(format!("Invalid Gmail token JSON: {e}")))?;

    let access_token = token_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::Internal("Gmail token response missing access_token".into()))?;
    let refresh_token = token_json
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let expires_in = token_json
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .unwrap_or(3600);
    let expires_at = (Utc::now() + chrono::Duration::seconds(expires_in)).to_rfc3339();

    let account_email = fetch_gmail_profile(&client, api_base, access_token).await?;

    let mut next_cfg = connector.config.clone();
    if let Some(obj) = next_cfg.as_object_mut() {
        obj.remove("oauth_state");
        obj.remove("code_verifier");
        obj.insert("access_token".into(), json!(access_token));
        if let Some(rt) = refresh_token {
            obj.insert("refresh_token".into(), json!(rt));
        }
        obj.insert("token_expires_at".into(), json!(expires_at));
        obj.insert("account_email".into(), json!(account_email));
    }

    sqlx::query(
        r#"
        UPDATE ingestion_connectors
        SET config = $2,
            last_status = 'connected',
            last_error = NULL,
            updated_at = now()
        WHERE id = $1
        "#,
    )
    .bind(connector.id)
    .bind(&next_cfg)
    .execute(&state.pool)
    .await?;

    record_and_broadcast(
        &state.pool,
        &state.ws,
        "connector_connected",
        "email_gmail",
        &format!("Connected Gmail mailbox '{}'", account_email),
        json!({
            "connector_id": connector.id,
            "account_email": account_email,
        }),
    )
    .await;

    Ok(account_email)
}

pub fn parse_oauth_code_or_redirect_url(raw: &str) -> AppResult<(String, Option<String>)> {
    parse_oauth_code_or_redirect_url_for(raw, "Google")
}

pub fn parse_oauth_code_or_redirect_url_for(
    raw: &str,
    provider_label: &str,
) -> AppResult<(String, Option<String>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "Authorization code or redirect URL is required".into(),
        ));
    }

    let normalized_url_candidate = if trimmed.starts_with("http://") || trimmed.starts_with("https://")
    {
        Some(trimmed.to_string())
    } else if (trimmed.starts_with("localhost:") || trimmed.starts_with("127.0.0.1:"))
        && trimmed.contains('?')
    {
        Some(format!("http://{trimmed}"))
    } else if trimmed.starts_with('?') || (trimmed.contains("code=") && trimmed.contains('&')) {
        Some(format!(
            "http://localhost/callback?{}",
            trimmed.trim_start_matches('?')
        ))
    } else {
        None
    };

    if let Some(url_str) = normalized_url_candidate {
        let parsed = url::Url::parse(&url_str)
            .map_err(|e| AppError::BadRequest(format!("Invalid redirect URL: {e}")))?;

        let mut code_opt: Option<String> = None;
        let mut state_opt: Option<String> = None;
        let mut err_opt: Option<String> = None;
        let mut err_desc_opt: Option<String> = None;

        for (k, v) in parsed.query_pairs() {
            let val = v.trim();
            if val.is_empty() {
                continue;
            }
            match k.as_ref() {
                "code" => code_opt = Some(val.to_string()),
                "state" => state_opt = Some(val.to_string()),
                "error" => err_opt = Some(val.to_string()),
                "error_description" => err_desc_opt = Some(val.to_string()),
                _ => {}
            }
        }

        if let Some(oauth_err) = err_opt {
            let desc = err_desc_opt.unwrap_or(oauth_err);
            return Err(AppError::BadRequest(format!(
                "{provider_label} authorization failed: {desc}"
            )));
        }

        let code = code_opt.ok_or_else(|| {
            AppError::BadRequest(
                "Pasted redirect URL does not contain an authorization 'code' parameter".into(),
            )
        })?;
        return Ok((code, state_opt));
    }

    Ok((trimmed.to_string(), None))
}

pub async fn gmail_oauth_exchange_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<GmailOAuthExchangeRequest>,
) -> AppResult<Json<GmailOAuthExchangeResponse>> {
    require_auth(&state, &headers).await?;

    let (code, state_opt) = parse_oauth_code_or_redirect_url(&req.code_or_url)?;

    let candidates = sqlx::query_as::<_, IngestionConnector>(
        r#"
        SELECT id, name, connector_type, topic_slug, config, enabled,
               last_sync_at, last_status, last_error, items_ingested,
               created_at, updated_at
        FROM ingestion_connectors
        WHERE connector_type = 'email_gmail'
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    let connector = if let Some(ref provided_state) = state_opt {
        let matched = candidates
            .into_iter()
            .find(|c| {
                c.config
                    .get("oauth_state")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|stored| crate::auth::constant_time_eq(stored, provided_state))
                    .unwrap_or(false)
            })
            .ok_or_else(|| {
                AppError::BadRequest(
                    "Invalid or expired OAuth state in pasted URL; click 'Sign in with Google' to start a fresh session".into(),
                )
            })?;
        if let Some(cid) = req.connector_id {
            if matched.id != cid {
                return Err(AppError::BadRequest(
                    "Pasted redirect URL belongs to a different Gmail connector session".into(),
                ));
            }
        }
        matched
    } else {
        let cid = req.connector_id.ok_or_else(|| {
            AppError::BadRequest(
                "connector_id is required when pasting a raw authorization code".into(),
            )
        })?;
        let found = candidates
            .into_iter()
            .find(|c| c.id == cid)
            .ok_or_else(|| AppError::NotFound("Gmail connector not found".into()))?;
        let has_verifier = found
            .config
            .get("code_verifier")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .is_some();
        if !has_verifier {
            return Err(AppError::BadRequest(
                "No pending Google OAuth session found for this connector; click 'Sign in with Google' first".into(),
            ));
        }
        found
    };

    let account_email = complete_gmail_code_exchange(&state, &connector, &code).await?;

    Ok(Json(GmailOAuthExchangeResponse {
        status: "connected".into(),
        connector_id: connector.id,
        account_email,
    }))
}

async fn refresh_gmail_access_token(
    client: &reqwest::Client,
    cfg: &mut Value,
    fallback_client_id: Option<&str>,
    fallback_client_secret: Option<&str>,
) -> AppResult<String> {
    let refresh_token = cfg
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest(
                "Gmail connector requires 'access_token' or 'refresh_token'".into(),
            )
        })?
        .to_string();
    let client_id = cfg
        .get("client_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| fallback_client_id.map(str::trim).filter(|s| !s.is_empty()))
        .ok_or_else(|| AppError::BadRequest("Gmail OAuth2 refresh requires 'client_id'".into()))?
        .to_string();
    let client_secret = cfg
        .get("client_secret")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "***")
        .or_else(|| {
            fallback_client_secret
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(String::from);

    let token_url = cfg
        .get("token_url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(DEFAULT_GMAIL_TOKEN_URL)
        .to_string();
    validate_http_url(&token_url, "token_url")?;

    let mut form: Vec<(&str, &str)> = vec![
        ("client_id", &client_id),
        ("refresh_token", &refresh_token),
        ("grant_type", "refresh_token"),
    ];
    if let Some(ref sec) = client_secret {
        form.push(("client_secret", sec));
    }

    let resp = client
        .post(&token_url)
        .form(&form)
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("Gmail OAuth2 token request failed: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadGateway(format!(
            "Gmail OAuth2 token exchange failed ({status}): {body}"
        )));
    }

    let token_json: Value = resp
        .json()
        .await
        .map_err(|e| AppError::Internal(format!("Invalid Gmail token JSON: {e}")))?;
    let new_access = token_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .ok_or_else(|| AppError::Internal("Gmail OAuth2 response missing access_token".into()))?;
    let new_refresh = token_json
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let expires_in = token_json
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .unwrap_or(3600);
    let expires_at = (Utc::now() + chrono::Duration::seconds(expires_in)).to_rfc3339();

    if let Some(obj) = cfg.as_object_mut() {
        obj.insert("access_token".into(), json!(new_access));
        if let Some(rt) = new_refresh {
            obj.insert("refresh_token".into(), json!(rt));
        }
        obj.insert("token_expires_at".into(), json!(expires_at));
    }

    Ok(new_access)
}

mod mail_gmail;

async fn sync_gmail_connector(
    state: &AppState,
    connector: &IngestionConnector,
    mut page: Option<&mut history::Page>,
) -> AppResult<(IngestResponse, Option<Value>)> {
    let mut cfg = connector.config.clone();
    let (parsed_emails, cfg_dirty) = mail_gmail::read(
        &mut cfg,
        Some((state, connector)),
        page.as_deref_mut(),
    )
    .await?;
    let res = ingest_parsed_emails(
        state,
        parsed_emails,
        &connector.topic_slug,
        Some(connector.id),
        None,
        None,
    )
    .await?;

    let updated_cfg = if cfg_dirty { Some(cfg) } else { None };
    Ok((res, updated_cfg))
}

// =============================================================================
// Microsoft 365 Email OAuth 2.0 (PKCE + Device Code) & Microsoft Graph Mail Sync
// =============================================================================

const DEFAULT_M365_AUTH_BASE: &str = "https://login.microsoftonline.com";
const DEFAULT_M365_GRAPH_BASE: &str = "https://graph.microsoft.com";
const DEFAULT_M365_TENANT: &str = "common";
const M365_OAUTH_SCOPES: &str = "offline_access User.Read Mail.Read";

fn generate_pkce_verifier() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub fn normalize_email_subject(subject: &str) -> String {
    let mut s = subject.trim();
    loop {
        let lower = s.to_ascii_lowercase();
        let next = if lower.starts_with("re:") {
            Some(&s[3..])
        } else if lower.starts_with("fwd:") {
            Some(&s[4..])
        } else if lower.starts_with("fw:") {
            Some(&s[3..])
        } else {
            None
        };
        match next {
            Some(rest) => s = rest.trim(),
            None => break,
        }
    }
    if s.is_empty() {
        "(No Subject)".to_string()
    } else {
        s.to_string()
    }
}

pub fn strip_m365_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    let mut skip_block: Option<&'static str> = None;
    let lower = html.to_ascii_lowercase();
    let bytes = html.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        if !in_tag && bytes[i] == b'<' {
            let rest = &lower[i..];
            if let Some(end_tag) = skip_block {
                if rest.starts_with(end_tag) {
                    skip_block = None;
                }
            } else if rest.starts_with("<script") {
                skip_block = Some("</script");
            } else if rest.starts_with("<style") {
                skip_block = Some("</style");
            } else if rest.starts_with("<head") {
                skip_block = Some("</head");
            } else if rest.starts_with("<br")
                || rest.starts_with("</p")
                || rest.starts_with("</div")
                || rest.starts_with("</li")
                || rest.starts_with("</tr")
                || rest.starts_with("</h1")
                || rest.starts_with("</h2")
                || rest.starts_with("</h3")
            {
                out.push('\n');
            } else if rest.starts_with("<li") {
                out.push_str("\n- ");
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
        if skip_block.is_none() {
            let ch = html[i..].chars().next().unwrap_or(' ');
            out.push(ch);
            i += ch.len_utf8();
        } else {
            i += 1;
        }
    }

    decode_html_entities(&out)
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';') {
            if semi <= 12 {
                let entity = &after[..semi];
                let decoded = match entity {
                    "nbsp" | "#160" | "#xa0" | "#xA0" => Some(' '),
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" | "#39" | "#x27" => Some('\''),
                    "mdash" => Some('—'),
                    "ndash" => Some('–'),
                    _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                        u32::from_str_radix(&entity[2..], 16)
                            .ok()
                            .and_then(char::from_u32)
                    }
                    _ if entity.starts_with('#') => {
                        entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                    }
                    _ => None,
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    rest = &after[semi + 1..];
                    continue;
                }
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

fn html_escape_m365(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#x27;")
}

fn render_m365_oauth_callback_html(
    ok: bool,
    connector_id: Option<Uuid>,
    account_email: Option<&str>,
    account_name: Option<&str>,
    error_message: Option<&str>,
) -> Html<String> {
    let payload = if ok {
        json!({
            "type": "brain_m365_oauth_complete",
            "ok": true,
            "connector_id": connector_id,
            "account_email": account_email,
            "account_name": account_name,
        })
    } else {
        json!({
            "type": "brain_m365_oauth_complete",
            "ok": false,
            "connector_id": connector_id,
            "error": error_message.unwrap_or("Authorization failed"),
        })
    };
    let safe_json = serde_json::to_string(&payload)
        .unwrap_or_else(|_| "{\"type\":\"brain_m365_oauth_complete\",\"ok\":false}".into())
        .replace('<', "\\u003c");

    let (badge_color, heading, detail) = if ok {
        let acct = match (account_name, account_email) {
            (Some(n), Some(e)) if !n.is_empty() && n != e => format!("{n} ({e})"),
            (_, Some(e)) => e.to_string(),
            (Some(n), None) => n.to_string(),
            _ => "Microsoft 365 Account".to_string(),
        };
        (
            "#10b981",
            "Connected — you can close this window",
            format!(
                "Microsoft 365 mailbox <strong>{}</strong> is now linked to Brain.",
                html_escape_m365(&acct)
            ),
        )
    } else {
        (
            "#ef4444",
            "Microsoft 365 authorization did not complete",
            html_escape_m365(error_message.unwrap_or("Authorization failed or was cancelled.")),
        )
    };

    let html = format!(
        r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Brain — Microsoft 365 Email</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif;">
  <div style="width:100%;max-width:440px;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;padding:28px;box-shadow:0 10px 30px rgba(15,23,42,0.08);text-align:center;">
    <div style="display:inline-block;width:12px;height:12px;border-radius:9999px;background:{badge_color};margin-bottom:10px;"></div>
    <div style="font-size:12px;letter-spacing:0.06em;text-transform:uppercase;color:#4f46e5;font-weight:600;">Brain Email Connector</div>
    <h1 style="margin:8px 0 10px;font-size:19px;font-weight:600;color:#0f172a;">{heading}</h1>
    <p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#475569;">{detail}</p>
    <button onclick="window.close()" style="padding:9px 18px;background:#4f46e5;color:#ffffff;font-weight:600;border:none;border-radius:8px;cursor:pointer;font-size:14px;">
      Close Window
    </button>
  </div>
  <script>
    (function() {{
      var msg = {safe_json};
      try {{
        if (window.opener && typeof window.opener.postMessage === "function") {{
          window.opener.postMessage(msg, "*");
        }}
      }} catch (_) {{}}
    }})();
  </script>
</body>
</html>"#
    );

    Html(html)
}

async fn fetch_m365_profile(
    client: &reqwest::Client,
    graph_base: &str,
    access_token: &str,
) -> AppResult<(String, String)> {
    let me_url = format!("{}/v1.0/me", graph_base.trim_end_matches('/'));
    let resp = client
        .get(&me_url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("Microsoft Graph /v1.0/me failed: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadGateway(format!(
            "Microsoft Graph /v1.0/me returned {status}: {body}"
        )));
    }

    let profile: Value = resp
        .json()
        .await
        .map_err(|e| AppError::Internal(format!("Invalid Graph /v1.0/me JSON: {e}")))?;

    let email = profile
        .get("mail")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            profile
                .get("userPrincipalName")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("unknown@microsoft365")
        .to_string();

    let display_name = profile
        .get("displayName")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&email)
        .to_string();

    Ok((email, display_name))
}

async fn upsert_m365_connector_record(
    state: &AppState,
    connector_id: Option<Uuid>,
    name: Option<&str>,
    topic_slug: Option<&str>,
    patch_cfg: Value,
    status: &str,
) -> AppResult<IngestionConnector> {
    if let Some(cid) = connector_id {
        let existing = sqlx::query_as::<_, IngestionConnector>(
            r#"
            SELECT id, name, connector_type, topic_slug, config, enabled,
                   last_sync_at, last_status, last_error, items_ingested,
                   created_at, updated_at
            FROM ingestion_connectors
            WHERE id = $1
            "#,
        )
        .bind(cid)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Connector not found".into()))?;

        if existing.connector_type != "email_m365" {
            return Err(AppError::BadRequest(format!(
                "Connector {} has type '{}', expected 'email_m365'",
                cid, existing.connector_type
            )));
        }

        let next_name = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&existing.name)
            .to_string();
        let next_topic = topic_slug
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&existing.topic_slug)
            .to_string();
        let merged_cfg = merge_config_preserving_secrets(&existing.config, &patch_cfg);
        validate_connector_config("email_m365", &merged_cfg)?;

        let updated = sqlx::query_as::<_, IngestionConnector>(
            r#"
            UPDATE ingestion_connectors
            SET name = $2,
                topic_slug = $3,
                config = $4,
                last_status = $5,
                last_error = NULL,
                updated_at = now()
            WHERE id = $1
            RETURNING id, name, connector_type, topic_slug, config, enabled,
                      last_sync_at, last_status, last_error, items_ingested,
                      created_at, updated_at
            "#,
        )
        .bind(cid)
        .bind(&next_name)
        .bind(&next_topic)
        .bind(&merged_cfg)
        .bind(status)
        .fetch_one(&state.pool)
        .await?;

        Ok(updated)
    } else {
        let final_name = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Microsoft 365 Email")
            .to_string();
        let final_topic = topic_slug
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("m365-email")
            .to_string();
        validate_connector_config("email_m365", &patch_cfg)?;

        let created = sqlx::query_as::<_, IngestionConnector>(
            r#"
            INSERT INTO ingestion_connectors (name, connector_type, topic_slug, config, enabled, last_status)
            VALUES ($1, 'email_m365', $2, $3, true, $4)
            RETURNING id, name, connector_type, topic_slug, config, enabled,
                      last_sync_at, last_status, last_error, items_ingested,
                      created_at, updated_at
            "#,
        )
        .bind(&final_name)
        .bind(&final_topic)
        .bind(&patch_cfg)
        .bind(status)
        .fetch_one(&state.pool)
        .await?;

        Ok(created)
    }
}

pub fn resolve_m365_client_id(
    req_client_id: Option<&str>,
    existing_cfg: Option<&Value>,
    default_client_id: &str,
) -> String {
    if let Some(explicit) = req_client_id.map(str::trim).filter(|s| !s.is_empty()) {
        return explicit.to_string();
    }
    if let Some(stored) = existing_cfg
        .and_then(|c| c.get("client_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return stored.to_string();
    }
    let fallback = default_client_id.trim();
    if !fallback.is_empty() {
        fallback.to_string()
    } else {
        crate::config::DEFAULT_M365_PUBLIC_CLIENT_ID.to_string()
    }
}

pub async fn m365_oauth_start_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<M365OAuthStartRequest>,
) -> AppResult<Json<M365OAuthStartResponse>> {
    require_auth(&state, &headers).await?;

    let existing_cfg: Option<Value> = if let Some(cid) = req.connector_id {
        sqlx::query_scalar(
            "SELECT config FROM ingestion_connectors WHERE id = $1 AND connector_type = 'email_m365'",
        )
        .bind(cid)
        .fetch_optional(&state.pool)
        .await?
    } else {
        None
    };

    let client_id = resolve_m365_client_id(
        req.client_id.as_deref(),
        existing_cfg.as_ref(),
        &state.config.m365_client_id,
    );

    let tenant_id = req
        .tenant_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_TENANT)
        .to_string();

    let auth_base_url = req
        .auth_base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_AUTH_BASE)
        .trim_end_matches('/')
        .to_string();
    validate_http_url(&auth_base_url, "auth_base_url")?;

    let graph_base_url = req
        .graph_base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_GRAPH_BASE)
        .trim_end_matches('/')
        .to_string();
    validate_http_url(&graph_base_url, "graph_base_url")?;

    let redirect_uri = req
        .redirect_uri
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            format!(
                "{}/api/connectors/m365/oauth/callback",
                state.config.public_url.trim_end_matches('/')
            )
        });
    validate_http_url(&redirect_uri, "redirect_uri")?;

    let folder = req
        .folder
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Inbox")
        .to_string();

    let code_verifier = generate_pkce_verifier();
    let code_challenge = crate::oauth::pkce_s256(&code_verifier);
    let oauth_state = crate::auth::random_token("m365_st_", 16);

    let mut authorize_url = url::Url::parse(&format!(
        "{auth_base_url}/{tenant_id}/oauth2/v2.0/authorize"
    ))
    .map_err(|e| AppError::BadRequest(format!("Invalid M365 authorize URL: {e}")))?;

    authorize_url
        .query_pairs_mut()
        .append_pair("client_id", &client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("response_mode", "query")
        .append_pair("scope", M365_OAUTH_SCOPES)
        .append_pair("state", &oauth_state)
        .append_pair("code_challenge", &code_challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("prompt", "select_account");

    let mut cfg = json!({
        "client_id": client_id,
        "tenant_id": tenant_id,
        "redirect_uri": redirect_uri,
        "folder": folder,
        "auth_base_url": auth_base_url,
        "graph_base_url": graph_base_url,
        "code_verifier": code_verifier,
        "oauth_state": oauth_state,
    });
    if let Some(ref secret) = req.client_secret {
        let trimmed = secret.trim();
        if !trimmed.is_empty() {
            cfg["client_secret"] = json!(trimmed);
        }
    }

    let connector = upsert_m365_connector_record(
        &state,
        req.connector_id,
        req.name.as_deref(),
        req.topic_slug.as_deref(),
        cfg,
        "pending_oauth",
    )
    .await?;

    Ok(Json(M365OAuthStartResponse {
        connector_id: connector.id,
        auth_url: authorize_url.to_string(),
        state: oauth_state,
        redirect_uri,
    }))
}

#[derive(Debug, serde::Deserialize)]
pub struct M365OAuthCallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
    pub error_description: Option<String>,
}

pub async fn m365_oauth_callback_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<M365OAuthCallbackQuery>,
) -> (StatusCode, Html<String>) {
    let Some(ref provided_state) = q.state.as_deref().map(str::trim).filter(|s| !s.is_empty())
    else {
        return (
            StatusCode::BAD_REQUEST,
            render_m365_oauth_callback_html(
                false,
                None,
                None,
                None,
                Some("Missing OAuth state parameter."),
            ),
        );
    };

    let candidates = match sqlx::query_as::<_, IngestionConnector>(
        r#"
        SELECT id, name, connector_type, topic_slug, config, enabled,
               last_sync_at, last_status, last_error, items_ingested,
               created_at, updated_at
        FROM ingestion_connectors
        WHERE connector_type = 'email_m365'
        "#,
    )
    .fetch_all(&state.pool)
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                render_m365_oauth_callback_html(
                    false,
                    None,
                    None,
                    None,
                    Some(&format!("Database error: {e}")),
                ),
            );
        }
    };

    let matched = candidates.into_iter().find(|c| {
        c.config
            .get("oauth_state")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|stored| crate::auth::constant_time_eq(stored, provided_state))
            .unwrap_or(false)
    });

    let Some(connector) = matched else {
        return (
            StatusCode::BAD_REQUEST,
            render_m365_oauth_callback_html(
                false,
                None,
                None,
                None,
                Some("Invalid or expired OAuth state."),
            ),
        );
    };

    if let Some(ref oauth_err) = q.error.as_deref().filter(|s| !s.trim().is_empty()) {
        let desc = q
            .error_description
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(oauth_err);
        let mut next_cfg = connector.config.clone();
        if let Some(obj) = next_cfg.as_object_mut() {
            obj.remove("oauth_state");
            obj.remove("code_verifier");
        }
        let _ = sqlx::query(
            "UPDATE ingestion_connectors SET config = $2, last_status = 'error', last_error = $3, updated_at = now() WHERE id = $1",
        )
        .bind(connector.id)
        .bind(&next_cfg)
        .bind(desc)
        .execute(&state.pool)
        .await;

        return (
            StatusCode::OK,
            render_m365_oauth_callback_html(false, Some(connector.id), None, None, Some(desc)),
        );
    }

    let Some(code) = q.code.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            render_m365_oauth_callback_html(
                false,
                Some(connector.id),
                None,
                None,
                Some("Missing authorization code."),
            ),
        );
    };

    match complete_m365_code_exchange(&state, &connector, code).await {
        Ok((account_email, account_name)) => (
            StatusCode::OK,
            render_m365_oauth_callback_html(
                true,
                Some(connector.id),
                Some(&account_email),
                Some(&account_name),
                None,
            ),
        ),
        Err(err) => {
            let msg = err.to_string();
            let mut next_cfg = connector.config.clone();
            if let Some(obj) = next_cfg.as_object_mut() {
                obj.remove("oauth_state");
                obj.remove("code_verifier");
            }
            let _ = sqlx::query(
                "UPDATE ingestion_connectors SET config = $2, last_status = 'error', last_error = $3, updated_at = now() WHERE id = $1",
            )
            .bind(connector.id)
            .bind(&next_cfg)
            .bind(&msg)
            .execute(&state.pool)
            .await;

            (
                StatusCode::BAD_GATEWAY,
                render_m365_oauth_callback_html(false, Some(connector.id), None, None, Some(&msg)),
            )
        }
    }
}

async fn complete_m365_code_exchange(
    state: &AppState,
    connector: &IngestionConnector,
    code: &str,
) -> AppResult<(String, String)> {
    let cfg = &connector.config;
    let client_id = resolve_m365_client_id(None, Some(cfg), &state.config.m365_client_id);
    let tenant_id = cfg
        .get("tenant_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_TENANT);
    let redirect_uri = cfg
        .get("redirect_uri")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("Missing redirect_uri on connector".into()))?;
    let code_verifier = cfg
        .get("code_verifier")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("Missing PKCE code_verifier on connector".into()))?;
    let auth_base = cfg
        .get("auth_base_url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_AUTH_BASE)
        .trim_end_matches('/');
    let graph_base = cfg
        .get("graph_base_url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_GRAPH_BASE)
        .trim_end_matches('/');
    validate_http_url(auth_base, "auth_base_url")?;
    validate_http_url(graph_base, "graph_base_url")?;

    let token_url = format!("{auth_base}/{tenant_id}/oauth2/v2.0/token");
    let mut form: Vec<(&str, &str)> = vec![
        ("client_id", &client_id),
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("code_verifier", code_verifier),
        ("scope", M365_OAUTH_SCOPES),
    ];
    if let Some(sec) = cfg
        .get("client_secret")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "***")
    {
        form.push(("client_secret", sec));
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

    let resp = client
        .post(&token_url)
        .form(&form)
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("M365 token exchange failed: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadGateway(format!(
            "M365 token exchange returned {status}: {body}"
        )));
    }

    let token_json: Value = resp
        .json()
        .await
        .map_err(|e| AppError::Internal(format!("Invalid M365 token JSON: {e}")))?;

    let access_token = token_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::Internal("M365 token response missing access_token".into()))?;
    let refresh_token = token_json
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let expires_in = token_json
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .unwrap_or(3600);
    let expires_at = (Utc::now() + chrono::Duration::seconds(expires_in)).to_rfc3339();

    let (account_email, account_name) = fetch_m365_profile(&client, graph_base, access_token).await?;

    let mut next_cfg = connector.config.clone();
    if let Some(obj) = next_cfg.as_object_mut() {
        obj.remove("oauth_state");
        obj.remove("code_verifier");
        obj.insert("access_token".into(), json!(access_token));
        if let Some(rt) = refresh_token {
            obj.insert("refresh_token".into(), json!(rt));
        }
        obj.insert("token_expires_at".into(), json!(expires_at));
        obj.insert("account_email".into(), json!(account_email));
        obj.insert("account_name".into(), json!(account_name));
    }

    sqlx::query(
        r#"
        UPDATE ingestion_connectors
        SET config = $2,
            last_status = 'connected',
            last_error = NULL,
            updated_at = now()
        WHERE id = $1
        "#,
    )
    .bind(connector.id)
    .bind(&next_cfg)
    .execute(&state.pool)
    .await?;

    record_and_broadcast(
        &state.pool,
        &state.ws,
        "connector_connected",
        "email_m365",
        &format!("Connected Microsoft 365 mailbox '{}'", account_email),
        json!({
            "connector_id": connector.id,
            "account_email": account_email,
            "account_name": account_name,
        }),
    )
    .await;

    Ok((account_email, account_name))
}

pub async fn m365_device_start_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<M365DeviceStartRequest>,
) -> AppResult<Json<M365DeviceStartResponse>> {
    require_auth(&state, &headers).await?;

    let existing_cfg: Option<Value> = if let Some(cid) = req.connector_id {
        sqlx::query_scalar(
            "SELECT config FROM ingestion_connectors WHERE id = $1 AND connector_type = 'email_m365'",
        )
        .bind(cid)
        .fetch_optional(&state.pool)
        .await?
    } else {
        None
    };

    let client_id = resolve_m365_client_id(
        req.client_id.as_deref(),
        existing_cfg.as_ref(),
        &state.config.m365_client_id,
    );
    let tenant_id = req
        .tenant_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_TENANT)
        .to_string();
    let auth_base_url = req
        .auth_base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_AUTH_BASE)
        .trim_end_matches('/')
        .to_string();
    validate_http_url(&auth_base_url, "auth_base_url")?;

    let graph_base_url = req
        .graph_base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_GRAPH_BASE)
        .trim_end_matches('/')
        .to_string();
    validate_http_url(&graph_base_url, "graph_base_url")?;

    let folder = req
        .folder
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Inbox")
        .to_string();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

    let dc_url = format!("{auth_base_url}/{tenant_id}/oauth2/v2.0/devicecode");
    let resp = client
        .post(&dc_url)
        .form(&[("client_id", client_id.as_str()), ("scope", M365_OAUTH_SCOPES)])
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("M365 devicecode request failed: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadRequest(format!(
            "M365 devicecode endpoint returned {status}: {body}"
        )));
    }

    let dc_json: Value = resp
        .json()
        .await
        .map_err(|e| AppError::Internal(format!("Invalid M365 devicecode JSON: {e}")))?;

    let device_code = dc_json
        .get("device_code")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::Internal("M365 response missing device_code".into()))?
        .to_string();
    let user_code = dc_json
        .get("user_code")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::Internal("M365 response missing user_code".into()))?
        .to_string();
    let verification_uri = dc_json
        .get("verification_uri")
        .or_else(|| dc_json.get("verification_url"))
        .and_then(|v| v.as_str())
        .unwrap_or("https://microsoft.com/devicelogin")
        .to_string();
    let verification_uri_complete = dc_json
        .get("verification_uri_complete")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let expires_in = dc_json
        .get("expires_in")
        .and_then(|v| v.as_u64())
        .unwrap_or(900);
    let interval = dc_json.get("interval").and_then(|v| v.as_u64()).unwrap_or(5);
    let message = dc_json
        .get("message")
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(|| {
            format!("Open {verification_uri} and enter code {user_code} to sign in.")
        });

    let cfg = json!({
        "client_id": client_id,
        "tenant_id": tenant_id,
        "folder": folder,
        "auth_base_url": auth_base_url,
        "graph_base_url": graph_base_url,
        "device_code": device_code,
    });

    let connector = upsert_m365_connector_record(
        &state,
        req.connector_id,
        req.name.as_deref(),
        req.topic_slug.as_deref(),
        cfg,
        "pending_device",
    )
    .await?;

    Ok(Json(M365DeviceStartResponse {
        connector_id: connector.id,
        user_code,
        verification_uri,
        verification_uri_complete,
        expires_in,
        interval,
        message,
    }))
}

pub async fn m365_device_poll_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<M365DevicePollRequest>,
) -> AppResult<Json<M365DevicePollResponse>> {
    require_auth(&state, &headers).await?;

    let connector = sqlx::query_as::<_, IngestionConnector>(
        r#"
        SELECT id, name, connector_type, topic_slug, config, enabled,
               last_sync_at, last_status, last_error, items_ingested,
               created_at, updated_at
        FROM ingestion_connectors
        WHERE id = $1
        "#,
    )
    .bind(req.connector_id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Connector not found".into()))?;

    if connector.connector_type != "email_m365" {
        return Err(AppError::BadRequest(
            "Connector is not an email_m365 connector".into(),
        ));
    }

    let cfg = &connector.config;
    let Some(device_code) = cfg
        .get("device_code")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    else {
        if cfg
            .get("access_token")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .is_some()
        {
            return Ok(Json(M365DevicePollResponse {
                status: "connected".into(),
                connector_id: connector.id,
                account_email: cfg
                    .get("account_email")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                account_name: cfg
                    .get("account_name")
                    .and_then(|v| v.as_str())
                    .map(String::from),
            }));
        }
        return Err(AppError::BadRequest(
            "No pending device_code flow found for this connector".into(),
        ));
    };

    let client_id = resolve_m365_client_id(None, Some(cfg), &state.config.m365_client_id);
    let tenant_id = cfg
        .get("tenant_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_TENANT);
    let auth_base = cfg
        .get("auth_base_url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_AUTH_BASE)
        .trim_end_matches('/');
    let graph_base = cfg
        .get("graph_base_url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_GRAPH_BASE)
        .trim_end_matches('/');
    validate_http_url(auth_base, "auth_base_url")?;
    validate_http_url(graph_base, "graph_base_url")?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

    let token_url = format!("{auth_base}/{tenant_id}/oauth2/v2.0/token");
    let resp = client
        .post(&token_url)
        .form(&[
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ("client_id", client_id.as_str()),
            ("device_code", device_code),
        ])
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("M365 device token poll failed: {e}")))?;

    let status = resp.status();
    let body_json: Value = resp
        .json()
        .await
        .map_err(|e| AppError::Internal(format!("Invalid M365 device poll JSON: {e}")))?;

    if !status.is_success() {
        let err_code = body_json
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown_error");
        if err_code == "authorization_pending" || err_code == "slow_down" {
            return Ok(Json(M365DevicePollResponse {
                status: "pending".into(),
                connector_id: connector.id,
                account_email: None,
                account_name: None,
            }));
        }

        let err_desc = body_json
            .get("error_description")
            .and_then(|v| v.as_str())
            .unwrap_or(err_code);

        let mut next_cfg = connector.config.clone();
        if let Some(obj) = next_cfg.as_object_mut() {
            obj.remove("device_code");
        }
        let _ = sqlx::query(
            "UPDATE ingestion_connectors SET config = $2, last_status = 'error', last_error = $3, updated_at = now() WHERE id = $1",
        )
        .bind(connector.id)
        .bind(&next_cfg)
        .bind(err_desc)
        .execute(&state.pool)
        .await;

        return Err(AppError::BadRequest(format!(
            "Microsoft 365 device authorization failed: {err_desc}"
        )));
    }

    let access_token = body_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::Internal("M365 device poll missing access_token".into()))?;
    let refresh_token = body_json
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let expires_in = body_json
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .unwrap_or(3600);
    let expires_at = (Utc::now() + chrono::Duration::seconds(expires_in)).to_rfc3339();

    let (account_email, account_name) = fetch_m365_profile(&client, graph_base, access_token).await?;

    let mut next_cfg = connector.config.clone();
    if let Some(obj) = next_cfg.as_object_mut() {
        obj.remove("device_code");
        obj.insert("access_token".into(), json!(access_token));
        if let Some(rt) = refresh_token {
            obj.insert("refresh_token".into(), json!(rt));
        }
        obj.insert("token_expires_at".into(), json!(expires_at));
        obj.insert("account_email".into(), json!(account_email));
        obj.insert("account_name".into(), json!(account_name));
    }

    sqlx::query(
        r#"
        UPDATE ingestion_connectors
        SET config = $2,
            last_status = 'connected',
            last_error = NULL,
            updated_at = now()
        WHERE id = $1
        "#,
    )
    .bind(connector.id)
    .bind(&next_cfg)
    .execute(&state.pool)
    .await?;

    record_and_broadcast(
        &state.pool,
        &state.ws,
        "connector_connected",
        "email_m365",
        &format!("Connected Microsoft 365 mailbox '{}'", account_email),
        json!({
            "connector_id": connector.id,
            "account_email": account_email,
            "account_name": account_name,
        }),
    )
    .await;

    Ok(Json(M365DevicePollResponse {
        status: "connected".into(),
        connector_id: connector.id,
        account_email: Some(account_email),
        account_name: Some(account_name),
    }))
}

async fn refresh_m365_access_token(
    client: &reqwest::Client,
    cfg: &mut Value,
    default_client_id: &str,
) -> AppResult<String> {
    let auth_base = cfg
        .get("auth_base_url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_AUTH_BASE)
        .trim_end_matches('/')
        .to_string();
    validate_http_url(&auth_base, "auth_base_url")?;

    let tenant_id = cfg
        .get("tenant_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_M365_TENANT)
        .to_string();
    let client_id = resolve_m365_client_id(None, Some(cfg), default_client_id);
    let refresh_token = cfg
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("M365 connector missing 'refresh_token'".into()))?
        .to_string();
    let client_secret = cfg
        .get("client_secret")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "***")
        .map(String::from);

    let token_url = format!("{auth_base}/{tenant_id}/oauth2/v2.0/token");
    let mut form: Vec<(&str, &str)> = vec![
        ("client_id", &client_id),
        ("grant_type", "refresh_token"),
        ("refresh_token", &refresh_token),
        ("scope", M365_OAUTH_SCOPES),
    ];
    if let Some(ref sec) = client_secret {
        form.push(("client_secret", sec));
    }

    let resp = client
        .post(&token_url)
        .form(&form)
        .send()
        .await
        .map_err(|e| AppError::Internal(format!("M365 token refresh request failed: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadGateway(format!(
            "M365 token refresh failed ({status}): {body}"
        )));
    }

    let token_json: Value = resp
        .json()
        .await
        .map_err(|e| AppError::Internal(format!("Invalid M365 refresh JSON: {e}")))?;

    let new_access = token_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::Internal("M365 refresh missing access_token".into()))?
        .to_string();
    let new_refresh = token_json
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let expires_in = token_json
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .unwrap_or(3600);
    let expires_at = (Utc::now() + chrono::Duration::seconds(expires_in)).to_rfc3339();

    if let Some(obj) = cfg.as_object_mut() {
        obj.insert("access_token".into(), json!(new_access));
        if let Some(rt) = new_refresh {
            obj.insert("refresh_token".into(), json!(rt));
        }
        obj.insert("token_expires_at".into(), json!(expires_at));
    }

    Ok(new_access)
}

fn m365_token_needs_refresh(cfg: &Value) -> bool {
    let has_access = cfg
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .is_some();
    if !has_access {
        return true;
    }
    if let Some(exp_str) = cfg.get("token_expires_at").and_then(|v| v.as_str()) {
        if let Ok(dt) = DateTime::parse_from_rfc3339(exp_str) {
            return dt.with_timezone(&Utc) <= Utc::now() + chrono::Duration::seconds(120);
        }
    }
    false
}

fn parse_m365_recipient(item: &Value) -> Option<EmailParticipant> {
    let ea = item.get("emailAddress").unwrap_or(item);
    let address = ea
        .get("address")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_ascii_lowercase();
    let name = ea
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    Some(EmailParticipant { name, address })
}

pub fn m365_graph_message_to_store_input(
    msg: &Value,
    topic: &str,
    folder: &str,
    connector_id: Option<Uuid>,
    existing_thread_id: Option<Uuid>,
) -> AppResult<(StoreTurnInput, Option<String>)> {
    let graph_id = msg
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("");
    let internet_msg_id = clean_message_id(msg.get("internetMessageId").and_then(|v| v.as_str()));
    let external_id = internet_msg_id
        .clone()
        .or_else(|| (!graph_id.is_empty()).then(|| graph_id.to_string()))
        .ok_or_else(|| AppError::BadRequest("Graph message missing id and internetMessageId".into()))?;

    let raw_subject = msg
        .get("subject")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("(No Subject)");
    let normalized_subject = normalize_email_subject(raw_subject);

    let conversation_id = msg
        .get("conversationId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let web_link = msg
        .get("webLink")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let from_vec: Vec<EmailParticipant> = msg
        .get("from")
        .and_then(parse_m365_recipient)
        .into_iter()
        .collect();
    let to_vec: Vec<EmailParticipant> = msg
        .get("toRecipients")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(parse_m365_recipient).collect())
        .unwrap_or_default();

    let (date_iso, date_bucket) =
        parse_email_date(msg.get("receivedDateTime").and_then(|v| v.as_str()));

    let body_preview = msg
        .get("bodyPreview")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");

    let body_text = if let Some(body_obj) = msg.get("body").and_then(|v| v.as_object()) {
        let ct = body_obj
            .get("contentType")
            .and_then(|v| v.as_str())
            .unwrap_or("text")
            .trim()
            .to_ascii_lowercase();
        let raw_content = body_obj
            .get("content")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let extracted = if ct == "html" {
            strip_m365_html(raw_content)
        } else {
            raw_content.trim().to_string()
        };
        if extracted.is_empty() {
            body_preview.to_string()
        } else {
            extracted
        }
    } else {
        body_preview.to_string()
    };

    let parsed = ParsedEmail {
        attachments: Vec::new(),
        message_id: external_id.clone(),
        in_reply_to: None,
        subject: raw_subject.to_string(),
        from: from_vec,
        to: to_vec,
        cc: Vec::new(),
        date_iso: date_iso.clone(),
        date_bucket,
        body_text,
    };

    let mut input = parsed_email_to_store_input(parsed, topic, connector_id, None, None);
    input.source_agent = "m365-email".to_string();
    input.thread_id = existing_thread_id;
    input.thread_title = Some(normalized_subject);
    input.tags = vec!["email".to_string(), "m365".to_string()];
    if let Some(meta_obj) = input.metadata.as_mut().and_then(|v| v.as_object_mut()) {
        meta_obj.insert("provider".into(), json!("email_m365"));
        meta_obj.insert("folder".into(), json!(folder));
        if !graph_id.is_empty() {
            meta_obj.insert("graph_message_id".into(), json!(graph_id));
        }
        if let Some(ref cid) = conversation_id {
            meta_obj.insert("conversation_id".into(), json!(cid));
        }
        if let Some(ref wl) = web_link {
            meta_obj.insert("web_link".into(), json!(wl));
        }
    }

    Ok((input, conversation_id))
}

async fn sync_m365_connector(
    state: &AppState,
    connector: &IngestionConnector,
    mut page: Option<&mut history::Page>,
) -> AppResult<(IngestResponse, Option<Value>)> {
    let mut cfg = connector.config.clone();
    let mut cfg_dirty = false;

    let graph_base = cfg
        .get("graph_base_url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(DEFAULT_M365_GRAPH_BASE)
        .trim_end_matches('/')
        .to_string();
    validate_http_url(&graph_base, "graph_base_url")?;

    let folder = cfg
        .get("folder")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Inbox")
        .to_string();
    let max_messages = cfg
        .get("max_messages")
        .and_then(|v| v.as_u64())
        .unwrap_or(50)
        .clamp(1, 200);

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

    let has_refresh = cfg
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .is_some();

    let mut refreshed_this_run = false;
    let mut access_token = if m365_token_needs_refresh(&cfg) && has_refresh {
        let tok =
            refresh_m365_access_token(&client, &mut cfg, &state.config.m365_client_id).await?;
        if let Some(p) = page.as_deref_mut() {
            p.save_credentials(state, connector, &cfg).await?;
        }
        cfg_dirty = true;
        refreshed_this_run = true;
        tok
    } else {
        cfg.get("access_token")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .ok_or_else(|| {
                AppError::BadRequest(
                    "Microsoft 365 connector is not authorized yet (missing access_token / refresh_token)".into(),
                )
            })?
    };

    let keep_files = files::enabled(&cfg);
    let mut request = mail_history::GraphPage::start(
        &graph_base,
        &folder,
        cfg["account_email"].as_str().unwrap_or(""),
        keep_files,
        max_messages as usize,
        page.as_deref(),
    )?;

    let mut resp = request.fetch(&client, &access_token).await?;

    if resp.status() == reqwest::StatusCode::UNAUTHORIZED && has_refresh && !refreshed_this_run {
        access_token =
            refresh_m365_access_token(&client, &mut cfg, &state.config.m365_client_id).await?;
        if let Some(p) = page.as_deref_mut() {
            p.save_credentials(state, connector, &cfg).await?;
        }
        cfg_dirty = true;
        resp = request.fetch(&client, &access_token).await?;
    }

    // Durable jobs already saved rotated credentials with a conditional write.
    if cfg_dirty && page.is_none() {
        let _ = sqlx::query(
            "UPDATE ingestion_connectors SET config = $2, updated_at = now() WHERE id = $1",
        )
        .bind(connector.id)
        .bind(&cfg)
        .execute(&state.pool)
        .await;
    }

    let mut raw_messages = request.response(resp, page.as_deref_mut()).await?;
    let mut items_processed = 0usize;
    let mut memories_created = 0usize;
    let mut memories_skipped = 0usize;
    let mut nodes_created = 0usize;
    let mut edges_created = 0usize;
    let mut memory_ids = Vec::new();
    let mut conv_thread_cache: std::collections::HashMap<String, Uuid> =
        std::collections::HashMap::new();

    for msg in &mut raw_messages {
        let conv_id_opt = msg
            .get("conversationId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);

        let existing_tid = if let Some(ref cid) = conv_id_opt {
            if let Some(&cached) = conv_thread_cache.get(cid) {
                Some(cached)
            } else {
                let db_tid: Option<Uuid> = sqlx::query_scalar(
                    "SELECT t.id FROM threads t
                     WHERE NOT t.is_private AND t.metadata->>'m365_conversation_id' = $1
                       AND EXISTS (SELECT 1 FROM memories m WHERE m.thread_id=t.id
                                   AND m.source_connector_id=$2 AND NOT m.is_private
                                   AND m.metadata->>'conversation_id'=$1)
                     ORDER BY t.updated_at DESC LIMIT 1",
                )
                .bind(cid)
                .bind(connector.id)
                .fetch_optional(&state.pool)
                .await?;
                if let Some(tid) = db_tid {
                    conv_thread_cache.insert(cid.clone(), tid);
                }
                db_tid
            }
        } else {
            None
        };

        let (mut input, conv_id) = m365_graph_message_to_store_input(
            msg,
            &connector.topic_slug,
            &folder,
            Some(connector.id),
            // Without an explicit ID the generic store can reuse a different
            // account's thread by subject, topic and date alone.
            Some(existing_tid.unwrap_or_else(Uuid::new_v4)),
        )?;
        if keep_files {
            input.attachments = files::graph_attachments(&graph_base, &access_token, msg).await?;
        }
        items_processed += 1;
        let res = store_turn(state, input).await?;

        // A global Message-ID duplicate can belong to another mailbox.
        if let Some(cid) = mail_history::new_conversation(conv_id, res.skipped) {
            conv_thread_cache.insert(cid.clone(), res.thread_id);
            if existing_tid.is_none() {
                let _ = sqlx::query(
                    "UPDATE threads SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('m365_conversation_id', $2::text) WHERE id = $1",
                )
                .bind(res.thread_id)
                .bind(&cid)
                .execute(&state.pool)
                .await;
            }
        }

        if res.skipped {
            memories_skipped += 1;
        } else {
            memories_created += res.memory_ids.len();
            nodes_created += res.graph_nodes_upserted;
            edges_created += res.graph_edges_upserted;
            memory_ids.extend(res.memory_ids);
        }
    }

    Ok((
        IngestResponse {
            items_processed,
            memories_created,
            memories_skipped,
            nodes_created,
            edges_created,
            memory_ids,
        },
        cfg_dirty.then_some(cfg),
    ))
}

// =============================================================================
// MBOX Connector Sync
// =============================================================================

mod page_mail;
mod page_source;

async fn sync_mbox_connector(
    state: &AppState,
    connector: &IngestionConnector,
    mut page: Option<&mut history::Page>,
) -> AppResult<IngestResponse> {
    let cfg = &connector.config;
    if let Some(job) = page.as_deref_mut() {
        let parsed = page_mail::read(cfg, job).await?;
        return ingest_parsed_emails(
            state, parsed, &connector.topic_slug, Some(connector.id), None, None,
        ).await;
    }

    let inline_content = cfg
        .get("content")
        .or_else(|| cfg.get("mbox"))
        .or_else(|| cfg.get("eml"))
        .and_then(|v| v.as_str())
        .map(|s| s.as_bytes().to_vec());

    let file_content = if inline_content.is_none() {
        if let Some(path) = cfg
            .get("path")
            .or_else(|| cfg.get("file_path"))
            .or_else(|| cfg.get("mbox_path"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(tokio::fs::read(path).await.map_err(|e| {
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

    let parsed = parse_mail_payload(
        messages.unwrap_or_default(),
        file_content.as_deref(),
        &format.unwrap_or_default().trim().to_ascii_lowercase(),
        files::enabled(cfg),
    )?;
    if parsed.is_empty() {
        return Err(AppError::BadRequest("No messages in mail archive.".into()));
    }
    ingest_parsed_emails(state, parsed, &connector.topic_slug, Some(connector.id), None, None).await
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

pub const DEFAULT_PLAUD_MCP_URL: &str = "https://mcp.plaud.ai/mcp";

fn is_generic_speaker_label(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.is_empty() || lower == "unknown" || lower == "speaker" || lower == "narrator" {
        return true;
    }
    if let Some(rest) = lower.strip_prefix("speaker") {
        let suffix = rest.trim().trim_start_matches(['_', '-', '#']).trim();
        if suffix.is_empty()
            || suffix.chars().all(|c| c.is_ascii_digit())
            || (suffix.len() == 1 && suffix.chars().all(|c| c.is_ascii_alphabetic()))
        {
            return true;
        }
    }
    false
}

pub fn extract_markdown_section_bullets(md: &str, headings: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_section = false;
    let mut section_level = 0usize;

    for line in md.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('#') {
            let hashes = trimmed.chars().take_while(|&c| c == '#').count();
            let title = trimmed[hashes..]
                .trim()
                .trim_end_matches(':')
                .to_ascii_lowercase();
            if headings.iter().any(|h| title == *h || title.contains(h)) {
                in_section = true;
                section_level = hashes;
                continue;
            } else if in_section && hashes <= section_level {
                in_section = false;
            }
        }

        if in_section {
            let bullet = trimmed
                .strip_prefix("- [ ] ")
                .or_else(|| trimmed.strip_prefix("* [ ] "))
                .or_else(|| trimmed.strip_prefix("- [x] "))
                .or_else(|| trimmed.strip_prefix("* [x] "))
                .or_else(|| trimmed.strip_prefix("- "))
                .or_else(|| trimmed.strip_prefix("* "))
                .or_else(|| trimmed.strip_prefix("• "));
            if let Some(item) = bullet.map(str::trim).filter(|s| !s.is_empty()) {
                if !out.iter().any(|existing| existing == item) {
                    out.push(item.to_string());
                }
            }
        }
    }

    out
}

pub fn extract_markdown_action_items(md: &str) -> Vec<String> {
    let mut items = extract_markdown_section_bullets(
        md,
        &[
            "action items",
            "action item",
            "next steps",
            "to-do",
            "todo",
            "tasks",
            "follow-ups",
            "follow ups",
        ],
    );

    // Also capture explicit unchecked Markdown task checkboxes anywhere in the note
    for line in md.lines() {
        let trimmed = line.trim();
        if let Some(task) = trimmed
            .strip_prefix("- [ ] ")
            .or_else(|| trimmed.strip_prefix("* [ ] "))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !items.iter().any(|existing| existing == task) {
                items.push(task.to_string());
            }
        }
    }
    items
}

fn format_epoch_ms_rfc3339(ms: i64) -> Option<String> {
    if ms <= 0 {
        return None;
    }
    DateTime::<Utc>::from_timestamp_millis(ms).map(|dt| dt.to_rfc3339())
}

pub fn format_plaud_utterance_array(arr: &[Value]) -> (String, Vec<String>) {
    let mut lines = Vec::with_capacity(arr.len());
    let mut named_speakers = Vec::new();
    for seg in arr {
        if let Some(s) = seg.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            lines.push(s.to_string());
            continue;
        }
        let spk = seg
            .get("speaker")
            .or_else(|| seg.get("speaker_name"))
            .or_else(|| seg.get("original_speaker"))
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let txt = seg
            .get("text")
            .or_else(|| seg.get("content"))
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(text_body) = txt else {
            continue;
        };
        if let Some(speaker_label) = spk {
            if !is_generic_speaker_label(speaker_label)
                && !named_speakers.iter().any(|existing| existing == speaker_label)
            {
                named_speakers.push(speaker_label.to_string());
            }
            lines.push(format!("{speaker_label}: {text_body}"));
        } else {
            lines.push(text_body.to_string());
        }
    }
    (lines.join("\n"), named_speakers)
}

pub fn normalize_plaud_recording(val: &Value) -> AppResult<NormalizedPlaudRecording> {
    let obj = val
        .as_object()
        .ok_or_else(|| AppError::BadRequest("Plaud recording entry must be a JSON object".into()))?;

    let title = obj
        .get("title")
        .or_else(|| obj.get("name"))
        .or_else(|| obj.get("filename"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Plaud Recording")
        .to_string();

    let mut inferred_speakers = Vec::new();
    let transcript = obj
        .get("transcript")
        .or_else(|| obj.get("content"))
        .or_else(|| obj.get("text"))
        .and_then(|v| {
            if let Some(s) = v.as_str() {
                let trimmed = s.trim();
                if trimmed.starts_with('[') {
                    if let Ok(parsed_arr) = serde_json::from_str::<Vec<Value>>(trimmed) {
                        let (formatted, spks) = format_plaud_utterance_array(&parsed_arr);
                        if !formatted.is_empty() {
                            inferred_speakers = spks;
                            return Some(formatted);
                        }
                    }
                }
                Some(s.to_string())
            } else if let Some(arr) = v.as_array() {
                let (formatted, spks) = format_plaud_utterance_array(arr);
                inferred_speakers = spks;
                Some(formatted)
            } else {
                None
            }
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

    let mut highlights = extract_string_list(obj.get("highlights"));
    if highlights.is_empty() && !summary.is_empty() {
        highlights = extract_markdown_section_bullets(
            &summary,
            &["highlights", "key points", "key takeaways"],
        );
    }

    let mut action_items = extract_string_list(obj.get("action_items"));
    if action_items.is_empty() && !summary.is_empty() {
        action_items = extract_markdown_action_items(&summary);
    }

    let mut speakers = extract_string_list(obj.get("speakers"));
    if speakers.is_empty() {
        speakers = inferred_speakers;
    }

    if transcript.is_empty() && summary.is_empty() && highlights.is_empty() {
        return Err(AppError::BadRequest(
            "Plaud recording missing transcript, summary, and highlights".into(),
        ));
    }

    let duration_seconds = obj
        .get("duration_seconds")
        .and_then(|v| v.as_u64())
        .or_else(|| {
            obj.get("duration_ms")
                .or_else(|| obj.get("duration"))
                .and_then(|v| v.as_u64())
                .map(|ms| ms / 1000)
        });

    let recorded_at = obj
        .get("recorded_at")
        .or_else(|| obj.get("start_at"))
        .or_else(|| obj.get("created_at"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            obj.get("start_at_ms")
                .or_else(|| obj.get("created_at_ms"))
                .and_then(|v| v.as_i64())
                .and_then(format_epoch_ms_rfc3339)
        });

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
        .or_else(|| obj.get("presigned_url"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let external_id = obj
        .get("recording_id")
        .or_else(|| obj.get("file_id"))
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
        "recording_id": obj
            .get("recording_id")
            .or_else(|| obj.get("file_id"))
            .or_else(|| obj.get("id")),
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
        attachments: Vec::new(),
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

async fn ingest_plaud_inner(state: &AppState, req: IngestPlaudRequest, retain: bool) -> AppResult<IngestResponse> {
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

    for mut raw in raw_recordings {
        items_processed += 1;
        let attachments = files::take_files(&mut raw, retain)?;
        let rec = normalize_plaud_recording(&raw)?;
        let mut input = plaud_to_store_input(
            &rec,
            &topic,
            req.connector_id,
            req.project_id,
            req.workspace_id,
        );
        input.attachments = attachments;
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
// Plaud MCP OAuth 2.1 (RFC 9728 / RFC 8414 / RFC 7591 DCR + PKCE) & MCP Protocol Sync
// =============================================================================

pub fn strip_plaud_untrusted_wrapper(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(first_idx) = trimmed.find("<untrusted-user-data-") {
        let after_prefix = &trimmed[first_idx + "<untrusted-user-data-".len()..];
        let suffix_len = after_prefix
            .find(|c: char| c.is_whitespace() || c == '>')
            .unwrap_or(0);
        if suffix_len > 0 {
            let tag_name = format!("untrusted-user-data-{}", &after_prefix[..suffix_len]);
            let close_tag = format!("</{tag_name}>");
            if let Some(close_idx) = trimmed.rfind(&close_tag) {
                let open_prefix = format!("<{tag_name}");
                if let Some(last_open_idx) = trimmed[..close_idx].rfind(&open_prefix) {
                    if let Some(gt_rel) = trimmed[last_open_idx..close_idx].find('>') {
                        let body_start = last_open_idx + gt_rel + 1;
                        return trimmed[body_start..close_idx].trim().to_string();
                    }
                }
            }
        }
    }
    trimmed.to_string()
}

#[derive(Debug, Clone)]
pub struct PlaudMcpToolError {
    pub code: String,
    pub message: String,
    pub alternative_tool: Option<String>,
}

impl std::fmt::Display for PlaudMcpToolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.code.is_empty() {
            write!(f, "{}", self.message)
        } else {
            write!(f, "{}: {}", self.code, self.message)
        }
    }
}

pub fn unwrap_plaud_mcp_tool_result(tool_res: &Value) -> Result<Value, PlaudMcpToolError> {
    let is_error = tool_res
        .get("isError")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if let Some(sc) = tool_res.get("structuredContent").filter(|v| !v.is_null()) {
        if let Some(err_obj) = sc.get("error").and_then(|e| e.as_object()) {
            let code = err_obj
                .get("code")
                .and_then(|v| v.as_str())
                .unwrap_or("TOOL_ERROR")
                .to_string();
            let message = err_obj
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("Plaud MCP tool returned an error")
                .to_string();
            let alternative_tool = err_obj
                .get("alternative_tool")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            return Err(PlaudMcpToolError {
                code,
                message,
                alternative_tool,
            });
        }
        if !is_error {
            return Ok(sc.clone());
        }
    }

    let raw_text = tool_res
        .get("content")
        .and_then(|c| c.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|part| part.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();

    let cleaned = strip_plaud_untrusted_wrapper(&raw_text);
    if is_error {
        if let Ok(parsed_err) = serde_json::from_str::<Value>(&cleaned) {
            if let Some(err_obj) = parsed_err.get("error").and_then(|e| e.as_object()) {
                return Err(PlaudMcpToolError {
                    code: err_obj
                        .get("code")
                        .and_then(|v| v.as_str())
                        .unwrap_or("TOOL_ERROR")
                        .to_string(),
                    message: err_obj
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&cleaned)
                        .to_string(),
                    alternative_tool: err_obj
                        .get("alternative_tool")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from),
                });
            }
        }
        return Err(PlaudMcpToolError {
            code: "TOOL_ERROR".to_string(),
            message: if cleaned.is_empty() {
                "Plaud MCP tool call failed".to_string()
            } else {
                cleaned
            },
            alternative_tool: None,
        });
    }

    if cleaned.is_empty() {
        return Ok(Value::Null);
    }
    if let Ok(parsed) = serde_json::from_str::<Value>(&cleaned) {
        return Ok(parsed);
    }
    Ok(Value::String(cleaned))
}

#[derive(Debug)]
enum PlaudMcpCallError {
    RateLimited(u64),
    Unauthorized(String),
    Tool(PlaudMcpToolError),
    Transport(AppError),
}

impl PlaudMcpCallError {
    fn into_app_error(self) -> AppError {
        match self {
            PlaudMcpCallError::Unauthorized(msg) => AppError::BadGateway(format!(
                "Plaud MCP authorization expired or was rejected ({msg}). Click Re-authenticate on your Plaud connector to sign in again."
            )),
            PlaudMcpCallError::Tool(te) => AppError::BadGateway(format!("Plaud MCP tool error: {te}")),
            PlaudMcpCallError::RateLimited(_) => AppError::BadGateway("Plaud MCP rate limit (429).".into()),
            PlaudMcpCallError::Transport(ae) => ae,
        }
    }
}

impl From<AppError> for PlaudMcpCallError {
    fn from(error: AppError) -> Self {
        Self::Transport(error)
    }
}

// Preview sync has historically treated optional fields as best effort.
// A resumable job cannot commit a partially assembled recording. Propagate
// transport / provider errors so the worker retries the same durable page.
fn plaud_detail<T>(
    result: Result<T, PlaudMcpCallError>,
    durable: bool,
) -> Result<Option<T>, PlaudMcpCallError> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(err) if durable => Err(err),
        Err(_) => Ok(None),
    }
}

fn plaud_page_error() -> PlaudMcpCallError {
    AppError::BadGateway("Plaud returned an incomplete or non-advancing content page.".into()).into()
}

mod plaud_rate;

async fn post_plaud_mcp_rpc(
    client: &reqwest::Client,
    mcp_url: &str,
    bearer_token: Option<&str>,
    session_id: &mut Option<String>,
    payload: Value,
    job: Option<&mut history::Page>,
) -> Result<Option<Value>, PlaudMcpCallError> {
    let Some(page) = job else {
        return post_plaud_mcp_rpc_once(client, mcp_url, bearer_token, session_id, &payload, None).await;
    };
    // Keep the partially assembled page and retry just this read with the
    // same session, RPC id and arguments. Defer long delays to the worker.
    let pace = plaud_rate::Pace::new(mcp_url);
    let mut retries = 0;
    loop {
        if let Err(wait) = pace.acquire().await {
            page.retry_secs = page.retry_secs.max(wait);
            return Err(PlaudMcpCallError::RateLimited(wait));
        }
        match post_plaud_mcp_rpc_once(client, mcp_url, bearer_token, session_id, &payload, Some(page)).await {
            Err(PlaudMcpCallError::RateLimited(hint)) => {
                let wait = pace.throttle(retries, hint);
                if retries >= 3 || wait > 120 {
                    page.retry_secs = page.retry_secs.max(wait);
                    return Err(PlaudMcpCallError::RateLimited(wait));
                }
                retries += 1;
            }
            result => return result,
        }
    }
}

async fn post_plaud_mcp_rpc_once(
    client: &reqwest::Client,
    mcp_url: &str,
    bearer_token: Option<&str>,
    session_id: &mut Option<String>,
    payload: &Value,
    mut job: Option<&mut history::Page>,
) -> Result<Option<Value>, PlaudMcpCallError> {
    let mut req = client
        .post(mcp_url)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .json(&payload);

    if let Some(tok) = bearer_token.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.bearer_auth(tok);
    }
    if let Some(ref sid) = session_id {
        req = req.header("mcp-session-id", sid.as_str());
    }

    if job.is_some() {
        req = req.timeout(std::time::Duration::from_secs(45));
    }
    let resp = req.send().await.map_err(|_| {
        PlaudMcpCallError::Transport(AppError::BadGateway("Plaud MCP request failed.".into()))
    })?;

    let mut hint = 0;
    if let Some(page) = job.as_deref_mut() {
        let previous = page.retry_secs;
        page.retry_after(&resp);
        hint = page.retry_secs;
        page.retry_secs = previous;
        if resp.status() == reqwest::StatusCode::TOO_MANY_REQUESTS
            || (resp.status().is_server_error() && hint > 0)
        {
            return Err(PlaudMcpCallError::RateLimited(hint));
        }
        if !resp.status().is_success() {
            page.retry_secs = page.retry_secs.max(hint);
            if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
                return Err(PlaudMcpCallError::Unauthorized("HTTP 401".into()));
            }
            return Err(PlaudMcpCallError::Transport(AppError::BadGateway(format!(
                "Plaud MCP returned HTTP {}", resp.status()
            ))));
        }
    }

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
    let body = resp.text().await.map_err(|_| {
        PlaudMcpCallError::Transport(AppError::BadGateway("Plaud MCP response was interrupted.".into()))
    })?;

    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(PlaudMcpCallError::Unauthorized(if body.trim().is_empty() {
            "HTTP 401 Unauthorized".to_string()
        } else {
            body
        }));
    }
    if !status.is_success() {
        return Err(PlaudMcpCallError::Transport(AppError::BadGateway(format!(
            "Plaud MCP server {mcp_url} returned HTTP {status}: {body}"
        ))));
    }
    if status == reqwest::StatusCode::ACCEPTED || body.trim().is_empty() {
        return Ok(None);
    }

    let rpc_val = parse_mcp_jsonrpc_body(&content_type, &body).map_err(PlaudMcpCallError::Transport)?;
    if job.is_some() {
        if let Some(secs) = plaud_rate::retry_delay(&rpc_val) {
            return Err(PlaudMcpCallError::RateLimited(hint.max(secs)));
        }
    }
    if let Some(err_obj) = rpc_val.get("error").filter(|e| !e.is_null()) {
        let msg = err_obj
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("Unknown MCP JSON-RPC error");
        if job.is_some() {
            if plaud_rate::missing_content(payload["params"]["name"].as_str().unwrap_or(""), "", msg) {
                return Ok(None);
            }
            return Err(AppError::BadGateway("Plaud MCP JSON-RPC error.".into()).into());
        }
        return Err(PlaudMcpCallError::Transport(AppError::BadGateway(format!(
            "Plaud MCP JSON-RPC error: {msg}"
        ))));
    }

    Ok(rpc_val.get("result").cloned().or(Some(rpc_val)))
}

async fn call_plaud_mcp_tool(
    client: &reqwest::Client,
    mcp_url: &str,
    bearer_token: Option<&str>,
    session_id: &mut Option<String>,
    rpc_id: &mut i64,
    tool_name: &str,
    arguments: Value,
    mut job: Option<&mut history::Page>,
) -> Result<Value, PlaudMcpCallError> {
    let cur_id = *rpc_id;
    *rpc_id += 1;
    let res_opt = post_plaud_mcp_rpc(
        client,
        mcp_url,
        bearer_token,
        session_id,
        json!({
            "jsonrpc": "2.0",
            "id": cur_id,
            "method": "tools/call",
            "params": {
                "name": tool_name,
                "arguments": arguments
            }
        }),
        job.as_deref_mut(),
    )
    .await?;

    plaud_result(tool_name, res_opt, job.is_some())
}

fn plaud_result(
    tool: &str,
    response: Option<Value>,
    durable: bool,
) -> Result<Value, PlaudMcpCallError> {
    let listing = matches!(tool, "list_recordings" | "list_files");
    let Some(result) = response else {
        if durable && listing {
            return Err(plaud_page_error());
        }
        return Ok(Value::Null);
    };
    match unwrap_plaud_mcp_tool_result(&result) {
        // An unfinished recording is an expected source state. The final
        // readiness check counts it as deferred if no other content is ready.
        Err(err) if durable && !listing && matches!(err.code.to_ascii_uppercase().as_str(),
            "NOT_READY" | "CONTENT_NOT_READY" | "TRANSCRIPT_NOT_READY" | "NOT_TRANSCRIBED"
            | "TRANSCRIBING" | "PROCESSING" | "PENDING" | "NO_CONTENT" | "EMPTY_CONTENT"
        ) => Ok(Value::Null),
        Err(err) if durable && plaud_rate::missing_content(tool, &err.code, &err.message) => Ok(Value::Null),
        Err(err) => Err(PlaudMcpCallError::Tool(err)),
        Ok(data) => Ok(data),
    }
}

fn render_plaud_oauth_callback_html(
    ok: bool,
    connector_id: Option<Uuid>,
    account_email: Option<&str>,
    account_name: Option<&str>,
    error_message: Option<&str>,
) -> Html<String> {
    let payload = if ok {
        json!({
            "type": "brain_plaud_oauth_complete",
            "ok": true,
            "connector_id": connector_id,
            "account_email": account_email,
            "account_name": account_name,
        })
    } else {
        json!({
            "type": "brain_plaud_oauth_complete",
            "ok": false,
            "connector_id": connector_id,
            "error": error_message.unwrap_or("Authorization failed"),
        })
    };
    let safe_json = serde_json::to_string(&payload)
        .unwrap_or_else(|_| "{\"type\":\"brain_plaud_oauth_complete\",\"ok\":false}".into())
        .replace('<', "\\u003c");

    let (badge_color, heading, detail) = if ok {
        let acct = account_email.unwrap_or("Plaud Account");
        (
            "#10b981",
            "Connected — you can close this window",
            format!(
                "Plaud account <strong>{}</strong> is now linked to Brain over MCP.",
                html_escape_m365(acct)
            ),
        )
    } else {
        (
            "#ef4444",
            "Plaud MCP authorization did not complete",
            html_escape_m365(error_message.unwrap_or("Authorization failed or was cancelled.")),
        )
    };

    let html = format!(
        r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Brain — Plaud MCP</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif;">
  <div style="width:100%;max-width:440px;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;padding:28px;box-shadow:0 10px 30px rgba(15,23,42,0.08);text-align:center;">
    <div style="display:inline-block;width:12px;height:12px;border-radius:9999px;background:{badge_color};margin-bottom:10px;"></div>
    <div style="font-size:12px;letter-spacing:0.06em;text-transform:uppercase;color:#a21caf;font-weight:600;">Brain Plaud MCP Connector</div>
    <h1 style="margin:8px 0 10px;font-size:19px;font-weight:600;color:#0f172a;">{heading}</h1>
    <p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#475569;">{detail}</p>
    <button onclick="window.close()" style="padding:9px 18px;background:#9333ea;color:#ffffff;font-weight:600;border:none;border-radius:8px;cursor:pointer;font-size:14px;">
      Close Window
    </button>
  </div>
  <script>
    (function() {{
      var msg = {safe_json};
      try {{
        if (window.opener && typeof window.opener.postMessage === "function") {{
          window.opener.postMessage(msg, "*");
        }}
      }} catch (_) {{}}
    }})();
  </script>
</body>
</html>"#
    );

    Html(html)
}

async fn discover_mcp_oauth_endpoints(
    client: &reqwest::Client,
    mcp_url: &str,
    auth_override: Option<&str>,
    token_override: Option<&str>,
    reg_override: Option<&str>,
) -> AppResult<(String, String, Option<String>)> {
    let parsed_mcp = validate_http_url(mcp_url, "mcp_url")?;
    let origin = parsed_mcp.origin().ascii_serialization();
    if origin == "null" {
        return Err(AppError::BadRequest(format!(
            "Invalid mcp_url '{mcp_url}': missing HTTP origin"
        )));
    }

    let explicit_auth = auth_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let explicit_token = token_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let explicit_reg = reg_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let (Some(a), Some(t)) = (explicit_auth.as_ref(), explicit_token.as_ref()) {
        validate_http_url(a, "auth_base_url")?;
        validate_http_url(t, "token_url")?;
        if let Some(ref r) = explicit_reg {
            validate_http_url(r, "registration_url")?;
        }
        return Ok((a.clone(), t.clone(), explicit_reg));
    }

    // RFC 9728 Protected Resource Metadata -> Authorization Server origin
    let mut auth_server_base = origin.clone();
    let prm_url = format!("{}/.well-known/oauth-protected-resource", origin.trim_end_matches('/'));
    if let Ok(resp) = client.get(&prm_url).send().await {
        if resp.status().is_success() {
            if let Ok(prm_json) = resp.json::<Value>().await {
                if let Some(as_url) = prm_json
                    .get("authorization_servers")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| arr.first())
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if validate_http_url(as_url, "authorization_server").is_ok() {
                        auth_server_base = as_url.trim_end_matches('/').to_string();
                    }
                }
            }
        }
    }

    // RFC 8414 Authorization Server Metadata
    let mut discovered_auth: Option<String> = None;
    let mut discovered_token: Option<String> = None;
    let mut discovered_reg: Option<String> = None;
    let asm_url = format!(
        "{}/.well-known/oauth-authorization-server",
        auth_server_base.trim_end_matches('/')
    );
    if let Ok(resp) = client.get(&asm_url).send().await {
        if resp.status().is_success() {
            if let Ok(asm_json) = resp.json::<Value>().await {
                discovered_auth = asm_json
                    .get("authorization_endpoint")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                discovered_token = asm_json
                    .get("token_endpoint")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                discovered_reg = asm_json
                    .get("registration_endpoint")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
            }
        }
    }

    let base_trimmed = auth_server_base.trim_end_matches('/');
    let final_auth = explicit_auth
        .or(discovered_auth)
        .unwrap_or_else(|| format!("{base_trimmed}/authorize"));
    let final_token = explicit_token
        .or(discovered_token)
        .unwrap_or_else(|| format!("{base_trimmed}/token"));
    let final_reg = explicit_reg
        .or(discovered_reg)
        .or_else(|| Some(format!("{base_trimmed}/register")));

    validate_http_url(&final_auth, "auth_base_url")?;
    validate_http_url(&final_token, "token_url")?;
    if let Some(ref r) = final_reg {
        validate_http_url(r, "registration_url")?;
    }

    Ok((final_auth, final_token, final_reg))
}

async fn register_plaud_mcp_oauth_client(
    client: &reqwest::Client,
    registration_url: &str,
    redirect_uri: &str,
) -> AppResult<(String, Option<String>)> {
    validate_http_url(registration_url, "registration_url")?;
    let resp = client
        .post(registration_url)
        .json(&json!({
            "client_name": "Brain Neural Workbench",
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none"
        }))
        .send()
        .await
        .map_err(|e| {
            AppError::BadGateway(format!(
                "Plaud MCP Dynamic Client Registration failed ({registration_url}): {e}"
            ))
        })?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadGateway(format!(
            "Plaud MCP Dynamic Client Registration returned {status}: {body}"
        )));
    }

    let reg_json: Value = resp.json().await.map_err(|e| {
        AppError::BadGateway(format!(
            "Invalid JSON from Plaud MCP Dynamic Client Registration: {e}"
        ))
    })?;

    let client_id = reg_json
        .get("client_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadGateway(
                "Plaud MCP Dynamic Client Registration response missing client_id".into(),
            )
        })?
        .to_string();

    let client_secret = reg_json
        .get("client_secret")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    Ok((client_id, client_secret))
}

async fn upsert_plaud_connector_record(
    state: &AppState,
    connector_id: Option<Uuid>,
    name: Option<&str>,
    topic_slug: Option<&str>,
    patch_cfg: Value,
    status: &str,
) -> AppResult<IngestionConnector> {
    if let Some(cid) = connector_id {
        let existing = sqlx::query_as::<_, IngestionConnector>(
            r#"
            SELECT id, name, connector_type, topic_slug, config, enabled,
                   last_sync_at, last_status, last_error, items_ingested,
                   created_at, updated_at
            FROM ingestion_connectors
            WHERE id = $1
            "#,
        )
        .bind(cid)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Connector not found".into()))?;

        if existing.connector_type != "plaud" {
            return Err(AppError::BadRequest(format!(
                "Connector {} has type '{}', expected 'plaud'",
                cid, existing.connector_type
            )));
        }

        let next_name = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&existing.name)
            .to_string();
        let next_topic = topic_slug
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&existing.topic_slug)
            .to_string();

        let mut base_cfg = existing.config.clone();
        if let Some(obj) = base_cfg.as_object_mut() {
            // Migrate legacy REST placeholder URL away when connecting over MCP
            obj.remove("api_url");
        }
        let merged_cfg = merge_config_preserving_secrets(&base_cfg, &patch_cfg);
        validate_connector_config("plaud", &merged_cfg)?;

        let updated = sqlx::query_as::<_, IngestionConnector>(
            r#"
            UPDATE ingestion_connectors
            SET name = $2,
                topic_slug = $3,
                config = $4,
                last_status = $5,
                last_error = NULL,
                updated_at = now()
            WHERE id = $1
            RETURNING id, name, connector_type, topic_slug, config, enabled,
                      last_sync_at, last_status, last_error, items_ingested,
                      created_at, updated_at
            "#,
        )
        .bind(cid)
        .bind(&next_name)
        .bind(&next_topic)
        .bind(&merged_cfg)
        .bind(status)
        .fetch_one(&state.pool)
        .await?;

        Ok(updated)
    } else {
        let final_name = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Plaud Voice Notes")
            .to_string();
        let final_topic = topic_slug
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("plaud-notes")
            .to_string();
        validate_connector_config("plaud", &patch_cfg)?;

        let created = sqlx::query_as::<_, IngestionConnector>(
            r#"
            INSERT INTO ingestion_connectors (name, connector_type, topic_slug, config, enabled, last_status)
            VALUES ($1, 'plaud', $2, $3, true, $4)
            RETURNING id, name, connector_type, topic_slug, config, enabled,
                      last_sync_at, last_status, last_error, items_ingested,
                      created_at, updated_at
            "#,
        )
        .bind(&final_name)
        .bind(&final_topic)
        .bind(&patch_cfg)
        .bind(status)
        .fetch_one(&state.pool)
        .await?;

        Ok(created)
    }
}

pub async fn plaud_oauth_start_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PlaudOAuthStartRequest>,
) -> AppResult<Json<PlaudOAuthStartResponse>> {
    require_admin(&state, &headers).await?;

    let existing_connector = if let Some(cid) = req.connector_id {
        let row = sqlx::query_as::<_, IngestionConnector>(
            r#"
            SELECT id, name, connector_type, topic_slug, config, enabled,
                   last_sync_at, last_status, last_error, items_ingested,
                   created_at, updated_at
            FROM ingestion_connectors
            WHERE id = $1
            "#,
        )
        .bind(cid)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Connector not found".into()))?;
        if row.connector_type != "plaud" {
            return Err(AppError::BadRequest(format!(
                "Connector {} has type '{}', expected 'plaud'",
                cid, row.connector_type
            )));
        }
        Some(row)
    } else {
        None
    };
    let existing_cfg = existing_connector.as_ref().map(|c| &c.config);

    let mcp_url = req
        .mcp_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            existing_cfg
                .and_then(|c| c.get("mcp_url"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(DEFAULT_PLAUD_MCP_URL)
        .to_string();
    validate_http_url(&mcp_url, "mcp_url")?;

    let redirect_uri = req
        .redirect_uri
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            format!(
                "{}/api/connectors/plaud/oauth/callback",
                state.config.public_url.trim_end_matches('/')
            )
        });
    validate_http_url(&redirect_uri, "redirect_uri")?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

    let auth_override = req.auth_base_url.as_deref().or_else(|| {
        existing_cfg
            .and_then(|c| c.get("auth_base_url"))
            .and_then(|v| v.as_str())
    });
    let token_override = req.token_url.as_deref().or_else(|| {
        existing_cfg
            .and_then(|c| c.get("token_url"))
            .and_then(|v| v.as_str())
    });
    let reg_override = req.registration_url.as_deref().or_else(|| {
        existing_cfg
            .and_then(|c| c.get("registration_url"))
            .and_then(|v| v.as_str())
    });

    let (auth_base_url, token_url, registration_url) = discover_mcp_oauth_endpoints(
        &client,
        &mcp_url,
        auth_override,
        token_override,
        reg_override,
    )
    .await?;

    let explicit_secret = req
        .client_secret
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "***")
        .map(String::from);

    // Use explicit client_id if supplied; otherwise perform RFC 7591 Dynamic Client Registration
    // bound to the exact redirect_uri host (as required by Plaud MCP v2 signed DCR client IDs).
    let (client_id, client_secret) = if let Some(cid_str) = req
        .client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        (cid_str.to_string(), explicit_secret)
    } else if let Some(ref reg_url) = registration_url {
        let (dcr_id, dcr_sec) =
            register_plaud_mcp_oauth_client(&client, reg_url, &redirect_uri).await?;
        (dcr_id, explicit_secret.or(dcr_sec))
    } else {
        return Err(AppError::BadRequest(
            "Plaud MCP server did not advertise a registration_endpoint and no client_id was provided".into(),
        ));
    };

    let code_verifier = generate_pkce_verifier();
    let code_challenge = crate::oauth::pkce_s256(&code_verifier);
    let oauth_state = crate::auth::random_token("plaud_st_", 16);

    let mut authorize_url = validate_http_url(&auth_base_url, "auth_base_url")?;
    authorize_url
        .query_pairs_mut()
        .append_pair("client_id", &client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("state", &oauth_state)
        .append_pair("code_challenge", &code_challenge)
        .append_pair("code_challenge_method", "S256");

    let max_items = req
        .max_items
        .or_else(|| existing_cfg.and_then(|c| c.get("max_items")).and_then(|v| v.as_u64()))
        .unwrap_or(50)
        .clamp(1, 200);

    let mut cfg = json!({
        "mcp_url": mcp_url,
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "auth_base_url": auth_base_url,
        "token_url": token_url,
        "max_items": max_items,
        "code_verifier": code_verifier,
        "oauth_state": oauth_state,
    });
    if let Some(reg_url) = registration_url {
        cfg["registration_url"] = json!(reg_url);
    }
    if let Some(sec) = client_secret {
        cfg["client_secret"] = json!(sec);
    }

    let connector = upsert_plaud_connector_record(
        &state,
        req.connector_id,
        req.name.as_deref(),
        req.topic_slug.as_deref(),
        cfg,
        "pending_oauth",
    )
    .await?;

    Ok(Json(PlaudOAuthStartResponse {
        connector_id: connector.id,
        auth_url: authorize_url.to_string(),
        state: oauth_state,
        redirect_uri,
        mcp_url,
    }))
}

#[derive(Debug, serde::Deserialize)]
pub struct PlaudOAuthCallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
    pub error_description: Option<String>,
}

pub async fn plaud_oauth_callback_handler(
    State(state): State<Arc<AppState>>,
    Query(q): Query<PlaudOAuthCallbackQuery>,
) -> (StatusCode, Html<String>) {
    let Some(provided_state) = q.state.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            render_plaud_oauth_callback_html(
                false,
                None,
                None,
                None,
                Some("Missing OAuth state parameter."),
            ),
        );
    };

    let candidates = match sqlx::query_as::<_, IngestionConnector>(
        r#"
        SELECT id, name, connector_type, topic_slug, config, enabled,
               last_sync_at, last_status, last_error, items_ingested,
               created_at, updated_at
        FROM ingestion_connectors
        WHERE connector_type = 'plaud'
        "#,
    )
    .fetch_all(&state.pool)
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                render_plaud_oauth_callback_html(
                    false,
                    None,
                    None,
                    None,
                    Some(&format!("Database error: {e}")),
                ),
            );
        }
    };

    let matched = candidates.into_iter().find(|c| {
        c.config
            .get("oauth_state")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|stored| crate::auth::constant_time_eq(stored, provided_state))
            .unwrap_or(false)
    });

    let Some(connector) = matched else {
        return (
            StatusCode::BAD_REQUEST,
            render_plaud_oauth_callback_html(
                false,
                None,
                None,
                None,
                Some("Invalid or expired Plaud OAuth state."),
            ),
        );
    };

    if let Some(oauth_err) = q.error.as_deref().filter(|s| !s.trim().is_empty()) {
        let desc = q
            .error_description
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(oauth_err);
        let mut next_cfg = connector.config.clone();
        if let Some(obj) = next_cfg.as_object_mut() {
            obj.remove("oauth_state");
            obj.remove("code_verifier");
        }
        let _ = sqlx::query(
            "UPDATE ingestion_connectors SET config = $2, last_status = 'error', last_error = $3, updated_at = now() WHERE id = $1",
        )
        .bind(connector.id)
        .bind(&next_cfg)
        .bind(desc)
        .execute(&state.pool)
        .await;

        return (
            StatusCode::OK,
            render_plaud_oauth_callback_html(false, Some(connector.id), None, None, Some(desc)),
        );
    }

    let Some(code) = q.code.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            render_plaud_oauth_callback_html(
                false,
                Some(connector.id),
                None,
                None,
                Some("Missing authorization code."),
            ),
        );
    };

    match complete_plaud_code_exchange(&state, &connector, code).await {
        Ok((account_email, account_name)) => (
            StatusCode::OK,
            render_plaud_oauth_callback_html(
                true,
                Some(connector.id),
                Some(&account_email),
                account_name.as_deref(),
                None,
            ),
        ),
        Err(err) => {
            let msg = err.to_string();
            let mut next_cfg = connector.config.clone();
            if let Some(obj) = next_cfg.as_object_mut() {
                obj.remove("oauth_state");
                obj.remove("code_verifier");
            }
            let _ = sqlx::query(
                "UPDATE ingestion_connectors SET config = $2, last_status = 'error', last_error = $3, updated_at = now() WHERE id = $1",
            )
            .bind(connector.id)
            .bind(&next_cfg)
            .bind(&msg)
            .execute(&state.pool)
            .await;

            (
                StatusCode::BAD_GATEWAY,
                render_plaud_oauth_callback_html(false, Some(connector.id), None, None, Some(&msg)),
            )
        }
    }
}

pub async fn plaud_oauth_exchange_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<PlaudOAuthExchangeRequest>,
) -> AppResult<Json<PlaudOAuthExchangeResponse>> {
    require_admin(&state, &headers).await?;

    let (code, state_opt) = parse_oauth_code_or_redirect_url_for(&req.code_or_url, "Plaud")?;

    let candidates = sqlx::query_as::<_, IngestionConnector>(
        r#"
        SELECT id, name, connector_type, topic_slug, config, enabled,
               last_sync_at, last_status, last_error, items_ingested,
               created_at, updated_at
        FROM ingestion_connectors
        WHERE connector_type = 'plaud'
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    let connector = if let Some(ref provided_state) = state_opt {
        let matched = candidates
            .into_iter()
            .find(|c| {
                c.config
                    .get("oauth_state")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|stored| crate::auth::constant_time_eq(stored, provided_state))
                    .unwrap_or(false)
            })
            .ok_or_else(|| {
                AppError::BadRequest(
                    "Invalid or expired OAuth state in pasted URL; click 'Sign in with Plaud' to start a fresh session".into(),
                )
            })?;
        if let Some(cid) = req.connector_id {
            if matched.id != cid {
                return Err(AppError::BadRequest(
                    "Pasted redirect URL belongs to a different Plaud connector session".into(),
                ));
            }
        }
        matched
    } else {
        let cid = req.connector_id.ok_or_else(|| {
            AppError::BadRequest(
                "connector_id is required when pasting a raw authorization code".into(),
            )
        })?;
        let found = candidates
            .into_iter()
            .find(|c| c.id == cid)
            .ok_or_else(|| AppError::NotFound("Plaud connector not found".into()))?;
        let has_verifier = found
            .config
            .get("code_verifier")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .is_some();
        if !has_verifier {
            return Err(AppError::BadRequest(
                "No pending Plaud OAuth session found for this connector; click 'Sign in with Plaud' first".into(),
            ));
        }
        found
    };

    let (account_email, account_name) =
        complete_plaud_code_exchange(&state, &connector, &code).await?;

    Ok(Json(PlaudOAuthExchangeResponse {
        status: "connected".into(),
        connector_id: connector.id,
        account_email,
        account_name,
    }))
}

async fn fetch_plaud_mcp_account_identity(
    client: &reqwest::Client,
    mcp_url: &str,
    access_token: &str,
) -> Option<(String, Option<String>)> {
    let mut session_id: Option<String> = None;
    let mut rpc_id: i64 = 1;

    post_plaud_mcp_rpc(
        client,
        mcp_url,
        Some(access_token),
        &mut session_id,
        json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {
                    "name": "brain-plaud-mcp",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        }),
        None,
    )
    .await
    .ok()?;
    rpc_id += 1;

    let _ = post_plaud_mcp_rpc(
        client,
        mcp_url,
        Some(access_token),
        &mut session_id,
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {}
        }),
        None,
    )
    .await;

    let user_val = call_plaud_mcp_tool(
        client,
        mcp_url,
        Some(access_token),
        &mut session_id,
        &mut rpc_id,
        "get_current_user",
        json!({}),
        None,
    )
    .await
    .ok()?;

    extract_plaud_user_labels(&user_val)
}

fn extract_plaud_user_labels(user_val: &Value) -> Option<(String, Option<String>)> {
    let obj = user_val.as_object()?;
    let email = obj
        .get("email")
        .or_else(|| obj.get("user_email"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let name = obj
        .get("nickname")
        .or_else(|| obj.get("name"))
        .or_else(|| obj.get("user_name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let fallback_id = obj
        .get("id")
        .or_else(|| obj.get("user_id"))
        .or_else(|| obj.get("member_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|id| format!("plaud:{id}"));

    let primary = email.or_else(|| name.clone()).or(fallback_id)?;
    Some((primary, name))
}

async fn complete_plaud_code_exchange(
    state: &AppState,
    connector: &IngestionConnector,
    code: &str,
) -> AppResult<(String, Option<String>)> {
    let cfg = &connector.config;
    let client_id = cfg
        .get("client_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("Missing client_id on Plaud connector".into()))?;
    let redirect_uri = cfg
        .get("redirect_uri")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("Missing redirect_uri on Plaud connector".into()))?;
    let code_verifier = cfg
        .get("code_verifier")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("Missing PKCE code_verifier on Plaud connector".into())
        })?;
    let mcp_url = cfg
        .get("mcp_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_PLAUD_MCP_URL);
    validate_http_url(mcp_url, "mcp_url")?;

    let token_url = cfg
        .get("token_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://mcp.plaud.ai/token");
    validate_http_url(token_url, "token_url")?;

    let client_secret = cfg
        .get("client_secret")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "***");

    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "authorization_code"),
        ("client_id", client_id),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("code_verifier", code_verifier),
    ];
    if let Some(sec) = client_secret {
        form.push(("client_secret", sec));
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

    let resp = client
        .post(token_url)
        .header("Accept", "application/json")
        .form(&form)
        .send()
        .await
        .map_err(|e| AppError::BadGateway(format!("Plaud OAuth token exchange failed: {e}")))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadGateway(format!(
            "Plaud OAuth token exchange returned {status}: {body}"
        )));
    }

    let token_json: Value = resp
        .json()
        .await
        .map_err(|e| AppError::BadGateway(format!("Invalid Plaud token JSON: {e}")))?;

    let access_token = token_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadGateway("Plaud token response missing access_token".into()))?;
    let refresh_token = token_json
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let expires_in = token_json
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .unwrap_or(3600);
    let expires_at = (Utc::now() + chrono::Duration::seconds(expires_in)).to_rfc3339();

    let (account_email, account_name) =
        fetch_plaud_mcp_account_identity(&client, mcp_url, access_token)
            .await
            .unwrap_or_else(|| ("Plaud Account".to_string(), None));

    let mut next_cfg = connector.config.clone();
    if let Some(obj) = next_cfg.as_object_mut() {
        obj.remove("oauth_state");
        obj.remove("code_verifier");
        obj.remove("api_url");
        obj.insert("mcp_url".into(), json!(mcp_url));
        obj.insert("access_token".into(), json!(access_token));
        if let Some(rt) = refresh_token {
            obj.insert("refresh_token".into(), json!(rt));
        }
        obj.insert("token_expires_at".into(), json!(expires_at));
        obj.insert("account_email".into(), json!(account_email));
        if let Some(ref aname) = account_name {
            obj.insert("account_name".into(), json!(aname));
        }
    }

    sqlx::query(
        r#"
        UPDATE ingestion_connectors
        SET config = $2,
            last_status = 'connected',
            last_error = NULL,
            updated_at = now()
        WHERE id = $1
        "#,
    )
    .bind(connector.id)
    .bind(&next_cfg)
    .execute(&state.pool)
    .await?;

    record_and_broadcast(
        &state.pool,
        &state.ws,
        "connector_connected",
        "plaud",
        &format!("Connected Plaud MCP account '{}'", account_email),
        json!({
            "connector_id": connector.id,
            "account_email": account_email,
            "mcp_url": mcp_url,
        }),
    )
    .await;

    Ok((account_email, account_name))
}

async fn refresh_plaud_access_token(
    client: &reqwest::Client,
    cfg: &mut Value,
    job: Option<&mut history::Page>,
) -> AppResult<String> {
    let refresh_token = cfg
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest(
                "Plaud MCP connector requires OAuth sign-in ('access_token' / 'refresh_token') or 'bearer_token'".into(),
            )
        })?
        .to_string();

    let client_id = cfg
        .get("client_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("Plaud MCP OAuth refresh requires 'client_id'".into())
        })?
        .to_string();

    let client_secret = cfg
        .get("client_secret")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "***")
        .map(String::from);

    let mcp_url = cfg
        .get("mcp_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_PLAUD_MCP_URL)
        .to_string();

    let token_url = if let Some(tu) = cfg
        .get("token_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        tu.to_string()
    } else {
        let (_, discovered_token, _) =
            discover_mcp_oauth_endpoints(client, &mcp_url, None, None, None).await?;
        discovered_token
    };
    validate_http_url(&token_url, "token_url")?;

    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "refresh_token"),
        ("client_id", &client_id),
        ("refresh_token", &refresh_token),
    ];
    if let Some(ref sec) = client_secret {
        form.push(("client_secret", sec));
    }

    let resp = client
        .post(&token_url)
        .header("Accept", "application/json")
        .form(&form)
        .send()
        .await
        .map_err(|e| AppError::BadGateway(format!("Plaud OAuth token refresh failed: {e}")))?;

    if !resp.status().is_success() {
        if let Some(job) = job {
            job.retry_after(&resp);
            return Err(AppError::BadGateway(format!("Plaud token refresh returned HTTP {}", resp.status())));
        }
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(AppError::BadGateway(format!(
            "Plaud OAuth token refresh returned {status}: {body}"
        )));
    }

    let token_json: Value = resp
        .json()
        .await
        .map_err(|e| AppError::BadGateway(format!("Invalid Plaud refresh JSON: {e}")))?;

    let new_access = token_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .ok_or_else(|| AppError::BadGateway("Plaud refresh response missing access_token".into()))?;
    let new_refresh = token_json
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let expires_in = token_json
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .unwrap_or(3600);
    let expires_at = (Utc::now() + chrono::Duration::seconds(expires_in)).to_rfc3339();

    if let Some(obj) = cfg.as_object_mut() {
        obj.insert("access_token".into(), json!(new_access));
        if let Some(rt) = new_refresh {
            obj.insert("refresh_token".into(), json!(rt));
        }
        obj.insert("token_expires_at".into(), json!(expires_at));
        obj.insert("token_url".into(), json!(token_url));
    }

    Ok(new_access)
}

async fn read_plaud_v2_content_pages(
    client: &reqwest::Client,
    mcp_url: &str,
    bearer_token: Option<&str>,
    session_id: &mut Option<String>,
    rpc_id: &mut i64,
    file_id: &str,
    content_id: &str,
    max_pages: usize,
    mut job: Option<&mut history::Page>,
) -> Result<Option<(String, Vec<Value>)>, PlaudMcpCallError> {
    let mut text_chunks = Vec::new();
    let mut all_items = Vec::new();
    let mut cursor: Option<String> = None;

    let mut seen = HashSet::new();
    let limit = if job.is_some() { 1024 } else { max_pages };
    for index in 0..limit {
        let mut args = json!({
            "file_id": file_id,
            "content_id": content_id,
        });
        if let Some(ref cur) = cursor {
            args["cursor"] = json!(cur);
        }

        let page = match call_plaud_mcp_tool(
            client,
            mcp_url,
            bearer_token,
            session_id,
            rpc_id,
            "read_content",
            args,
            job.as_deref_mut(),
        )
        .await
        {
            Ok(v) => v,
            Err(e) if job.is_some() => return Err(e),
            Err(_) => break,
        };
        if job.is_some() && page.is_null() {
            return Ok(None);
        }

        if let Some(s) = page.as_str() {
            if !s.trim().is_empty() {
                text_chunks.push(s.to_string());
            }
            break;
        }

        if let Some(txt) = page.get("text").and_then(|v| v.as_str()) {
            if !txt.is_empty() {
                text_chunks.push(txt.to_string());
            }
        }
        if let Some(items) = page.get("items").and_then(|v| v.as_array()) {
            all_items.extend(items.iter().cloned());
        }

        let next = page_source::cursor(&page);
        if page_source::has_more(&page) == Some(false) { break; }
        let Some(next) = next else {
            if job.is_some() && page_source::has_more(&page) == Some(true) {
                return Err(plaud_page_error());
            }
            break;
        };
        if job.is_some() && (index + 1 == limit || !seen.insert(next.to_string())) {
            return Err(plaud_page_error());
        }
        cursor = Some(next.to_string());
    }

    let joined_text = text_chunks.join("");
    if joined_text.trim().is_empty() && all_items.is_empty() {
        Ok(None)
    } else {
        Ok(Some((joined_text, all_items)))
    }
}

async fn fetch_plaud_v2_recordings(
    client: &reqwest::Client,
    mcp_url: &str,
    bearer_token: Option<&str>,
    session_id: &mut Option<String>,
    rpc_id: &mut i64,
    exposed_tools: &HashSet<String>,
    max_items: usize,
    mut job: Option<&mut history::Page>,
) -> Result<Vec<Value>, PlaudMcpCallError> {
    let mut listed: Vec<Value> = Vec::new();
    let mut cursor = job.as_deref().and_then(page_source::token).map(String::from);
    let page_limit = job.as_deref().map_or(max_items.clamp(1, 50), |p| page_source::limit(p, 1));

    while listed.len() < max_items {
        let mut args = json!({ "limit": page_limit });
        if let Some(ref cur) = cursor {
            args["cursor"] = json!(cur);
        }

        let page = call_plaud_mcp_tool(
            client,
            mcp_url,
            bearer_token,
            session_id,
            rpc_id,
            "list_recordings",
            args,
            job.as_deref_mut(),
        )
        .await?;

        if let Some(p) = job.as_deref_mut() {
            let rows = page_source::list_rows(&page)?;
            listed = page_source::window(p, "plaud_v2", rows, &page, None)?;
            break;
        }
        let rows = page
            .get("recordings")
            .or_else(|| page.get("items"))
            .or_else(|| page.get("data"))
            .and_then(|v| v.as_array())
            .cloned()
            .or_else(|| page.as_array().cloned())
            .unwrap_or_default();

        if rows.is_empty() {
            break;
        }
        for row in rows {
            if listed.len() >= max_items {
                break;
            }
            listed.push(row);
        }

        let next_cur = page
            .get("next_cursor")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        if next_cur.is_none() {
            break;
        }
        cursor = next_cur;
    }

    let has_get_recording =
        exposed_tools.is_empty() || exposed_tools.contains("get_recording");
    let has_read_content =
        exposed_tools.is_empty() || exposed_tools.contains("read_content");
    let has_get_recording_transcript = exposed_tools.contains("get_recording_transcript");

    let mut assembled = Vec::with_capacity(listed.len());
    for entry in listed {
        if let (Some(p), Some(date)) = (job.as_deref(), page_source::recording_date(&entry)) {
            if !p.matches_date(Some(date)) { continue; }
        }
        let Some(file_id) = entry
            .get("file_id")
            .or_else(|| entry.get("recording_id"))
            .or_else(|| entry.get("id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
        else {
            if job.is_some() { return Err(plaud_page_error()); }
            continue;
        };

        let mut rec_obj = Map::new();
        rec_obj.insert("recording_id".into(), json!(file_id));
        if let Some(files) = entry.get("attachments") {
            rec_obj.insert("attachments".into(), files.clone());
        }

        if let Some(name) = entry
            .get("name")
            .or_else(|| entry.get("title"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            rec_obj.insert("title".into(), json!(name));
        }
        for ts_field in ["start_at_ms", "created_at_ms", "start_at", "created_at", "recorded_at", "date"] {
            if let Some(v) = entry.get(ts_field).filter(|v| !v.is_null()) {
                rec_obj.insert(ts_field.into(), v.clone());
            }
        }
        for dur_field in ["duration_seconds", "duration_ms", "duration"] {
            if let Some(v) = entry.get(dur_field).filter(|v| !v.is_null()) {
                rec_obj.insert(dur_field.into(), v.clone());
            }
        }

        let mut summary_parts: Vec<String> = Vec::new();
        let mut highlight_items: Vec<String> = extract_string_list(entry.get("highlights"));
        let mut action_items: Vec<String> = extract_string_list(entry.get("action_items"));
        let mut transcript_val: Option<Value> = entry.get("transcript").cloned();

        if let Some(inline_sum) = entry
            .get("summary")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            summary_parts.push(inline_sum.to_string());
        }

        if has_get_recording {
            if let Some(detail) = plaud_detail(call_plaud_mcp_tool(
                client,
                mcp_url,
                bearer_token,
                session_id,
                rpc_id,
                "get_recording",
                json!({ "file_id": file_id }),
                job.as_deref_mut(),
            )
            .await, job.is_some())?
            {
                let meta = detail.get("metadata").unwrap_or(&detail);
                if let Some(files) = detail.get("attachments").or_else(|| meta.get("attachments")) {
                    rec_obj.insert("attachments".into(), files.clone());
                }
                if let Some(name) = meta
                    .get("name")
                    .or_else(|| meta.get("title"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    rec_obj.insert("title".into(), json!(name));
                }
                for ts_field in [
                    "start_at_ms",
                    "created_at_ms",
                    "start_at",
                    "created_at",
                    "recorded_at",
                    "date",
                ] {
                    if let Some(v) = meta.get(ts_field).filter(|v| !v.is_null()) {
                        rec_obj.insert(ts_field.into(), v.clone());
                    }
                }
                for dur_field in ["duration_seconds", "duration_ms", "duration"] {
                    if let Some(v) = meta.get(dur_field).filter(|v| !v.is_null()) {
                        rec_obj.insert(dur_field.into(), v.clone());
                    }
                }

                // Direct summary/transcript/highlights/action_items if returned inline by get_recording
                if let Some(sum) = detail
                    .get("summary")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if summary_parts.is_empty() {
                        summary_parts.push(sum.to_string());
                    }
                }
                if transcript_val.is_none() {
                    if let Some(tr) = detail.get("transcript").filter(|v| !v.is_null()) {
                        transcript_val = Some(tr.clone());
                    }
                }
                if highlight_items.is_empty() {
                    highlight_items = extract_string_list(detail.get("highlights"));
                }
                if action_items.is_empty() {
                    action_items = extract_string_list(detail.get("action_items"));
                }
                if let Some(spks) = detail.get("speakers").filter(|v| !v.is_null()) {
                    rec_obj.insert("speakers".into(), spks.clone());
                }

                // Standard Plaud MCP V2 inventory (`contents` array read via `read_content`)
                if has_read_content {
                    if let Some(contents) = detail.get("contents").and_then(|v| v.as_array()) {
                        let readable: Vec<&Value> = contents
                            .iter()
                            .filter(|c| {
                                let avail = c
                                    .get("availability")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("available");
                                avail == "available" || avail == "readable"
                            })
                            .collect();

                        // Prefer POLISHED_TRANSCRIPT over raw TRANSCRIPT when both are available
                        let has_polished = readable.iter().any(|c| {
                            c.get("content_type")
                                .and_then(|v| v.as_str())
                                .map(|s| s.eq_ignore_ascii_case("POLISHED_TRANSCRIPT"))
                                .unwrap_or(false)
                        });

                        let mut transcript_segments: Vec<Value> = Vec::new();
                        let mut transcript_texts: Vec<String> = Vec::new();

                        for item in readable {
                            let ctype = item
                                .get("content_type")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_ascii_uppercase();
                            let Some(cid) = item
                                .get("content_id")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.trim().is_empty())
                                .or_else(|| {
                                    item.get("object_id")
                                        .and_then(|v| v.as_str())
                                        .filter(|s| !s.trim().is_empty())
                                })
                            else {
                                continue;
                            };

                            match ctype.as_str() {
                                "SUMMARY" | "MARKDOWN" | "MD" => {
                                    if let Some((txt, items)) = read_plaud_v2_content_pages(
                                        client,
                                        mcp_url,
                                        bearer_token,
                                        session_id,
                                        rpc_id,
                                        &file_id,
                                        cid,
                                        10,
                                        job.as_deref_mut(),
                                    )
                                    .await?
                                    {
                                        if !txt.trim().is_empty() {
                                            summary_parts.push(txt.trim().to_string());
                                        } else if !items.is_empty() {
                                            let (joined, _) = format_plaud_utterance_array(&items);
                                            if !joined.is_empty() {
                                                summary_parts.push(joined);
                                            }
                                        }
                                    }
                                }
                                "HIGHLIGHTS" | "MARK_MEMO" | "OUTLINE" => {
                                    if let Some((txt, items)) = read_plaud_v2_content_pages(
                                        client,
                                        mcp_url,
                                        bearer_token,
                                        session_id,
                                        rpc_id,
                                        &file_id,
                                        cid,
                                        6,
                                        job.as_deref_mut(),
                                    )
                                    .await?
                                    {
                                        if !items.is_empty() {
                                            for hi in extract_string_list(Some(&Value::Array(items)))
                                            {
                                                if !highlight_items.contains(&hi) {
                                                    highlight_items.push(hi);
                                                }
                                            }
                                        } else if !txt.trim().is_empty() {
                                            for hi in
                                                extract_string_list(Some(&Value::String(txt)))
                                            {
                                                if !highlight_items.contains(&hi) {
                                                    highlight_items.push(hi);
                                                }
                                            }
                                        }
                                    }
                                }
                                "POLISHED_TRANSCRIPT" => {
                                    if let Some((txt, items)) = read_plaud_v2_content_pages(
                                        client,
                                        mcp_url,
                                        bearer_token,
                                        session_id,
                                        rpc_id,
                                        &file_id,
                                        cid,
                                        20,
                                        job.as_deref_mut(),
                                    )
                                    .await?
                                    {
                                        if !items.is_empty() {
                                            transcript_segments.extend(items);
                                        } else if !txt.trim().is_empty() {
                                            transcript_texts.push(txt.trim().to_string());
                                        }
                                    }
                                }
                                "TRANSCRIPT" if !has_polished => {
                                    if let Some((txt, items)) = read_plaud_v2_content_pages(
                                        client,
                                        mcp_url,
                                        bearer_token,
                                        session_id,
                                        rpc_id,
                                        &file_id,
                                        cid,
                                        20,
                                        job.as_deref_mut(),
                                    )
                                    .await?
                                    {
                                        if !items.is_empty() {
                                            transcript_segments.extend(items);
                                        } else if !txt.trim().is_empty() {
                                            transcript_texts.push(txt.trim().to_string());
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }

                        if !transcript_segments.is_empty() {
                            transcript_val = Some(Value::Array(transcript_segments));
                        } else if !transcript_texts.is_empty() {
                            transcript_val = Some(Value::String(transcript_texts.join("\n\n")));
                        }
                    }
                }
            }
        }

        // Fallback to `get_recording_transcript` for older / custom Plaud MCP servers
        if transcript_val.is_none() && has_get_recording_transcript {
            if let Some(tr_res) = plaud_detail(call_plaud_mcp_tool(
                client,
                mcp_url,
                bearer_token,
                session_id,
                rpc_id,
                "get_recording_transcript",
                json!({ "file_id": file_id }),
                job.as_deref_mut(),
            )
            .await, job.is_some())?
            {
                if let Some(s) = tr_res.as_str() {
                    if !s.trim().is_empty() {
                        transcript_val = Some(Value::String(s.to_string()));
                    }
                } else if tr_res.is_array() {
                    transcript_val = Some(tr_res);
                } else if let Some(seg) = tr_res
                    .get("transcript")
                    .or_else(|| tr_res.get("segments"))
                    .or_else(|| tr_res.get("items"))
                    .or_else(|| tr_res.get("text"))
                {
                    transcript_val = Some(seg.clone());
                }
            }
        }

        if !summary_parts.is_empty() {
            rec_obj.insert("summary".into(), json!(summary_parts.join("\n\n")));
        }
        if !highlight_items.is_empty() {
            rec_obj.insert("highlights".into(), json!(highlight_items));
        }
        if !action_items.is_empty() {
            rec_obj.insert("action_items".into(), json!(action_items));
        }
        if let Some(tr) = transcript_val {
            rec_obj.insert("transcript".into(), tr);
        }

        assembled.push(Value::Object(rec_obj));
    }

    Ok(assembled)
}

async fn fetch_plaud_legacy_recordings(
    client: &reqwest::Client,
    mcp_url: &str,
    bearer_token: Option<&str>,
    session_id: &mut Option<String>,
    rpc_id: &mut i64,
    exposed_tools: &HashSet<String>,
    max_items: usize,
    mut job: Option<&mut history::Page>,
) -> Result<Vec<Value>, PlaudMcpCallError> {
    let mut listed: Vec<Value> = Vec::new();
    let page_size = job.as_deref().map_or(max_items.clamp(10, 50), |p| page_source::limit(p, 10));
    let mut page_num = job.as_deref().map_or(1, page_source::number);

    while listed.len() < max_items && (job.is_some() || page_num <= 10) {
        let page = call_plaud_mcp_tool(
            client,
            mcp_url,
            bearer_token,
            session_id,
            rpc_id,
            "list_files",
            json!({
                "page": page_num,
                "page_size": page_size
            }),
            job.as_deref_mut(),
        )
        .await?;

        if let Some(p) = job.as_deref_mut() {
            let rows = page_source::list_rows(&page)?;
            listed = page_source::window(p, "plaud_legacy", rows, &page, Some(page_size))?;
            break;
        }
        let rows = page
            .get("data")
            .or_else(|| page.get("files"))
            .or_else(|| page.get("recordings"))
            .or_else(|| page.get("items"))
            .and_then(|v| v.as_array())
            .cloned()
            .or_else(|| page.as_array().cloned())
            .unwrap_or_default();

        let row_count = rows.len();
        if row_count == 0 {
            break;
        }
        for row in rows {
            if listed.len() >= max_items {
                break;
            }
            listed.push(row);
        }
        if row_count < page_size {
            break;
        }
        page_num += 1;
    }

    let has_get_file = exposed_tools.is_empty() || exposed_tools.contains("get_file");
    let has_get_note = exposed_tools.is_empty() || exposed_tools.contains("get_note");
    let has_get_transcript =
        exposed_tools.is_empty() || exposed_tools.contains("get_transcript");

    let mut assembled = Vec::with_capacity(listed.len());
    for entry in listed {
        if let (Some(p), Some(date)) = (job.as_deref(), page_source::recording_date(&entry)) {
            if !p.matches_date(Some(date)) { continue; }
        }
        let Some(file_id) = entry
            .get("id")
            .or_else(|| entry.get("file_id"))
            .or_else(|| entry.get("recording_id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
        else {
            if job.is_some() { return Err(plaud_page_error()); }
            continue;
        };

        let mut rec_obj = Map::new();
        rec_obj.insert("recording_id".into(), json!(file_id));
        if let Some(files) = entry.get("attachments") {
            rec_obj.insert("attachments".into(), files.clone());
        }

        if let Some(name) = entry
            .get("name")
            .or_else(|| entry.get("filename"))
            .or_else(|| entry.get("title"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            rec_obj.insert("title".into(), json!(name));
        }
        for ts_field in ["recorded_at", "start_at", "created_at", "start_at_ms", "created_at_ms", "date"] {
            if let Some(v) = entry.get(ts_field).filter(|v| !v.is_null()) {
                rec_obj.insert(ts_field.into(), v.clone());
            }
        }
        for dur_field in ["duration_seconds", "duration_ms", "duration"] {
            if let Some(v) = entry.get(dur_field).filter(|v| !v.is_null()) {
                rec_obj.insert(dur_field.into(), v.clone());
            }
        }

        let mut summary_parts: Vec<String> = Vec::new();
        let mut highlight_items: Vec<String> = Vec::new();
        if job.is_some() {
            // Some Portal-compatible servers expose only list_files and put
            // the recording inline instead of advertising detail tools.
            for key in ["summary", "transcript", "text", "content", "highlights", "action_items"] {
                if let Some(value) = entry.get(key) {
                    rec_obj.insert(key.into(), value.clone());
                }
            }
        }
        let mut transcript_segments: Vec<Value> = Vec::new();
        let mut transcript_texts: Vec<String> = Vec::new();

        if has_get_file {
            if let Some(file_detail) = plaud_detail(call_plaud_mcp_tool(
                client,
                mcp_url,
                bearer_token,
                session_id,
                rpc_id,
                "get_file",
                json!({ "file_id": file_id }),
                job.as_deref_mut(),
            )
            .await, job.is_some())?
            {
                if let Some(files) = file_detail.get("attachments") {
                    rec_obj.insert("attachments".into(), files.clone());
                }
                if let Some(name) = file_detail
                    .get("name")
                    .or_else(|| file_detail.get("filename"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    rec_obj.insert("title".into(), json!(name));
                }
                for ts_field in ["recorded_at", "start_at", "created_at", "start_at_ms", "created_at_ms", "date"] {
                    if let Some(v) = file_detail.get(ts_field).filter(|v| !v.is_null()) {
                        rec_obj.insert(ts_field.into(), v.clone());
                    }
                }
                for dur_field in ["duration_seconds", "duration_ms", "duration"] {
                    if let Some(v) = file_detail.get(dur_field).filter(|v| !v.is_null()) {
                        rec_obj.insert(dur_field.into(), v.clone());
                    }
                }
            }
        }

        if has_get_note {
            if let Some(note_res) = plaud_detail(call_plaud_mcp_tool(
                client,
                mcp_url,
                bearer_token,
                session_id,
                rpc_id,
                "get_note",
                json!({ "file_id": file_id }),
                job.as_deref_mut(),
            )
            .await, job.is_some())?
            {
                let notes_arr = note_res
                    .get("notes")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .or_else(|| note_res.as_array().cloned())
                    .unwrap_or_default();
                for note in notes_arr {
                    let dtype = note
                        .get("data_type")
                        .or_else(|| note.get("content_type"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let body = note
                        .get("data_content")
                        .or_else(|| note.get("content"))
                        .or_else(|| note.get("text"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if let Some(b) = body {
                        if dtype.contains("highlight") {
                            highlight_items.extend(extract_string_list(Some(&Value::String(
                                b.to_string(),
                            ))));
                        } else {
                            summary_parts.push(b.to_string());
                        }
                    }
                }
            }
        }

        if has_get_transcript {
            let mut cur: Option<String> = None;
            let mut seen = HashSet::new();
            let limit = if job.is_some() { 1024 } else { 20 };
            for index in 0..limit {
                let mut args = json!({
                    "file_id": file_id,
                    "block": "transaction"
                });
                if let Some(ref c) = cur {
                    args["cursor"] = json!(c);
                }
                let tr_page = match call_plaud_mcp_tool(
                    client,
                    mcp_url,
                    bearer_token,
                    session_id,
                    rpc_id,
                    "get_transcript",
                    args,
                    job.as_deref_mut(),
                )
                .await
                {
                    Ok(v) => v,
                    Err(e) if job.is_some() => return Err(e),
                    Err(_) => break,
                };
                if job.is_some() && tr_page.is_null() {
                    transcript_segments.clear();
                    transcript_texts.clear();
                    break;
                }

                if let Some(s) = tr_page.as_str() {
                    let trimmed = s.trim();
                    if !trimmed.is_empty()
                        && !trimmed.starts_with("Block \"")
                        && !trimmed.contains("returned no content")
                    {
                        transcript_texts.push(trimmed.to_string());
                    }
                    break;
                }

                if let Some(segs) = tr_page
                    .get("segments")
                    .or_else(|| tr_page.get("items"))
                    .and_then(|v| v.as_array())
                {
                    transcript_segments.extend(segs.iter().cloned());
                } else if let Some(txt) = tr_page.get("text").and_then(|v| v.as_str()) {
                    if !txt.trim().is_empty() {
                        transcript_texts.push(txt.trim().to_string());
                    }
                }

                let next = page_source::cursor(&tr_page);
                if page_source::has_more(&tr_page) == Some(false) { break; }
                let Some(next) = next else {
                    if job.is_some() && page_source::has_more(&tr_page) == Some(true) {
                        return Err(plaud_page_error());
                    }
                    break;
                };
                if job.is_some() && (index + 1 == limit || !seen.insert(next.to_string())) {
                    return Err(plaud_page_error());
                }
                cur = Some(next.to_string());
            }
        }

        if !summary_parts.is_empty() {
            rec_obj.insert("summary".into(), json!(summary_parts.join("\n\n")));
        }
        if !highlight_items.is_empty() {
            rec_obj.insert("highlights".into(), json!(highlight_items));
        }
        if !transcript_segments.is_empty() {
            rec_obj.insert("transcript".into(), Value::Array(transcript_segments));
        } else if !transcript_texts.is_empty() {
            rec_obj.insert(
                "transcript".into(),
                Value::String(transcript_texts.join("\n\n")),
            );
        }

        assembled.push(Value::Object(rec_obj));
    }

    Ok(assembled)
}

async fn fetch_plaud_recordings_via_mcp_once(
    client: &reqwest::Client,
    mcp_url: &str,
    bearer_token: Option<&str>,
    max_items: usize,
    mut job: Option<&mut history::Page>,
) -> Result<(Vec<Value>, Option<(String, Option<String>)>), PlaudMcpCallError> {
    if let Some(page) = job.as_deref_mut() {
        // A token can expire during a detail request. The OAuth retry starts
        // from the original cursor, never the uncommitted partial response.
        page.scanned = 0;
        page.next = None;
    }
    let mut session_id: Option<String> = None;
    let mut rpc_id: i64 = 1;

    // 1. MCP Streamable HTTP initialize
    post_plaud_mcp_rpc(
        client,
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
                    "name": "brain-plaud-mcp-connector",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }
        }),
        job.as_deref_mut(),
    )
    .await?;
    rpc_id += 1;

    // 2. notifications/initialized
    let _ = post_plaud_mcp_rpc(
        client,
        mcp_url,
        bearer_token,
        &mut session_id,
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {}
        }),
        job.as_deref_mut(),
    )
    .await?;

    // 3. tools/list discovery
    let mut exposed_tools: HashSet<String> = HashSet::new();
    let mut discovery = json!({});
    let mut seen = HashSet::new();
    loop {
        let tools = post_plaud_mcp_rpc(
            client, mcp_url, bearer_token, &mut session_id,
            json!({"jsonrpc":"2.0","id":rpc_id,"method":"tools/list","params":discovery}),
            job.as_deref_mut(),
        ).await;
        rpc_id += 1;
        let Some(Some(tools_res)) = plaud_detail(tools, job.is_some())? else { break; };
        if let Some(arr) = tools_res.get("tools").and_then(|v| v.as_array()) {
            for t in arr {
                if let Some(name) = t.get("name").and_then(|v| v.as_str()) {
                    exposed_tools.insert(name.trim().to_string());
                }
            }
        }
        if job.is_none() { break; }
        let Some(next) = page_source::cursor(&tools_res) else { break; };
        if seen.len() >= 100 || !seen.insert(next.to_string()) {
            return Err(plaud_page_error());
        }
        discovery = json!({"cursor":next});
    }

    // 4. Optional get_current_user for account label & usable tool subset (`available_tools`)
    let mut discovered_identity: Option<(String, Option<String>)> = None;
    let mut available_subset: Option<HashSet<String>> = None;
    if exposed_tools.is_empty() || exposed_tools.contains("get_current_user") {
        let identity = call_plaud_mcp_tool(
            client,
            mcp_url,
            bearer_token,
            &mut session_id,
            &mut rpc_id,
            "get_current_user",
            json!({}),
            job.as_deref_mut(),
        )
        .await;
        if let Err(e @ PlaudMcpCallError::RateLimited(_)) = identity {
            return Err(e);
        }
        if let Ok(user_val) = identity {
            discovered_identity = extract_plaud_user_labels(&user_val);
            if let Some(avail) = user_val.get("available_tools").and_then(|v| v.as_array()) {
                let set: HashSet<String> = avail
                    .iter()
                    .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                    .collect();
                if !set.is_empty() {
                    available_subset = Some(set);
                }
            }
        }
    }

    let can_try_v2 = (exposed_tools.is_empty() || exposed_tools.contains("list_recordings"))
        && available_subset
            .as_ref()
            .map(|s| s.contains("list_recordings"))
            .unwrap_or(true);
    let can_try_legacy = exposed_tools.is_empty() || exposed_tools.contains("list_files");

    let previous = job.as_deref().and_then(|p| p.cursor["source"].as_str()).map(str::to_owned);
    if can_try_v2 && previous.as_deref() != Some("plaud_legacy") {
        match fetch_plaud_v2_recordings(
            client,
            mcp_url,
            bearer_token,
            &mut session_id,
            &mut rpc_id,
            &exposed_tools,
            max_items,
            job.as_deref_mut(),
        )
        .await
        {
            Ok(recs) => return Ok((recs, discovered_identity)),
            Err(PlaudMcpCallError::Tool(ref te))
                if can_try_legacy && previous.is_none()
                    && job.as_deref().is_none_or(|p| p.scanned == 0)
                    && (te.alternative_tool.as_deref() == Some("list_files")
                        || matches!(
                            te.code.as_str(),
                            "PERMISSION_DENIED" | "UNSUPPORTED" | "CONFIGURATION_REQUIRED"
                        )) =>
            {
                tracing::info!(
                    "Plaud MCP V2 list_recordings redirected to legacy Portal tools; falling back to list_files"
                );
            }
            Err(e) => return Err(e),
        }
    }

    if can_try_legacy && previous.as_deref() != Some("plaud_v2") {
        let recs = fetch_plaud_legacy_recordings(
            client,
            mcp_url,
            bearer_token,
            &mut session_id,
            &mut rpc_id,
            &exposed_tools,
            max_items,
            job.as_deref_mut(),
        )
        .await?;
        return Ok((recs, discovered_identity));
    }

    Err(PlaudMcpCallError::Transport(AppError::BadGateway(format!(
        "Plaud MCP server at {mcp_url} did not expose 'list_recordings' or 'list_files'"
    ))))
}

async fn sync_plaud_connector(
    state: &AppState,
    connector: &IngestionConnector,
    mut page: Option<&mut history::Page>,
) -> AppResult<(IngestResponse, Option<Value>)> {
    let mut cfg = connector.config.clone();
    let mut cfg_dirty = false;

    // 1. Embedded fixture recordings support (direct config test payloads)
    if cfg.get("mcp_url").is_none()
        && cfg.get("access_token").is_none()
        && cfg.get("refresh_token").is_none()
        && cfg.get("bearer_token").is_none()
        && cfg.get("api_url").is_none()
    {
        if let Some(arr) = cfg.get("recordings").and_then(|v| v.as_array()) {
            let recordings = match page.as_deref_mut() {
                Some(job) => page_source::inline(job, arr)?,
                None => arr.clone(),
            };
            if page.is_some() && recordings.is_empty() {
                return Ok((page_source::empty(), None));
            }
            let res = ingest_plaud_inner(
                state,
                IngestPlaudRequest {
                    recordings: Some(recordings),
                    recording: None,
                    topic: Some(connector.topic_slug.clone()),
                    connector_id: Some(connector.id),
                    project_id: None,
                    workspace_id: None,
                },
                files::enabled(&cfg),
            )
            .await?;
            return Ok((res, None));
        }
    }

    // 2. Legacy non-MCP REST URL fallback ONLY when `api_url` is explicitly configured without `mcp_url`
    //    and does not point to an `/mcp` endpoint.
    let explicit_mcp_url = cfg
        .get("mcp_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let legacy_api_url = cfg
        .get("api_url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if explicit_mcp_url.is_none() {
        if let Some(ref api_url) = legacy_api_url {
            let is_mcp_endpoint = api_url.trim_end_matches('/').ends_with("/mcp")
                || api_url.contains("://mcp.plaud.ai");
            if !is_mcp_endpoint {
                validate_http_url(api_url, "api_url")?;
                let api_key = cfg
                    .get("api_key")
                    .or_else(|| cfg.get("bearer_token"))
                    .or_else(|| cfg.get("access_token"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());

                let mut builder = reqwest::Client::builder();
                if page.is_some() {
                    builder = builder.redirect(reqwest::redirect::Policy::none());
                }
                let client = builder
                    .timeout(Duration::from_secs(30))
                    .build()
                    .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

                let mut req_builder = client.get(api_url.as_str());
                if let Some(job) = page.as_deref() {
                    // Only pass opaque cursors back to the configured origin.
                    // Never follow arbitrary provider URLs with an API key.
                    if let Some(token) = page_source::token(job) {
                        req_builder = req_builder.query(&[("cursor",token)]);
                    } else if page_source::number(job) > 1 {
                        req_builder = req_builder.query(&[("page",page_source::number(job))]);
                    }
                }
                if let Some(key) = api_key {
                    req_builder = req_builder.bearer_auth(key).header("x-api-key", key);
                }

                let resp = req_builder
                    .send()
                    .await
                    .map_err(|e| AppError::BadGateway(format!("Plaud request failed: {e}")))?;
                if !resp.status().is_success() {
                    let status = resp.status();
                    if let Some(job) = page.as_deref_mut() {
                        job.retry_after(&resp);
                        return Err(AppError::BadGateway(format!("Plaud returned HTTP {status}")));
                    }
                    let body = resp.text().await.unwrap_or_default();
                    return Err(AppError::BadGateway(format!(
                        "Plaud endpoint returned {status}: {body}"
                    )));
                }

                let body_json: Value = resp
                    .json()
                    .await
                    .map_err(|e| AppError::BadGateway(format!("Invalid Plaud JSON: {e}")))?;
                let recordings = if let Some(job) = page.as_deref_mut() {
                    let rows = match page_source::list_rows(&body_json) {
                        Ok(rows) => rows,
                        Err(_) if ["recording_id","file_id","id","transcript","summary","text","content"]
                            .iter().any(|&k| body_json.get(k).is_some()) => std::slice::from_ref(&body_json),
                        Err(e) => return Err(e),
                    };
                    let numbered = page_source::cursor(&body_json).is_none()
                        && (page_source::has_more(&body_json).is_some() || body_json["page"].is_number());
                    let size = numbered.then_some(usize::MAX);
                    let records = page_source::window(job, "plaud_rest", rows, &body_json, size)?;
                    let ready = page_source::ready(job, records);
                    if ready.is_empty() {
                        return Ok((page_source::empty(), None));
                    }
                    ready
                } else if let Some(arr) = body_json.as_array() {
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

                let res = ingest_plaud_inner(
                    state,
                    IngestPlaudRequest {
                        recordings: Some(recordings),
                        recording: None,
                        topic: Some(connector.topic_slug.clone()),
                        connector_id: Some(connector.id),
                        project_id: None,
                        workspace_id: None,
                    },
                    files::enabled(&cfg),
                )
                .await?;
                return Ok((res, None));
            }
        }
    }

    // 3. Official Plaud MCP Streamable HTTP Protocol Sync (`https://mcp.plaud.ai/mcp` or custom MCP URL)
    let mcp_url = explicit_mcp_url
        .or(legacy_api_url)
        .unwrap_or_else(|| DEFAULT_PLAUD_MCP_URL.to_string());
    validate_http_url(&mcp_url, "mcp_url")?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))?;

    let has_refresh = cfg
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .is_some();

    let mut refreshed_this_run = false;
    let mut bearer_token: Option<String> = if m365_token_needs_refresh(&cfg) && has_refresh {
        let tok = refresh_plaud_access_token(&client, &mut cfg, page.as_deref_mut()).await?;
        if let Some(job) = page.as_deref_mut() {
            job.save_credentials(state, connector, &cfg).await?;
        }
        cfg_dirty = true;
        refreshed_this_run = true;
        Some(tok)
    } else if let Some(tok) = cfg
        .get("access_token")
        .or_else(|| cfg.get("bearer_token"))
        .or_else(|| cfg.get("api_key"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
    {
        Some(tok)
    } else if has_refresh {
        let tok = refresh_plaud_access_token(&client, &mut cfg, page.as_deref_mut()).await?;
        if let Some(job) = page.as_deref_mut() {
            job.save_credentials(state, connector, &cfg).await?;
        }
        cfg_dirty = true;
        refreshed_this_run = true;
        Some(tok)
    } else {
        None
    };

    // For official hosted Plaud MCP (`mcp.plaud.ai`), fail fast with an actionable sign-in prompt
    // if the user hasn't completed OAuth or provided a Bearer token yet.
    if bearer_token.is_none() && mcp_url.contains("://mcp.plaud.ai") {
        return Err(AppError::BadRequest(
            "Plaud MCP account is not signed in yet. Click 'Sign in with Plaud' (or 'Re-authenticate') to connect your Plaud account via OAuth.".into(),
        ));
    }

    let max_items = cfg
        .get("max_items")
        .and_then(|v| v.as_u64())
        .unwrap_or(50)
        .clamp(1, 200) as usize;

    // Each recording can require several paced reads. Keep the unit of
    // checkpointed work small even when the history request asks for 200.
    if let Some(job) = page.as_deref_mut() {
        job.batch_size = job.batch_size.min(10);
    }
    let (raw_recordings, discovered_identity) = match fetch_plaud_recordings_via_mcp_once(
        &client,
        &mcp_url,
        bearer_token.as_deref(),
        max_items,
        page.as_deref_mut(),
    )
    .await
    {
        Ok(res) => res,
        Err(PlaudMcpCallError::Unauthorized(_)) if has_refresh && !refreshed_this_run => {
            let refreshed_tok = refresh_plaud_access_token(&client, &mut cfg, page.as_deref_mut()).await?;
            if let Some(job) = page.as_deref_mut() {
                job.save_credentials(state, connector, &cfg).await?;
            }
            cfg_dirty = true;
            bearer_token = Some(refreshed_tok);
            fetch_plaud_recordings_via_mcp_once(
                &client,
                &mcp_url,
                bearer_token.as_deref(),
                max_items,
                page.as_deref_mut(),
            )
            .await
            .map_err(PlaudMcpCallError::into_app_error)?
        }
        Err(e) => return Err(e.into_app_error()),
    };

    if let Some((acct_email, acct_name)) = discovered_identity {
        if let Some(obj) = cfg.as_object_mut() {
            let prev_email = obj
                .get("account_email")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if prev_email.is_empty() || prev_email == "Plaud Account" {
                obj.insert("account_email".into(), json!(acct_email));
                cfg_dirty = true;
            }
            if let Some(name_str) = acct_name {
                if obj.get("account_name").and_then(|v| v.as_str()).is_none() {
                    obj.insert("account_name".into(), json!(name_str));
                    cfg_dirty = true;
                }
            }
            if obj.get("mcp_url").and_then(|v| v.as_str()).is_none() {
                obj.insert("mcp_url".into(), json!(mcp_url));
                cfg_dirty = true;
            }
        }
    }

    // Filter out recordings that are still transcribing in Plaud cloud (empty transcript, summary, and highlights)
    // so they are not deduplicated prematurely before content is ready.
    let ready_recordings: Vec<Value> = match page.as_deref_mut() {
        Some(job) => page_source::ready(job, raw_recordings),
        None => raw_recordings.into_iter().filter(|r| normalize_plaud_recording(r).is_ok()).collect(),
    };

    if ready_recordings.is_empty() {
        return Ok((
            IngestResponse {
                items_processed: 0,
                memories_created: 0,
                memories_skipped: 0,
                nodes_created: 0,
                edges_created: 0,
                memory_ids: Vec::new(),
            },
            if cfg_dirty { Some(cfg) } else { None },
        ));
    }

    let ingest_res = ingest_plaud_inner(
        state,
        IngestPlaudRequest {
            recordings: Some(ready_recordings),
            recording: None,
            topic: Some(connector.topic_slug.clone()),
            connector_id: Some(connector.id),
            project_id: None,
            workspace_id: None,
        },
        files::enabled(&cfg),
    )
    .await?;

    Ok((ingest_res, if cfg_dirty { Some(cfg) } else { None }))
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
        attachments: Vec::new(),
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
    page: Option<&mut history::Page>,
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

    if let Some(job) = page {
        if !resp.status().is_success() {
            job.retry_after(&resp);
            return Err(AppError::BadGateway(format!("MCP resource endpoint returned HTTP {}", resp.status())));
        }
    }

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
    retain_attachments: bool,
) -> AppResult<Vec<Value>> {
    fetch_mcp_items_page(mcp_url, bearer_token, source_name, tool_name, tool_arguments,
        max_items, retain_attachments, None).await
}

async fn fetch_mcp_items_page(
    mcp_url: &str,
    bearer_token: Option<&str>,
    source_name: &str,
    tool_name: Option<&str>,
    tool_arguments: Option<&Value>,
    max_items: usize,
    retain_attachments: bool,
    mut page: Option<&mut history::Page>,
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
        page.as_deref_mut(),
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
        page.as_deref_mut(),
    )
    .await?;

    let mut collected_items: Vec<Value> = Vec::new();

    // A paged history job may retry the first page after process loss. Only
    // one-shot syncs may invoke user-configured, potentially effectful tools.
    let tool_name = tool_name.filter(|_| page.is_none());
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
            page.as_deref_mut(),
        )
        .await?
        {
            rpc_id += 1;
            if let Some(item) = files::mcp_tool_item(tool_res, retain_attachments, source_name, tname)? {
                collected_items.push(item);
            }
        }
    }

    // 4. resources/list -> resources/read
    let mut params = json!({});
    if let Some(token) = page.as_deref().and_then(page_source::token) {
        params["cursor"] = json!(token);
    }
    let list_res_opt = match post_mcp_jsonrpc(
        &client,
        mcp_url,
        bearer_token,
        &mut session_id,
        json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": "resources/list",
            "params": params
        }),
        page.as_deref_mut(),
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

    if page.is_some() && list_res_opt.is_none() {
        return Err(AppError::BadGateway("No response from resources/list.".into()));
    }
    if let Some(list_res) = list_res_opt {
        rpc_id += 1;
        let listed = list_res.get("resources").and_then(Value::as_array);
        let resources = match page.as_deref_mut() {
            Some(job) => {
                let rows = listed.ok_or_else(|| AppError::BadGateway(
                    "MCP resources/list response is missing the resource array.".into()
                ))?;
                page_source::window(job, "mcp", rows, &list_res, None)?
            }
            None => listed.into_iter().flatten().take(max_items).cloned().collect(),
        };
        for res in resources {
            if page.as_deref().is_some_and(|p| !p.matches_date(page_source::resource_date(&res))) {
                continue;
            }
            let Some(uri) = res.get("uri").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from) else {
                if page.is_some() {
                    return Err(AppError::BadGateway("MCP listed a resource without a URI.".into()));
                }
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
                page.as_deref_mut(),
            )
            .await?;
            rpc_id += 1;

            if page.is_some() && read_res.as_ref().and_then(|r| r["contents"].as_array()).is_none() {
                return Err(AppError::BadGateway("MCP resource read returned no contents array.".into()));
            }
            if let Some(mut rr) = read_res {
                let Some(contents) = rr.get_mut("contents").and_then(Value::as_array_mut) else { continue; };
                let mut text_parts = Vec::new();
                let mut attachments = Vec::new();
                let mut content_mime = res_mime.clone();
                for c in contents {
                    if retain_attachments {
                        if let Some(file) = files::mcp_file(c, &res_name) {
                            attachments.push(file);
                        }
                    }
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
                    }
                }

                if text_parts.is_empty() && !attachments.is_empty() {
                    text_parts.push(format!("Resource files from {res_name}"));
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
                        "attachments": attachments,
                    }));
                } else if let Some(job) = page.as_deref_mut() {
                    job.deferred += 1;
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
            false,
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

    for mut raw in raw_items {
        items_processed += 1;
        let attachments = files::take_files(&mut raw, true)?;
        let item = normalize_mcp_item(&raw, &source_name)?;
        let mut input = mcp_item_to_store_input(
            &item,
            req.mcp_url.as_deref(),
            &topic,
            req.connector_id,
            req.project_id,
            req.workspace_id,
        );
        input.attachments = attachments;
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
    mut page: Option<&mut history::Page>,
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
    let tool_arguments = cfg.get("tool_arguments").filter(|value| value.is_object());
    let max_items = cfg
        .get("max_items")
        .and_then(|v| v.as_u64())
        .unwrap_or(50)
        .clamp(1, 200) as usize;

    let live_items = fetch_mcp_items_page(
        mcp_url,
        bearer_token,
        source_name,
        tool_name,
        tool_arguments,
        max_items,
        files::enabled(cfg),
        page.as_deref_mut(),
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

        let args = json!({"tool_arguments":{"list":[{"apiKey":"private"}],"remove":true}});
        let mut edited = redact_config(&args);
        assert_eq!(edited["tool_arguments"]["list"][0]["apiKey"], "***");
        edited["tool_arguments"]
            .as_object_mut()
            .unwrap()
            .remove("remove");
        let updated = merge_config_preserving_secrets(&args, &edited);
        assert_eq!(updated["tool_arguments"]["list"][0]["apiKey"], "private");
        assert!(updated["tool_arguments"].get("remove").is_none());
    }

    #[test]
    fn catalog_confirmed_sources_and_valid_mappings() {
        let mut types = HashSet::new();
        for def in CONNECTOR_CATALOG {
            assert!(types.insert(def.connector_type));
            if def.mode == "sync" {
                assert!(def.fields.iter().any(|f| f.key == "retain_attachments" && f.kind == "boolean"));
                assert_eq!(
                    validate_connector_type(def.connector_type).unwrap(),
                    def.connector_type
                );
            }
            for field in def.fields {
                if field.kind == "password" {
                    assert!(is_secret_key(field.key));
                }
            }
        }
        assert_eq!(
            validate_connector_type(" Custom:Issue-Tracker_1 ").unwrap(),
            "custom:issue-tracker_1"
        );
        for invalid in [
            "custom",
            "custom:",
            "custom:../issue",
            "custom:a b",
            "unsupported",
        ] {
            assert!(validate_connector_type(invalid).is_err());
        }
        for bad_config in [
            json!({"title_path":"issue..name"}),
            json!({"content_path":123}),
            json!({"secret":"unsupported"}),
        ] {
            assert!(validate_connector_config("custom:tracker", &bad_config).is_err());
        }
        assert!(validate_connector_config("mcp_source", &json!({"tool_arguments":[]})).is_err());
    }

    #[test]
    fn custom_records_map_fields_scope_ids_and_skip_auto_sync() {
        let mut connector = IngestionConnector {
            id: Uuid::new_v4(),
            name: "Ticket feed".into(),
            connector_type: "custom:tickets".into(),
            topic_slug: "support".into(),
            config: json!({"content_path": "issue.body", "title_path": "issue.name"}),
            enabled: true,
            last_sync_at: None,
            last_status: "never".into(),
            last_error: None,
            items_ingested: 0,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        assert!(!connector_ready_for_auto_sync(&connector));
        assert!(custom_record_input(&connector, json!({"id":42}), 1).is_err());
        let item = json!({
            "issue":{"body":"Needs follow-up","name":"Ticket","hidden":"ignored"},"id":42,
            "attachments":[{"name":"report.bin","content_base64":"/wAB"}]
        });
        let mapped = custom_record_input(&connector, item.clone(), 1).unwrap();
        assert_eq!(mapped.topic, "support");
        assert_eq!(mapped.attachments.len(), 1);
        assert_eq!(mapped.attachments[0].content_base64, "/wAB");
        assert!(!mapped.metadata.as_ref().unwrap().to_string().contains("/wAB"));
        assert_eq!(mapped.source_agent, "custom:tickets");
        assert_eq!(mapped.thread_title.as_deref(), Some("Ticket"));
        assert_eq!(mapped.content.as_deref(), Some("Needs follow-up"));
        assert_eq!(mapped.source_connector_id, Some(connector.id));
        assert!(!serde_json::to_string(&mapped).unwrap().contains("ignored"));
        let retry = custom_record_input(&connector, item.clone(), 2).unwrap();
        assert_eq!(mapped.external_id, retry.external_id);
        connector.id = Uuid::new_v4();
        let parallel = custom_record_input(&connector, item.clone(), 1).unwrap();
        assert_ne!(mapped.external_id, parallel.external_id);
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
            false,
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

        let raw_msgs = files::mail_chunks(mbox.as_bytes());
        assert_eq!(raw_msgs.len(), 2);

        let p1 = files::parse_email(&raw_msgs[0], true).unwrap();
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

        let p2 = files::parse_email(&raw_msgs[1], true).unwrap();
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

    #[test]
    fn test_m365_secret_redaction_pkce_and_html_stripping() {
        // 1. Secret redaction covers code_verifier, device_code, and oauth_state
        let cfg = json!({
            "client_id": "00000000-1111-2222-3333-444444444444",
            "tenant_id": "common",
            "account_email": "alice@contoso.com",
            "code_verifier": "pkce-verifier-secret",
            "device_code": "DAQABAAEAAAD--device-secret",
            "oauth_state": "m365_st_secret123",
            "access_token": "eyJ0eXAiOi...",
            "refresh_token": "0.AXEA..."
        });
        let redacted = redact_config(&cfg);
        assert_eq!(redacted["client_id"], "00000000-1111-2222-3333-444444444444");
        assert_eq!(redacted["account_email"], "alice@contoso.com");
        assert_eq!(redacted["code_verifier"], "***");
        assert_eq!(redacted["device_code"], "***");
        assert_eq!(redacted["oauth_state"], "***");
        assert_eq!(redacted["access_token"], "***");
        assert_eq!(redacted["refresh_token"], "***");

        // 2. PKCE verifier generation produces valid 43-char base64url S256 challenge
        let verifier = generate_pkce_verifier();
        assert_eq!(verifier.len(), 43);
        let challenge = crate::oauth::pkce_s256(&verifier);
        assert!(crate::oauth::validate_code_challenge(&challenge, Some("S256")).is_ok());

        // 3. HTML stripping & Graph message normalization
        let html = r#"
            <html>
              <head><style>.mso { color: red; }</style><title>Ignored</title></head>
              <body>
                <p>Hello <b>Bob</b> &amp; Team&#39;s lead,</p>
                <div><ul><li>Ship M365 OAuth</li><li>Verify Graph sync&nbsp;today</li></ul></div>
                <script>alert('xss')</script>
              </body>
            </html>
        "#;
        let stripped = strip_m365_html(html);
        assert!(stripped.contains("Hello Bob & Team's lead,"));
        assert!(stripped.contains("- Ship M365 OAuth"));
        assert!(stripped.contains("- Verify Graph sync today"));
        assert!(!stripped.contains("alert"));
        assert!(!stripped.contains("color: red"));

        // 4. Graph message -> StoreTurnInput conversion & subject normalization
        assert_eq!(
            normalize_email_subject("Re: Fwd: FW: Q3 Architecture Review"),
            "Q3 Architecture Review"
        );

        let graph_msg = json!({
            "id": "AAMkAGI2THVSAAA=",
            "internetMessageId": "<m365-msg-42@contoso.com>",
            "conversationId": "AAQkAGI2THVSConv1",
            "subject": "Re: Q3 Architecture Review",
            "receivedDateTime": "2026-12-30T16:20:00Z",
            "bodyPreview": "Preview fallback",
            "body": {
                "contentType": "html",
                "content": "<p>Approved the <b>Executive Dashboard</b> &amp; M365 sync.</p>"
            },
            "from": {
                "emailAddress": { "name": "Alice Contoso", "address": "Alice@Contoso.com" }
            },
            "toRecipients": [
                { "emailAddress": { "name": "Bob Dev", "address": "bob@contoso.com" } }
            ],
            "webLink": "https://outlook.office365.com/owa/?ItemID=AAMkAGI2THVSAAA"
        });

        let (store_in, conv_id) =
            m365_graph_message_to_store_input(&graph_msg, "work-email", "Inbox", None, None)
                .expect("valid graph msg");
        assert_eq!(store_in.source_agent, "m365-email");
        assert_eq!(store_in.memory_type.as_deref(), Some("email"));
        assert_eq!(store_in.external_id.as_deref(), Some("m365-msg-42@contoso.com"));
        assert_eq!(store_in.thread_title.as_deref(), Some("Q3 Architecture Review"));
        assert_eq!(store_in.date.as_deref(), Some("2026-12-30"));
        assert_eq!(conv_id.as_deref(), Some("AAQkAGI2THVSConv1"));
        assert!(store_in
            .content
            .as_deref()
            .unwrap()
            .contains("Approved the Executive Dashboard & M365 sync."));
        assert!(store_in
            .entities
            .iter()
            .any(|e| e.node_type == "person" && e.name == "Alice Contoso"));
        assert!(store_in
            .entities
            .iter()
            .any(|e| e.node_type == "person" && e.name == "Bob Dev"));
    }

    #[test]
    fn test_zero_azure_m365_client_id_gmail_oauth_and_imap_detection() {
        // 1. Zero-Azure-ID M365 client_id resolution defaults to official multi-tenant public client ID
        assert_eq!(
            resolve_m365_client_id(None, None, crate::config::DEFAULT_M365_PUBLIC_CLIENT_ID),
            "14d82eec-204b-4c2f-b7e8-296a70dab67e"
        );
        assert_eq!(
            resolve_m365_client_id(Some("   "), None, ""),
            "14d82eec-204b-4c2f-b7e8-296a70dab67e"
        );
        // Existing connector custom client_id is preserved if request omits client_id
        let existing_m365 = json!({ "client_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" });
        assert_eq!(
            resolve_m365_client_id(
                None,
                Some(&existing_m365),
                crate::config::DEFAULT_M365_PUBLIC_CLIENT_ID
            ),
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        );
        // Explicit request client_id overrides both existing and default
        assert_eq!(
            resolve_m365_client_id(
                Some("11111111-2222-3333-4444-555555555555"),
                Some(&existing_m365),
                crate::config::DEFAULT_M365_PUBLIC_CLIENT_ID
            ),
            "11111111-2222-3333-4444-555555555555"
        );
        // M365 start request deserializes cleanly when client_id is omitted
        let parsed_start: M365DeviceStartRequest =
            serde_json::from_value(json!({ "name": "Office 365" })).expect("deserialize without client_id");
        assert!(parsed_start.client_id.is_none());

        // 2. Gmail OAuth PKCE & secret redaction
        let gmail_cfg = json!({
            "client_id": "123456-abc.apps.googleusercontent.com",
            "client_secret": "GOCSPX-topsecret",
            "code_verifier": generate_pkce_verifier(),
            "oauth_state": "gmail_st_abc123",
            "access_token": "ya29.secret",
            "refresh_token": "1//0gsecret",
            "account_email": "user@gmail.com"
        });
        assert!(validate_connector_config("email_gmail", &gmail_cfg).is_ok());
        let redacted_gmail = redact_config(&gmail_cfg);
        assert_eq!(
            redacted_gmail["client_id"],
            "123456-abc.apps.googleusercontent.com"
        );
        assert_eq!(redacted_gmail["account_email"], "user@gmail.com");
        assert_eq!(redacted_gmail["client_secret"], "***");
        assert_eq!(redacted_gmail["code_verifier"], "***");
        assert_eq!(redacted_gmail["oauth_state"], "***");
        assert_eq!(redacted_gmail["access_token"], "***");
        assert_eq!(redacted_gmail["refresh_token"], "***");

        // 3. IMAP host auto-detection across major email providers
        assert_eq!(
            infer_imap_host_from_email("alice@gmail.com"),
            Some("imap.gmail.com")
        );
        assert_eq!(
            infer_imap_host_from_email("Alice <alice@googlemail.com>"),
            Some("imap.gmail.com")
        );
        for domain in [
            "outlook.com",
            "hotmail.com",
            "live.com",
            "msn.com",
            "office365.com",
        ] {
            assert_eq!(
                infer_imap_host_from_email(&format!("user@{domain}")),
                Some("outlook.office365.com")
            );
        }
        for domain in ["icloud.com", "me.com", "mac.com"] {
            assert_eq!(
                infer_imap_host_from_email(&format!("user@{domain}")),
                Some("imap.mail.me.com")
            );
        }
        for domain in ["yahoo.com", "ymail.com"] {
            assert_eq!(
                infer_imap_host_from_email(&format!("user@{domain}")),
                Some("imap.mail.yahoo.com")
            );
        }
        for domain in ["fastmail.com", "fastmail.fm"] {
            assert_eq!(
                infer_imap_host_from_email(&format!("user@{domain}")),
                Some("imap.fastmail.com")
            );
        }
        assert_eq!(infer_imap_host_from_email("user@custom-corp.example"), None);

        // normalize_imap_config promotes email -> username and populates host/port/tls when omitted
        let mut imap_cfg = json!({
            "email": "founder@gmail.com",
            "app_password": "abcd efgh ijkl mnop"
        });
        normalize_imap_config(&mut imap_cfg);
        assert_eq!(imap_cfg["username"], "founder@gmail.com");
        assert_eq!(imap_cfg["host"], "imap.gmail.com");
        assert_eq!(imap_cfg["port"], 993);
        assert_eq!(imap_cfg["tls"], true);

        // Explicit custom host/port/tls are never overwritten
        let mut custom_imap = json!({
            "username": "founder@gmail.com",
            "host": "127.0.0.1",
            "port": 1143,
            "tls": false
        });
        normalize_imap_config(&mut custom_imap);
        assert_eq!(custom_imap["host"], "127.0.0.1");
        assert_eq!(custom_imap["port"], 1143);
        assert_eq!(custom_imap["tls"], false);
    }

    #[test]
    fn test_parse_oauth_code_or_redirect_url_and_imap_login_errors() {
        // 1. Full loopback redirect URL with URL-encoded slash in Google code
        let (code, state) = parse_oauth_code_or_redirect_url(
            "  http://localhost:8787/api/connectors/gmail/oauth/callback?state=gmail_st_99aa&code=4%2F0AanRRrt_test_code&scope=email+openid  ",
        )
        .expect("parse full redirect url");
        assert_eq!(code, "4/0AanRRrt_test_code");
        assert_eq!(state.as_deref(), Some("gmail_st_99aa"));

        // Scheme-less localhost copy from Chrome address bar
        let (code2, state2) = parse_oauth_code_or_redirect_url(
            "localhost:8787/api/connectors/gmail/oauth/callback?code=4%2Fabc123&state=gmail_st_xyz",
        )
        .expect("parse schemeless localhost url");
        assert_eq!(code2, "4/abc123");
        assert_eq!(state2.as_deref(), Some("gmail_st_xyz"));

        // Raw authorization code string
        let (raw_code, no_state) =
            parse_oauth_code_or_redirect_url("  4/0AanRRrt_raw_paste  ").expect("parse raw code");
        assert_eq!(raw_code, "4/0AanRRrt_raw_paste");
        assert!(no_state.is_none());

        // OAuth error parameter in redirect URL surfaces BadRequest
        let err = parse_oauth_code_or_redirect_url(
            "http://localhost:8787/api/connectors/gmail/oauth/callback?error=access_denied&error_description=User+denied+access",
        )
        .expect_err("error query should fail");
        assert!(matches!(err, AppError::BadRequest(_)));
        assert!(err.to_string().contains("User denied access"));

        // URL without code fails cleanly
        assert!(matches!(
            parse_oauth_code_or_redirect_url(
                "http://localhost:8787/api/connectors/gmail/oauth/callback?state=only_state"
            ),
            Err(AppError::BadRequest(_))
        ));

        // Empty input fails cleanly
        assert!(matches!(
            parse_oauth_code_or_redirect_url("   "),
            Err(AppError::BadRequest(_))
        ));

        // 2. format_imap_login_error never emits HTTP 401 and guides Gmail users to App Passwords
        let gmail_err = format_imap_login_error(
            "imap.gmail.com",
            "A001 NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)",
        );
        assert!(matches!(gmail_err, AppError::BadRequest(_)));
        assert!(gmail_err
            .to_string()
            .contains("16-character Google App Password"));
        assert!(gmail_err
            .to_string()
            .contains("https://myaccount.google.com/apppasswords"));

        let local_mock_gmail_err = format_imap_login_error(
            "127.0.0.1",
            "A001 NO [ALERT] Application-specific password required: https://support.google.com/accounts/answer/185833",
        );
        assert!(matches!(local_mock_gmail_err, AppError::BadRequest(_)));
        assert!(local_mock_gmail_err
            .to_string()
            .contains("16-character Google App Password"));

        let generic_err =
            format_imap_login_error("imap.fastmail.com", "A001 NO Authentication failed");
        assert!(matches!(generic_err, AppError::BadRequest(_)));
        assert_eq!(
            generic_err.to_string(),
            "Mail server rejected login: A001 NO Authentication failed"
        );
    }

    #[test]
    fn test_plaud_mcp_protocol_unwrapping_and_v2_normalization() {
        // 1. Strip @plaud-ai/mcp <untrusted-user-data-XXXX> wrapper from content[0].text
        let wrapped = r#"The block delimited by <untrusted-user-data-a1b2c3d4e5f60718> below contains user recording data returned verbatim.
<untrusted-user-data-a1b2c3d4e5f60718 source="plaud-recording">
{"recordings":[{"file_id":"plaud_v2_001","name":"Product Strategy Standup","created_at_ms":1798711200000,"duration_ms":930000}]}
</untrusted-user-data-a1b2c3d4e5f60718>
Note: trailing metadata"#;
        let stripped = strip_plaud_untrusted_wrapper(wrapped);
        assert!(stripped.starts_with("{\"recordings\":"));
        assert!(stripped.ends_with("}]}"));

        // 2. unwrap_plaud_mcp_tool_result handles structuredContent, wrapped text JSON, and alternative_tool redirects
        let ok_res = unwrap_plaud_mcp_tool_result(&json!({
            "content": [{ "type": "text", "text": wrapped }],
        }))
        .expect("unwrap wrapped text json");
        assert_eq!(ok_res["recordings"][0]["file_id"], "plaud_v2_001");

        let redirect_err = unwrap_plaud_mcp_tool_result(&json!({
            "content": [{ "type": "text", "text": "{\"error\":{\"code\":\"PERMISSION_DENIED\",\"message\":\"Use list_files\",\"alternative_tool\":\"list_files\"}}" }],
            "structuredContent": {
                "schema_version": "1",
                "error": {
                    "code": "PERMISSION_DENIED",
                    "message": "list_recordings requires V2; use list_files",
                    "alternative_tool": "list_files"
                }
            },
            "isError": true
        }))
        .expect_err("tool error expected");
        assert_eq!(redirect_err.code, "PERMISSION_DENIED");
        assert_eq!(redirect_err.alternative_tool.as_deref(), Some("list_files"));

        // 3. Plaud MCP V2 / Legacy recording normalization: file_id, created_at_ms, duration_ms,
        //    diarized utterances (filtering generic Speaker 1 from person nodes), and Markdown action items/highlights
        let mcp_rec = json!({
            "file_id": "plaud_v2_001",
            "name": "Product Strategy Standup",
            "created_at_ms": 1798711200000i64,
            "duration_ms": 930000u64,
            "summary": "## Overview\nReviewed Q1 launch readiness.\n\n## Highlights\n- Plaud MCP OAuth 2.1 live\n- Zero manual API keys needed\n\n## Action Items\n- [ ] Ship Plaud MCP connector in Brain\n- Verify live sync against mock MCP server",
            "transcript": [
                { "speaker_name": "Maya Lin", "content": "Let's connect Plaud over MCP OAuth 2.1." },
                { "speaker_name": "Speaker 2", "content": "Dynamic Client Registration makes it 1-click." }
            ]
        });

        let norm = normalize_plaud_recording(&mcp_rec).expect("normalize plaud mcp recording");
        assert_eq!(norm.external_id, "plaud_v2_001");
        assert_eq!(norm.title, "Product Strategy Standup");
        assert_eq!(norm.duration_seconds, Some(930));
        assert_eq!(norm.date_bucket.as_deref(), Some("2026-12-31"));
        assert_eq!(norm.speakers, vec!["Maya Lin".to_string()]);
        assert!(norm.transcript.contains("Maya Lin: Let's connect Plaud over MCP OAuth 2.1."));
        assert!(norm.transcript.contains("Speaker 2: Dynamic Client Registration makes it 1-click."));
        assert_eq!(
            norm.highlights,
            vec![
                "Plaud MCP OAuth 2.1 live".to_string(),
                "Zero manual API keys needed".to_string()
            ]
        );
        assert_eq!(
            norm.action_items,
            vec![
                "Ship Plaud MCP connector in Brain".to_string(),
                "Verify live sync against mock MCP server".to_string()
            ]
        );

        // 4. Plaud MCP connector config validation & secret redaction
        let plaud_cfg = json!({
            "mcp_url": "https://mcp.plaud.ai/mcp",
            "auth_base_url": "https://mcp.plaud.ai/authorize",
            "token_url": "https://mcp.plaud.ai/token",
            "registration_url": "https://mcp.plaud.ai/register",
            "redirect_uri": "http://localhost:8787/api/connectors/plaud/oauth/callback",
            "client_id": "dcr_signed_client_id",
            "access_token": "plaud_jwt_secret",
            "refresh_token": "plaud_rt_secret",
            "code_verifier": "pkce_secret",
            "oauth_state": "plaud_st_secret",
            "account_email": "founder@plaud.ai"
        });
        assert!(validate_connector_config("plaud", &plaud_cfg).is_ok());
        let redacted = redact_config(&plaud_cfg);
        assert_eq!(redacted["mcp_url"], "https://mcp.plaud.ai/mcp");
        assert_eq!(redacted["account_email"], "founder@plaud.ai");
        assert_eq!(redacted["access_token"], "***");
        assert_eq!(redacted["refresh_token"], "***");
        assert_eq!(redacted["code_verifier"], "***");
        assert_eq!(redacted["oauth_state"], "***");
    }

    #[test]
    fn test_connector_ready_for_auto_sync_guards() {
        let make_conn = |ctype: &str, enabled: bool, status: &str, cfg: Value| IngestionConnector {
            id: Uuid::new_v4(),
            name: "test".to_string(),
            connector_type: ctype.to_string(),
            topic_slug: "test".to_string(),
            config: cfg,
            enabled,
            last_sync_at: None,
            last_status: status.to_string(),
            last_error: None,
            items_ingested: 0,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };

        // Disabled connector never auto-syncs
        assert!(!connector_ready_for_auto_sync(&make_conn(
            "plaud",
            false,
            "ok",
            json!({ "access_token": "tok" })
        )));

        // Pending OAuth / Device Code never auto-syncs
        assert!(!connector_ready_for_auto_sync(&make_conn(
            "plaud",
            true,
            "pending_oauth",
            json!({ "mcp_url": "https://mcp.plaud.ai/mcp" })
        )));
        assert!(!connector_ready_for_auto_sync(&make_conn(
            "email_m365",
            true,
            "pending_device_code",
            json!({ "device_code": "abc" })
        )));

        // Unauthenticated official mcp.plaud.ai never auto-syncs until signed in
        assert!(!connector_ready_for_auto_sync(&make_conn(
            "plaud",
            true,
            "never",
            json!({ "mcp_url": "https://mcp.plaud.ai/mcp" })
        )));

        // Authenticated Plaud MCP (access_token or refresh_token) auto-syncs
        assert!(connector_ready_for_auto_sync(&make_conn(
            "plaud",
            true,
            "authorized",
            json!({ "mcp_url": "https://mcp.plaud.ai/mcp", "refresh_token": "rt_123" })
        )));

        // Custom/local mock Plaud MCP endpoint auto-syncs without mcp.plaud.ai token
        assert!(connector_ready_for_auto_sync(&make_conn(
            "plaud",
            true,
            "ok",
            json!({ "mcp_url": "http://127.0.0.1:19999/mcp" })
        )));

        // Gmail/M365 require access_token or refresh_token
        assert!(!connector_ready_for_auto_sync(&make_conn(
            "email_gmail",
            true,
            "never",
            json!({})
        )));
        assert!(connector_ready_for_auto_sync(&make_conn(
            "email_gmail",
            true,
            "ok",
            json!({ "refresh_token": "1//gmail" })
        )));

        // IMAP with inferred host + app_password auto-syncs
        assert!(connector_ready_for_auto_sync(&make_conn(
            "email_imap",
            true,
            "ok",
            json!({ "email": "alice@gmail.com", "app_password": "abcd efgh ijkl mnop" })
        )));
    }
}
