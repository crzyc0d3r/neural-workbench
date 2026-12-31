use axum::{
    extract::{Path, State},
    http::{header, HeaderMap},
    Json,
};
use chrono::{DateTime, Duration, Utc};
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use uuid::Uuid;

use crate::{
    config::AuthMode,
    error::{AppError, AppResult},
    models::ApiKeyDto,
    AppState,
};

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub enum AuthPrincipal {
    LocalOpen,
    AdminSession,
    ApiKey { scopes: Vec<String> },
    OAuthAccess { client_id: String, scopes: Vec<String> },
}

impl AuthPrincipal {
    pub fn is_admin(&self) -> bool {
        match self {
            AuthPrincipal::LocalOpen | AuthPrincipal::AdminSession => true,
            AuthPrincipal::ApiKey { scopes } => scopes.iter().any(|s| s == "admin"),
            AuthPrincipal::OAuthAccess { .. } => false,
        }
    }

    pub fn has_mcp_scope(&self) -> bool {
        match self {
            AuthPrincipal::LocalOpen | AuthPrincipal::AdminSession => true,
            AuthPrincipal::ApiKey { scopes } => {
                scopes.iter().any(|s| s == "mcp" || s == "admin")
            }
            AuthPrincipal::OAuthAccess { scopes, .. } => {
                scopes.iter().any(|s| s == "mcp" || s == "read" || s == "write")
            }
        }
    }
}

#[derive(Default)]
pub struct WsTicketStore {
    tickets: Mutex<HashMap<String, DateTime<Utc>>>,
}

impl WsTicketStore {
    pub fn issue(&self) -> String {
        let raw = random_token("brn_wst_", 24);
        let hash = sha256_hex(&raw);
        let now = Utc::now();
        let exp = now + Duration::seconds(30);
        if let Ok(mut guard) = self.tickets.lock() {
            guard.retain(|_, v| *v > now);
            guard.insert(hash, exp);
        }
        raw
    }

    pub fn consume(&self, raw: &str) -> bool {
        let hash = sha256_hex(raw);
        let now = Utc::now();
        if let Ok(mut guard) = self.tickets.lock() {
            guard.retain(|_, v| *v > now);
            if let Some(exp) = guard.remove(&hash) {
                return exp > now;
            }
        }
        false
    }
}

pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

/// Constant-time string comparison via SHA-256 digest XOR fold (no length leak).
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let da = Sha256::digest(a.as_bytes());
    let db = Sha256::digest(b.as_bytes());
    let mut diff: u8 = 0;
    for (x, y) in da.iter().zip(db.iter()) {
        diff |= x ^ y;
    }
    diff == 0 && a.len() == b.len()
}

pub fn random_token(prefix: &str, bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    format!("{prefix}{}", hex::encode(buf))
}

pub fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let trimmed = raw.trim();
    if let Some(tok) = trimmed.strip_prefix("Bearer ") {
        let t = tok.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    } else if let Some(tok) = trimmed.strip_prefix("bearer ") {
        let t = tok.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    None
}

pub fn issue_session_token(passcode: &str) -> String {
    let exp = (Utc::now() + Duration::days(30)).timestamp();
    let payload = format!("brain-session:{exp}");
    let mut mac = HmacSha256::new_from_slice(passcode.as_bytes()).expect("HMAC key");
    mac.update(payload.as_bytes());
    let sig = hex::encode(mac.finalize().into_bytes());
    format!("brn_sess_{exp}_{sig}")
}

pub fn verify_session_token(passcode: Option<&str>, token: &str) -> bool {
    let Some(secret) = passcode.filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(rest) = token.strip_prefix("brn_sess_") else {
        return false;
    };
    let Some((exp_str, sig_hex)) = rest.split_once('_') else {
        return false;
    };
    let Ok(exp) = exp_str.parse::<i64>() else {
        return false;
    };
    if Utc::now().timestamp() > exp {
        return false;
    }
    let payload = format!("brain-session:{exp}");
    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(payload.as_bytes());
    let Ok(sig_bytes) = hex::decode(sig_hex) else {
        return false;
    };
    mac.verify_slice(&sig_bytes).is_ok()
}

