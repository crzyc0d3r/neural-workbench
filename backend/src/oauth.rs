use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{Html, IntoResponse, Redirect, Response},
    Form, Json,
};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use chrono::{Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{Postgres, Transaction};
use std::sync::Arc;

use crate::{
    auth::{constant_time_eq, random_token, sha256_hex},
    config::AuthMode,
    error::{AppError, AppResult},
    AppState,
};

fn base_url(state: &AppState, headers: &HeaderMap) -> String {
    if !state.config.public_url.is_empty()
        && !state.config.public_url.contains("localhost")
        && !state.config.public_url.contains("127.0.0.1")
    {
        return state.config.public_url.clone();
    }
    if let Some(host) = headers.get("host").and_then(|v| v.to_str().ok()) {
        let proto = headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("http");
        return format!("{proto}://{host}");
    }
    state.config.public_url.clone()
}

pub fn validate_redirect_uri(raw: &str) -> AppResult<url::Url> {
    let parsed = url::Url::parse(raw.trim())
        .map_err(|_| AppError::BadRequest("Invalid redirect_uri".into()))?;
    if parsed.fragment().is_some() {
        return Err(AppError::BadRequest(
            "redirect_uri must not contain a fragment".into(),
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| AppError::BadRequest("redirect_uri must include a host".into()))?;
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" => {
            let h = host.to_lowercase();
            if h == "localhost" || h == "127.0.0.1" || h == "[::1]" || h == "::1" {
                Ok(parsed)
            } else {
                Err(AppError::BadRequest(
                    "HTTP redirect_uri is only allowed for loopback hosts (localhost, 127.0.0.1, [::1])".into(),
                ))
            }
        }
        other => Err(AppError::BadRequest(format!(
            "Unsupported redirect_uri scheme: {other}"
        ))),
    }
}

pub fn validate_code_challenge(challenge: &str, method: Option<&str>) -> AppResult<()> {
    if method != Some("S256") {
        return Err(AppError::BadRequest(
            "code_challenge_method must be 'S256'".into(),
        ));
    }
    if challenge.len() != 43
        || !challenge
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(AppError::BadRequest(
            "code_challenge must be a 43-character base64url SHA-256 digest".into(),
        ));
    }
    Ok(())
}

/// RFC 9728 OAuth Protected Resource Metadata
pub async fn protected_resource_metadata(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let base = base_url(&state, &headers);
    Json(json!({
        "resource": format!("{base}/mcp"),
        "authorization_servers": [base],
        "bearer_methods_supported": ["header"],
        "scopes_supported": ["mcp", "read", "write"]
    }))
}