#[derive(sqlx::FromRow)]
struct ApiKeyAuthRow {
    id: Uuid,
    scopes: Vec<String>,
}

#[derive(sqlx::FromRow)]
struct OAuthTokenAuthRow {
    client_id: String,
    scope: String,
}

pub async fn verify_token_principal(
    state: &AppState,
    token: &str,
) -> AppResult<Option<AuthPrincipal>> {
    if verify_session_token(state.config.admin_passcode.as_deref(), token) {
        return Ok(Some(AuthPrincipal::AdminSession));
    }

    let hash = sha256_hex(token);

    // Check API keys
    if let Some(row) = sqlx::query_as::<_, ApiKeyAuthRow>(
        "SELECT id, scopes FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL",
    )
    .bind(&hash)
    .fetch_optional(&state.pool)
    .await?
    {
        if let Err(e) = sqlx::query("UPDATE api_keys SET last_used_at = now() WHERE id = $1")
            .bind(row.id)
            .execute(&state.pool)
            .await
        {
            tracing::warn!(error = %e, key_id = %row.id, "Failed updating api_key last_used_at");
        }
        return Ok(Some(AuthPrincipal::ApiKey { scopes: row.scopes }));
    }

    // Check OAuth access tokens
    if let Some(row) = sqlx::query_as::<_, OAuthTokenAuthRow>(
        r#"
        SELECT client_id, scope
        FROM oauth_tokens
        WHERE token_hash = $1
          AND token_type = 'access'
          AND revoked_at IS NULL
          AND expires_at > now()
        "#,
    )
    .bind(&hash)
    .fetch_optional(&state.pool)
    .await?
    {
        let scopes: Vec<String> = row
            .scope
            .split_whitespace()
            .map(|s| s.to_lowercase())
            .collect();
        return Ok(Some(AuthPrincipal::OAuthAccess {
            client_id: row.client_id,
            scopes,
        }));
    }

    Ok(None)
}

pub async fn verify_token(state: &AppState, token: &str) -> AppResult<bool> {
    Ok(verify_token_principal(state, token).await?.is_some())
}

pub async fn require_auth(state: &AppState, headers: &HeaderMap) -> AppResult<AuthPrincipal> {
    if state.config.auth_mode == AuthMode::LocalOpen {
        if let Some(tok) = extract_bearer_token(headers) {
            if let Some(p) = verify_token_principal(state, &tok).await? {
                return Ok(p);
            }
        }
        return Ok(AuthPrincipal::LocalOpen);
    }
    let Some(tok) = extract_bearer_token(headers) else {
        return Err(AppError::Unauthorized("Missing Bearer token".into()));
    };
    let Some(principal) = verify_token_principal(state, &tok).await? else {
        return Err(AppError::Unauthorized(
            "Invalid or expired Bearer token".into(),
        ));
    };
    Ok(principal)
}

pub async fn require_mcp_auth(state: &AppState, headers: &HeaderMap) -> AppResult<AuthPrincipal> {
    let principal = require_auth(state, headers).await?;
    if !principal.has_mcp_scope() {
        return Err(AppError::Forbidden(
            "Token does not have 'mcp' scope".into(),
        ));
    }
    Ok(principal)
}

pub async fn require_admin(state: &AppState, headers: &HeaderMap) -> AppResult<AuthPrincipal> {
    let principal = require_auth(state, headers).await?;
    if !principal.is_admin() {
        return Err(AppError::Forbidden(
            "Admin privileges required for this endpoint".into(),
        ));
    }
    Ok(principal)
}

#[derive(Debug, Deserialize)]
pub struct LoginRequest {
    pub passcode: String,
}

#[derive(Debug, Serialize)]
pub struct LoginResponse {
    pub token: String,
    pub auth_mode: String,
    pub authenticated: bool,
}