/// RFC 8414 OAuth Authorization Server Metadata
pub async fn authorization_server_metadata(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Json<Value> {
    let base = base_url(&state, &headers);
    Json(json!({
        "issuer": base,
        "authorization_endpoint": format!("{base}/oauth/authorize"),
        "token_endpoint": format!("{base}/oauth/token"),
        "registration_endpoint": format!("{base}/oauth/register"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none", "client_secret_post", "client_secret_basic"],
        "scopes_supported": ["mcp", "read", "write"]
    }))
}

#[derive(Debug, Deserialize)]
pub struct RegisterClientRequest {
    pub client_name: Option<String>,
    pub redirect_uris: Vec<String>,
    pub grant_types: Option<Vec<String>>,
    pub token_endpoint_auth_method: Option<String>,
}

/// RFC 7591 Dynamic Client Registration
pub async fn register_client(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RegisterClientRequest>,
) -> AppResult<(StatusCode, Json<Value>)> {
    if req.redirect_uris.is_empty() {
        return Err(AppError::BadRequest(
            "redirect_uris must contain at least one URI".into(),
        ));
    }
    for uri in &req.redirect_uris {
        validate_redirect_uri(uri)?;
    }

    let client_id = random_token("brn_cli_", 16);
    let client_name = req
        .client_name
        .unwrap_or_else(|| "MCP OAuth Client".to_string());
    let grant_types = req
        .grant_types
        .unwrap_or_else(|| vec!["authorization_code".into(), "refresh_token".into()]);
    let auth_method = req
        .token_endpoint_auth_method
        .unwrap_or_else(|| "none".to_string());

    let (client_secret, secret_hash) = if auth_method == "none" {
        (None, None)
    } else {
        let s = random_token("brn_sec_", 24);
        let h = sha256_hex(&s);
        (Some(s), Some(h))
    };

    sqlx::query(
        r#"
        INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, grant_types, token_endpoint_auth_method)
        VALUES ($1, $2, $3, $4, $5, $6)
        "#,
    )
    .bind(&client_id)
    .bind(&secret_hash)
    .bind(&client_name)
    .bind(&req.redirect_uris)
    .bind(&grant_types)
    .bind(&auth_method)
    .execute(&state.pool)
    .await?;

    let mut resp = json!({
        "client_id": client_id,
        "client_name": client_name,
        "redirect_uris": req.redirect_uris,
        "grant_types": grant_types,
        "token_endpoint_auth_method": auth_method,
        "client_id_issued_at": Utc::now().timestamp()
    });
    if let Some(sec) = client_secret {
        resp["client_secret"] = json!(sec);
    }

    Ok((StatusCode::CREATED, Json(resp)))
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct AuthorizeQuery {
    pub client_id: String,
    pub redirect_uri: String,
    pub response_type: Option<String>,
    pub scope: Option<String>,
    pub state: Option<String>,
    pub code_challenge: String,
    pub code_challenge_method: Option<String>,
    pub resource: Option<String>,
}

#[derive(sqlx::FromRow)]
struct OAuthClientRow {
    client_id: String,
    client_name: String,
    redirect_uris: Vec<String>,
    client_secret_hash: Option<String>,
    token_endpoint_auth_method: String,
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#x27;")
}

pub async fn authorize_get(
    State(state): State<Arc<AppState>>,
    Query(q): Query<AuthorizeQuery>,
) -> AppResult<Html<String>> {
    validate_redirect_uri(&q.redirect_uri)?;
    validate_code_challenge(&q.code_challenge, q.code_challenge_method.as_deref())?;

    let client = sqlx::query_as::<_, OAuthClientRow>(
        "SELECT client_id, client_name, redirect_uris, client_secret_hash, token_endpoint_auth_method FROM oauth_clients WHERE client_id = $1",
    )
    .bind(&q.client_id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::BadRequest("Unknown client_id".into()))?;

    if !client.redirect_uris.iter().any(|u| u == &q.redirect_uri) {
        return Err(AppError::BadRequest("redirect_uri mismatch".into()));
    }

    let scope = q.scope.unwrap_or_else(|| "mcp".into());
    let state_val = q.state.unwrap_or_default();
    let resource = q.resource.unwrap_or_default();
    let needs_passcode = state.config.auth_mode == AuthMode::Secured;

    let passcode_field = if needs_passcode {
        r#"<div style="margin:16px 0;">
            <label style="display:block;font-size:13px;color:#94a3b8;margin-bottom:6px;">Admin Passcode</label>
            <input type="password" name="passcode" required placeholder="Enter ADMIN_PASSCODE"
              style="width:100%;box-sizing:border-box;padding:10px 12px;background:#090d16;border:1px solid #334155;border-radius:8px;color:#f8fafc;font-size:14px;" />
           </div>"#
    } else {
        r#"<p style="font-size:13px;color:#34d399;margin:12px 0;">Local open mode active — click Approve to grant access.</p>"#
    };

    let html = format!(
        r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize Brain MCP Access</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#090d16;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="width:100%;max-width:440px;background:#111827;border:1px solid #1e293b;border-radius:14px;padding:28px;box-shadow:0 20px 50px rgba(0,0,0,0.5);">
    <div style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#38bdf8;font-weight:600;">Brain Neural Memory</div>
    <h1 style="margin:8px 0 6px;font-size:20px;font-weight:600;">Authorize MCP Client</h1>
    <p style="margin:0 0 18px;font-size:14px;color:#94a3b8;">
      <strong style="color:#f8fafc;">{client_name}</strong> requests access to your cross-agent memory store.
    </p>
    <div style="background:#090d16;border:1px solid #1e293b;border-radius:8px;padding:12px;font-size:13px;color:#cbd5e1;word-break:break-all;">
      <div><strong>Client ID:</strong> {client_id}</div>
      <div style="margin-top:4px;"><strong>Scope:</strong> {scope}</div>
      <div style="margin-top:4px;"><strong>Redirect URI:</strong> {redirect_uri}</div>
    </div>
    <form method="POST" action="/oauth/authorize" style="margin-top:16px;">
      <input type="hidden" name="client_id" value="{client_id}" />
      <input type="hidden" name="redirect_uri" value="{redirect_uri}" />
      <input type="hidden" name="scope" value="{scope}" />
      <input type="hidden" name="state" value="{state_val}" />
      <input type="hidden" name="code_challenge" value="{code_challenge}" />
      <input type="hidden" name="code_challenge_method" value="S256" />
      <input type="hidden" name="resource" value="{resource}" />
      {passcode_field}
      <div style="display:flex;gap:10px;margin-top:18px;">
        <button type="submit" name="decision" value="approve"
          style="flex:1;padding:10px 16px;background:#0ea5e9;color:#090d16;font-weight:600;border:none;border-radius:8px;cursor:pointer;font-size:14px;">
          Approve Access
        </button>
        <button type="submit" name="decision" value="deny"
          style="padding:10px 16px;background:#1e293b;color:#cbd5e1;font-weight:500;border:none;border-radius:8px;cursor:pointer;font-size:14px;">
          Deny
        </button>
      </div>
    </form>
  </div>
</body>
</html>"#,
        client_name = html_escape(&client.client_name),
        client_id = html_escape(&client.client_id),
        redirect_uri = html_escape(&q.redirect_uri),
        scope = html_escape(&scope),
        state_val = html_escape(&state_val),
        code_challenge = html_escape(&q.code_challenge),
        resource = html_escape(&resource),
        passcode_field = passcode_field,
    );

    Ok(Html(html))
}

#[derive(Debug, Deserialize)]
pub struct AuthorizeForm {
    pub client_id: String,
    pub redirect_uri: String,
    pub scope: Option<String>,
    pub state: Option<String>,
    pub code_challenge: String,
    pub code_challenge_method: Option<String>,
    pub resource: Option<String>,
    pub passcode: Option<String>,
    pub decision: Option<String>,
}

pub async fn authorize_post(
    State(state): State<Arc<AppState>>,
    Form(form): Form<AuthorizeForm>,
) -> AppResult<Response> {
    let mut redirect = validate_redirect_uri(&form.redirect_uri)?;
    validate_code_challenge(&form.code_challenge, form.code_challenge_method.as_deref())?;

    let client = sqlx::query_as::<_, OAuthClientRow>(
        "SELECT client_id, client_name, redirect_uris, client_secret_hash, token_endpoint_auth_method FROM oauth_clients WHERE client_id = $1",
    )
    .bind(&form.client_id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::BadRequest("Unknown client_id".into()))?;

    if !client.redirect_uris.iter().any(|u| u == &form.redirect_uri) {
        return Err(AppError::BadRequest("redirect_uri mismatch".into()));
    }

    if form.decision.as_deref() != Some("approve") {
        redirect
            .query_pairs_mut()
            .append_pair("error", "access_denied");
        if let Some(st) = form.state.filter(|s| !s.is_empty()) {
            redirect.query_pairs_mut().append_pair("state", &st);
        }
        return Ok(Redirect::to(redirect.as_str()).into_response());
    }

    if state.config.auth_mode == AuthMode::Secured {
        let Some(ref expected) = state.config.admin_passcode else {
            return Err(AppError::Unauthorized(
                "ADMIN_PASSCODE is not configured on this server".into(),
            ));
        };
        let pass = form.passcode.as_deref().unwrap_or("");
        if !constant_time_eq(pass, expected) {
            return Err(AppError::Unauthorized("Invalid admin passcode".into()));
        }
    }

    let raw_code = random_token("brn_code_", 24);
    let code_hash = sha256_hex(&raw_code);
    let expires_at = Utc::now() + Duration::minutes(10);
    let scope = form.scope.unwrap_or_else(|| "mcp".into());

    sqlx::query(
        r#"
        INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, code_challenge_method, scope, resource, expires_at)
        VALUES ($1, $2, $3, $4, 'S256', $5, $6, $7)
        "#,
    )
    .bind(&code_hash)
    .bind(&form.client_id)
    .bind(&form.redirect_uri)
    .bind(&form.code_challenge)
    .bind(&scope)
    .bind(&form.resource)
    .bind(expires_at)
    .execute(&state.pool)
    .await?;

    redirect.query_pairs_mut().append_pair("code", &raw_code);
    if let Some(st) = form.state.filter(|s| !s.is_empty()) {
        redirect.query_pairs_mut().append_pair("state", &st);
    }

    Ok(Redirect::to(redirect.as_str()).into_response())
}

#[derive(Debug, Deserialize)]
pub struct TokenRequest {
    pub grant_type: String,
    pub code: Option<String>,
    pub redirect_uri: Option<String>,
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    pub code_verifier: Option<String>,
    pub refresh_token: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct TokenResponse {
    pub access_token: String,
    pub token_type: String,
    pub expires_in: i64,
    pub refresh_token: String,
    pub scope: String,
}

#[derive(sqlx::FromRow)]
struct RedeemedCodeRow {
    client_id: String,
    redirect_uri: String,
    code_challenge: String,
    scope: String,
}

#[derive(sqlx::FromRow)]
struct RedeemedRefreshRow {
    client_id: String,
    scope: String,
}

pub fn pkce_s256(code_verifier: &str) -> String {
    let digest = Sha256::digest(code_verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

fn extract_basic_client_auth(headers: &HeaderMap) -> Option<(String, String)> {
    let raw = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let b64 = raw
        .strip_prefix("Basic ")
        .or_else(|| raw.strip_prefix("basic "))?
        .trim();
    let decoded = STANDARD.decode(b64).ok()?;
    let text = String::from_utf8(decoded).ok()?;
    let (id, secret) = text.split_once(':')?;
    Some((id.to_string(), secret.to_string()))
}

async fn authenticate_oauth_client(
    tx: &mut Transaction<'_, Postgres>,
    client_id: &str,
    client_secret: Option<&str>,
) -> AppResult<OAuthClientRow> {
    let client = sqlx::query_as::<_, OAuthClientRow>(
        "SELECT client_id, client_name, redirect_uris, client_secret_hash, token_endpoint_auth_method FROM oauth_clients WHERE client_id = $1",
    )
    .bind(client_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| AppError::Unauthorized("Unknown client_id".into()))?;

    if client.token_endpoint_auth_method != "none" {
        let Some(ref expected_hash) = client.client_secret_hash else {
            return Err(AppError::Unauthorized("Client secret not configured".into()));
        };
        let Some(provided) = client_secret.filter(|s| !s.is_empty()) else {
            return Err(AppError::Unauthorized("Missing client_secret".into()));
        };
        let provided_hash = sha256_hex(provided);
        if !constant_time_eq(&provided_hash, expected_hash) {
            return Err(AppError::Unauthorized("Invalid client_secret".into()));
        }
    }

    Ok(client)
}

pub async fn token_endpoint(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> AppResult<Json<TokenResponse>> {
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    let req: TokenRequest = if ct.contains("application/json") {
        serde_json::from_slice(&body)
            .map_err(|e| AppError::BadRequest(format!("Invalid JSON token request: {e}")))?
    } else {
        serde_urlencoded::from_bytes(&body)
            .or_else(|_| serde_json::from_slice(&body))
            .map_err(|e| AppError::BadRequest(format!("Invalid form/JSON token request: {e}")))?
    };

    let basic = extract_basic_client_auth(&headers);
    let client_id = req
        .client_id
        .clone()
        .or_else(|| basic.as_ref().map(|(id, _)| id.clone()))
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| AppError::BadRequest("Missing client_id".into()))?;
    let client_secret = req
        .client_secret
        .clone()
        .or_else(|| basic.as_ref().map(|(_, sec)| sec.clone()));

    match req.grant_type.as_str() {
        "authorization_code" => {
            let code = req
                .code
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::BadRequest("Missing code".into()))?;
            let redirect_uri = req
                .redirect_uri
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::BadRequest("Missing redirect_uri".into()))?;
            let verifier = req
                .code_verifier
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::BadRequest("Missing code_verifier".into()))?;

            let mut tx = state.pool.begin().await?;
            let _client =
                authenticate_oauth_client(&mut tx, &client_id, client_secret.as_deref()).await?;

            let code_hash = sha256_hex(&code);
            let row = sqlx::query_as::<_, RedeemedCodeRow>(
                r#"
                UPDATE oauth_codes
                SET used_at = now()
                WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
                RETURNING client_id, redirect_uri, code_challenge, scope
                "#,
            )
            .bind(&code_hash)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                AppError::Unauthorized("Authorization code invalid, expired, or already used".into())
            })?;

            if !constant_time_eq(&row.client_id, &client_id) {
                return Err(AppError::Unauthorized("client_id mismatch".into()));
            }
            if !constant_time_eq(&row.redirect_uri, &redirect_uri) {
                return Err(AppError::Unauthorized("redirect_uri mismatch".into()));
            }

            let computed = pkce_s256(&verifier);
            if !constant_time_eq(&computed, &row.code_challenge) {
                return Err(AppError::Unauthorized("PKCE S256 verification failed".into()));
            }

            let tokens = issue_oauth_tokens_tx(&mut tx, &row.client_id, &row.scope).await?;
            tx.commit().await?;
            Ok(Json(tokens))
        }
        "refresh_token" => {
            let refresh = req
                .refresh_token
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::BadRequest("Missing refresh_token".into()))?;

            let mut tx = state.pool.begin().await?;
            let _client =
                authenticate_oauth_client(&mut tx, &client_id, client_secret.as_deref()).await?;

            let hash = sha256_hex(&refresh);
            let row = sqlx::query_as::<_, RedeemedRefreshRow>(
                r#"
                UPDATE oauth_tokens
                SET revoked_at = now()
                WHERE token_hash = $1
                  AND token_type = 'refresh'
                  AND revoked_at IS NULL
                  AND expires_at > now()
                RETURNING client_id, scope
                "#,
            )
            .bind(&hash)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| {
                AppError::Unauthorized("Refresh token invalid, expired, or revoked".into())
            })?;

            if !constant_time_eq(&row.client_id, &client_id) {
                return Err(AppError::Unauthorized("client_id mismatch".into()));
            }

            let tokens = issue_oauth_tokens_tx(&mut tx, &row.client_id, &row.scope).await?;
            tx.commit().await?;
            Ok(Json(tokens))
        }
        other => Err(AppError::BadRequest(format!(
            "Unsupported grant_type: {other}"
        ))),
    }
}

async fn issue_oauth_tokens_tx(
    tx: &mut Transaction<'_, Postgres>,
    client_id: &str,
    scope: &str,
) -> AppResult<TokenResponse> {
    let access_token = random_token("brn_at_", 24);
    let refresh_token = random_token("brn_rt_", 24);
    let access_exp = Utc::now() + Duration::hours(24);
    let refresh_exp = Utc::now() + Duration::days(30);

    sqlx::query(
        r#"
        INSERT INTO oauth_tokens (token_hash, token_type, client_id, scope, expires_at)
        VALUES ($1, 'access', $2, $3, $4), ($5, 'refresh', $2, $3, $6)
        "#,
    )
    .bind(sha256_hex(&access_token))
    .bind(client_id)
    .bind(scope)
    .bind(access_exp)
    .bind(sha256_hex(&refresh_token))
    .bind(refresh_exp)
    .execute(&mut **tx)
    .await?;

    Ok(TokenResponse {
        access_token,
        token_type: "Bearer".to_string(),
        expires_in: 86400,
        refresh_token,
        scope: scope.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pkce_s256_rfc7636_vector() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
        assert_eq!(pkce_s256(verifier), expected);
        assert!(validate_code_challenge(expected, Some("S256")).is_ok());
        assert!(validate_code_challenge(expected, Some("plain")).is_err());
        assert!(validate_code_challenge("short", Some("S256")).is_err());
    }

    #[test]
    fn test_validate_redirect_uri() {
        assert!(validate_redirect_uri("https://chatgpt.com/connector/oauth_callback").is_ok());
        assert!(validate_redirect_uri("http://127.0.0.1:9999/oauth/callback").is_ok());
        assert!(validate_redirect_uri("http://localhost:3000/cb").is_ok());
        assert!(validate_redirect_uri("http://[::1]:8080/cb").is_ok());
        assert!(validate_redirect_uri("http://evil.example.com/cb").is_err());
        assert!(validate_redirect_uri("https://example.com/cb#frag").is_err());
        assert!(validate_redirect_uri("javascript:alert(1)").is_err());
        assert!(validate_redirect_uri("data:text/html,hi").is_err());
        assert!(validate_redirect_uri("file:///etc/passwd").is_err());
    }
}