pub async fn login_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<LoginRequest>,
) -> AppResult<Json<LoginResponse>> {
    let Some(ref expected) = state.config.admin_passcode else {
        return Err(AppError::Unauthorized(
            "ADMIN_PASSCODE is not configured on this server".into(),
        ));
    };
    if !constant_time_eq(&req.passcode, expected) {
        return Err(AppError::Unauthorized("Invalid admin passcode".into()));
    }
    let token = issue_session_token(expected);
    Ok(Json(LoginResponse {
        token,
        auth_mode: state.config.auth_mode.as_str().to_string(),
        authenticated: true,
    }))
}

pub async fn me_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    let authenticated = if state.config.auth_mode == AuthMode::LocalOpen {
        true
    } else if let Some(tok) = extract_bearer_token(&headers) {
        verify_token(&state, &tok).await.unwrap_or(false)
    } else {
        false
    };

    Ok(Json(json!({
        "auth_mode": state.config.auth_mode.as_str(),
        "authenticated": authenticated
    })))
}

pub async fn ws_ticket_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let ticket = state.ws_tickets.issue();
    Ok(Json(json!({
        "ticket": ticket,
        "expires_in": 30
    })))
}

pub async fn list_keys_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_admin(&state, &headers).await?;
    let keys = sqlx::query_as::<_, ApiKeyDto>(
        r#"
        SELECT id, name, key_prefix, scopes, created_at, last_used_at, revoked_at
        FROM api_keys
        ORDER BY created_at DESC
        "#,
    )
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({ "keys": keys })))
}

#[derive(Debug, Deserialize)]
pub struct CreateKeyRequest {
    pub name: String,
    pub scopes: Option<Vec<String>>,
}

pub async fn create_key_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateKeyRequest>,
) -> AppResult<Json<Value>> {
    require_admin(&state, &headers).await?;
    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("Key name is required".into()));
    }
    let scopes = req.scopes.unwrap_or_else(|| {
        vec!["mcp".to_string(), "api".to_string(), "admin".to_string()]
    });
    let raw_key = random_token("brn_", 24);
    let prefix: String = raw_key.chars().take(12).collect();
    let hash = sha256_hex(&raw_key);

    let key = sqlx::query_as::<_, ApiKeyDto>(
        r#"
        INSERT INTO api_keys (name, key_prefix, key_hash, scopes)
        VALUES ($1, $2, $3, $4)
        RETURNING id, name, key_prefix, scopes, created_at, last_used_at, revoked_at
        "#,
    )
    .bind(name)
    .bind(&prefix)
    .bind(&hash)
    .bind(&scopes)
    .fetch_one(&state.pool)
    .await?;

    Ok(Json(json!({
        "key": key,
        "api_key": raw_key,
        "plaintext_key": raw_key
    })))
}

pub async fn delete_key_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_admin(&state, &headers).await?;
    let updated = sqlx::query("UPDATE api_keys SET revoked_at = now() WHERE id = $1")
        .bind(id)
        .execute(&state.pool)
        .await?;

    if updated.rows_affected() == 0 {
        return Err(AppError::NotFound("API key not found".into()));
    }
    Ok(Json(json!({ "revoked": true, "id": id })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_session_token_roundtrip() {
        let tok = issue_session_token("super-secret-passcode");
        assert!(verify_session_token(Some("super-secret-passcode"), &tok));
        assert!(!verify_session_token(Some("wrong-secret-passcode"), &tok));
        assert!(!verify_session_token(None, &tok));
    }

    #[test]
    fn test_constant_time_eq() {
        assert!(constant_time_eq("abc123", "abc123"));
        assert!(!constant_time_eq("abc123", "abc124"));
        assert!(!constant_time_eq("abc123", "abc1234"));
    }

    #[test]
    fn test_ws_ticket_single_use() {
        let store = WsTicketStore::default();
        let t = store.issue();
        assert!(store.consume(&t));
        assert!(!store.consume(&t));
    }
}
