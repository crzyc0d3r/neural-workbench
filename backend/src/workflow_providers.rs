//! Workflow Builder backend: LLM model providers (cloud + local), headless CLI
//! agents, SQL database connections and reusable workflow templates.
//!
//! Exposes shared execution helpers used by the task-graph engine
//! (`invoke_llm`, `invoke_cli_agent`, `execute_workflow_sql_query`) plus the
//! REST handlers mounted under `/api/workflow-providers`,
//! `/api/workflow-db-connections` and `/api/workflow-templates`.
//!
//! Secrets (provider API keys, DSN passwords, extra auth headers) are never
//! returned by any handler: responses carry `has_api_key` / `has_password`
//! flags and `"***"` placeholders, and PATCH preserves the stored secret when a
//! field is omitted or sent back as `"***"`.
#![allow(dead_code)]

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sqlx::postgres::{PgPoolOptions, PgRow};
use sqlx::{Column, PgPool, Row, TypeInfo, ValueRef};
use std::path::{Path as FsPath, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::process::Command;
use uuid::Uuid;

use crate::{
    auth::{require_admin, require_auth, AuthPrincipal},
    error::{AppError, AppResult},
    AppState,
};

const REDACTED: &str = "***";
const LOCAL_PROBE_TIMEOUT: Duration = Duration::from_millis(700);
const MAX_CLI_OUTPUT_BYTES: usize = 512 * 1024;

// =============================================================================
// Provider kind catalog
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ApiStyle {
    OpenAi,
    Anthropic,
    Gemini,
    Ollama,
    Cli,
}

#[derive(Debug, Clone, Copy)]
struct ProviderKindInfo {
    kind: &'static str,
    label: &'static str,
    style: ApiStyle,
    default_base_url: &'static str,
    env_keys: &'static [&'static str],
    default_model: &'static str,
    requires_api_key: bool,
    is_local: bool,
}

const PROVIDER_KINDS: &[ProviderKindInfo] = &[
    ProviderKindInfo {
        kind: "openai",
        label: "OpenAI",
        style: ApiStyle::OpenAi,
        default_base_url: "https://api.openai.com/v1",
        env_keys: &["OPENAI_API_KEY"],
        default_model: "gpt-4o-mini",
        requires_api_key: true,
        is_local: false,
    },
    ProviderKindInfo {
        kind: "anthropic",
        label: "Anthropic",
        style: ApiStyle::Anthropic,
        default_base_url: "https://api.anthropic.com/v1",
        env_keys: &["ANTHROPIC_API_KEY"],
        default_model: "claude-sonnet-4-5",
        requires_api_key: true,
        is_local: false,
    },
    ProviderKindInfo {
        kind: "gemini",
        label: "Google Gemini",
        style: ApiStyle::Gemini,
        default_base_url: "https://generativelanguage.googleapis.com/v1beta",
        env_keys: &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        default_model: "gemini-2.5-flash",
        requires_api_key: true,
        is_local: false,
    },
    ProviderKindInfo {
        kind: "xai",
        label: "xAI Grok",
        style: ApiStyle::OpenAi,
        default_base_url: "https://api.x.ai/v1",
        env_keys: &["XAI_API_KEY"],
        default_model: "grok-3-mini",
        requires_api_key: true,
        is_local: false,
    },
    ProviderKindInfo {
        kind: "openrouter",
        label: "OpenRouter",
        style: ApiStyle::OpenAi,
        default_base_url: "https://openrouter.ai/api/v1",
        env_keys: &["OPENROUTER_API_KEY"],
        default_model: "openai/gpt-4o-mini",
        requires_api_key: true,
        is_local: false,
    },
    ProviderKindInfo {
        kind: "groq",
        label: "Groq",
        style: ApiStyle::OpenAi,
        default_base_url: "https://api.groq.com/openai/v1",
        env_keys: &["GROQ_API_KEY"],
        default_model: "llama-3.3-70b-versatile",
        requires_api_key: true,
        is_local: false,
    },
    ProviderKindInfo {
        kind: "deepseek",
        label: "DeepSeek",
        style: ApiStyle::OpenAi,
        default_base_url: "https://api.deepseek.com/v1",
        env_keys: &["DEEPSEEK_API_KEY"],
        default_model: "deepseek-chat",
        requires_api_key: true,
        is_local: false,
    },
    ProviderKindInfo {
        kind: "ollama",
        label: "Ollama (local)",
        style: ApiStyle::Ollama,
        default_base_url: "http://127.0.0.1:11434",
        env_keys: &[],
        default_model: "llama3.2",
        requires_api_key: false,
        is_local: true,
    },
    ProviderKindInfo {
        kind: "vllm",
        label: "vLLM (local)",
        style: ApiStyle::OpenAi,
        default_base_url: "http://127.0.0.1:8000/v1",
        env_keys: &["VLLM_API_KEY"],
        default_model: "",
        requires_api_key: false,
        is_local: true,
    },
    ProviderKindInfo {
        kind: "lmstudio",
        label: "LM Studio (local)",
        style: ApiStyle::OpenAi,
        default_base_url: "http://127.0.0.1:1234/v1",
        env_keys: &[],
        default_model: "",
        requires_api_key: false,
        is_local: true,
    },
    ProviderKindInfo {
        kind: "llamacpp",
        label: "llama.cpp server (local)",
        style: ApiStyle::OpenAi,
        default_base_url: "http://127.0.0.1:8080/v1",
        env_keys: &[],
        default_model: "",
        requires_api_key: false,
        is_local: true,
    },
    ProviderKindInfo {
        kind: "openai_compatible",
        label: "OpenAI-compatible (custom base URL)",
        style: ApiStyle::OpenAi,
        default_base_url: "",
        env_keys: &["OPENAI_COMPATIBLE_API_KEY"],
        default_model: "",
        requires_api_key: false,
        is_local: false,
    },
    ProviderKindInfo {
        kind: "claude_cli",
        label: "Claude Code CLI (claude -p)",
        style: ApiStyle::Cli,
        default_base_url: "",
        env_keys: &[],
        default_model: "",
        requires_api_key: false,
        is_local: true,
    },
    ProviderKindInfo {
        kind: "cli",
        label: "Custom CLI agent profile",
        style: ApiStyle::Cli,
        default_base_url: "",
        env_keys: &[],
        default_model: "",
        requires_api_key: false,
        is_local: true,
    },
];

const ENV_FALLBACK_ORDER: &[&str] = &[
    "openai",
    "anthropic",
    "gemini",
    "xai",
    "openrouter",
    "groq",
    "deepseek",
];

const DETECTED_CLI_NAMES: &[(&str, &str, &str)] = &[
    ("claude", "Claude Code", "claude -p <prompt> [--model <m>]"),
    ("codex", "OpenAI Codex CLI", "codex exec <prompt> [-m <m>]"),
    ("gemini", "Gemini CLI", "gemini -p <prompt> [-m <m>]"),
    ("gemini-api", "Gemini API CLI", "gemini-api <prompt>"),
    ("agy", "Antigravity CLI", "agy <custom args> {{prompt}}"),
    ("cursor-agent", "Cursor CLI", "cursor-agent -p <prompt> [--model <m>]"),
    ("opencode", "OpenCode CLI", "opencode run <prompt> [-m <m>]"),
    ("grok", "Grok CLI", "grok -p <prompt>"),
    ("copilot", "GitHub Copilot CLI", "copilot -p <prompt> [--model <m>]"),
    ("aider", "Aider", "aider --yes-always --no-git --message <prompt>"),
    ("ollama", "Ollama", "ollama run <model> <prompt>"),
];

/// Canonicalize a user-supplied provider kind (accepts common aliases).
pub fn normalize_provider_kind(raw: &str) -> Option<&'static str> {
    let k = raw.trim().to_lowercase().replace(['-', ' ', '.'], "_");
    let canon = match k.as_str() {
        "openai" => "openai",
        "anthropic" | "claude" | "claude_api" => "anthropic",
        "gemini" | "google" | "google_gemini" | "gemini_api" | "googleai" => "gemini",
        "xai" | "x_ai" | "grok" => "xai",
        "openrouter" | "open_router" => "openrouter",
        "groq" => "groq",
        "deepseek" => "deepseek",
        "ollama" => "ollama",
        "vllm" => "vllm",
        "lmstudio" | "lm_studio" => "lmstudio",
        "llamacpp" | "llama_cpp" | "llama_server" => "llamacpp",
        "openai_compatible" | "openai_compat" | "compatible" | "custom" => "openai_compatible",
        "claude_cli" | "claude_code" => "claude_cli",
        "cli" | "custom_cli" | "cli_agent" => "cli",
        _ => return None,
    };
    Some(canon)
}

fn kind_info(kind: &str) -> Option<&'static ProviderKindInfo> {
    PROVIDER_KINDS.iter().find(|k| k.kind == kind)
}

fn default_base_url(info: &ProviderKindInfo) -> String {
    if info.kind == "ollama" {
        if let Ok(h) = std::env::var("OLLAMA_HOST") {
            let h = h.trim();
            if !h.is_empty() {
                let h = if h.starts_with("http://") || h.starts_with("https://") {
                    h.to_string()
                } else {
                    format!("http://{h}")
                };
                return h.replace("0.0.0.0", "127.0.0.1").trim_end_matches('/').to_string();
            }
        }
    }
    info.default_base_url.to_string()
}

fn env_api_key(state: &AppState, info: &ProviderKindInfo) -> Option<(String, String)> {
    for var in info.env_keys {
        if let Ok(v) = std::env::var(var) {
            let v = v.trim();
            if !v.is_empty() {
                return Some((var.to_string(), v.to_string()));
            }
        }
    }
    if normalize_provider_kind(&state.config.enrichment_provider) == Some(info.kind) {
        if let Some(k) = state
            .config
            .enrichment_api_key
            .as_deref()
            .map(str::trim)
            .filter(|k| !k.is_empty())
        {
            return Some(("ENRICHMENT_API_KEY".to_string(), k.to_string()));
        }
    }
    None
}

/// Guess the provider kind from a model name (only for unambiguous vendors).
fn infer_kind_from_model(model: &str) -> Option<&'static str> {
    let m = model.trim().to_lowercase();
    if m.starts_with("gpt")
        || m.starts_with("o1")
        || m.starts_with("o3")
        || m.starts_with("o4")
        || m.starts_with("chatgpt")
    {
        Some("openai")
    } else if m.starts_with("claude") || matches!(m.as_str(), "sonnet" | "opus" | "haiku") {
        Some("anthropic")
    } else if m.starts_with("gemini") || m.starts_with("models/gemini") {
        Some("gemini")
    } else if m.starts_with("grok") {
        Some("xai")
    } else if m.starts_with("deepseek") {
        Some("deepseek")
    } else if m.contains('/') {
        Some("openrouter")
    } else {
        None
    }
}

/// Whether a requested model name is plausible for a given provider kind.
fn model_matches_kind(kind: &str, model: &str) -> bool {
    let m = model.trim().to_lowercase();
    let vendor_locked = |m: &str| {
        m.starts_with("claude")
            || m.starts_with("gemini")
            || m.starts_with("grok")
            || m.starts_with("gpt-4")
            || m.starts_with("gpt-3")
            || m.starts_with("gpt-5")
            || m.starts_with("o1")
            || m.starts_with("o3")
            || m.starts_with("o4")
    };
    match kind {
        "openai" => infer_kind_from_model(&m) == Some("openai"),
        "anthropic" | "claude_cli" => {
            m.starts_with("claude") || matches!(m.as_str(), "sonnet" | "opus" | "haiku")
        }
        "gemini" => m.starts_with("gemini") || m.starts_with("models/") || m.starts_with("gemma"),
        "xai" => m.starts_with("grok"),
        "deepseek" => m.starts_with("deepseek"),
        "openrouter" => m.contains('/'),
        "groq" | "ollama" | "vllm" | "lmstudio" | "llamacpp" => !vendor_locked(&m),
        _ => true,
    }
}

// =============================================================================
// Database rows & public (redacted) DTOs
// =============================================================================

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct ProviderRow {
    pub id: Uuid,
    pub name: String,
    pub provider_kind: String,
    pub base_url: String,
    pub api_key: String,
    pub default_model: String,
    pub models: Value,
    pub extra_headers: Value,
    pub cli_command: String,
    pub cli_args: Value,
    pub enabled: bool,
    pub is_default: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl ProviderRow {
    pub fn to_public(&self) -> Value {
        let kind = normalize_provider_kind(&self.provider_kind);
        let info = kind.and_then(kind_info);
        let has_api_key = !self.api_key.trim().is_empty();
        json!({
            "id": self.id,
            "name": self.name,
            "provider_kind": self.provider_kind,
            "label": info.map(|i| i.label).unwrap_or(""),
            "is_local": info.map(|i| i.is_local).unwrap_or(false),
            "base_url": self.base_url,
            "effective_base_url": if self.base_url.trim().is_empty() {
                info.map(default_base_url).unwrap_or_default()
            } else {
                self.base_url.clone()
            },
            "has_api_key": has_api_key,
            "api_key": if has_api_key { REDACTED } else { "" },
            "default_model": self.default_model,
            "models": self.models,
            "extra_headers": redact_header_values(&self.extra_headers),
            "cli_command": self.cli_command,
            "cli_args": self.cli_args,
            "enabled": self.enabled,
            "is_default": self.is_default,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        })
    }
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct DbConnectionRow {
    pub id: Uuid,
    pub name: String,
    pub db_kind: String,
    pub connection_uri: String,
    pub read_only: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl DbConnectionRow {
    pub fn to_public(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "db_kind": self.db_kind,
            "connection_uri": redact_dsn(&self.connection_uri),
            "has_password": dsn_password(&self.connection_uri).is_some(),
            "read_only": self.read_only,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
pub struct WorkflowTemplate {
    pub id: Uuid,
    pub slug: String,
    pub name: String,
    pub category: String,
    pub badge: String,
    pub tagline: String,
    pub description: String,
    pub is_builtin: bool,
    pub required_capabilities: Value,
    pub graph_spec: Value,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

async fn fetch_provider(pool: &PgPool, id: Uuid) -> AppResult<Option<ProviderRow>> {
    Ok(
        sqlx::query_as::<_, ProviderRow>("SELECT * FROM workflow_model_providers WHERE id = $1")
            .bind(id)
            .fetch_optional(pool)
            .await?,
    )
}

async fn fetch_db_connection(pool: &PgPool, id: Uuid) -> AppResult<Option<DbConnectionRow>> {
    Ok(
        sqlx::query_as::<_, DbConnectionRow>("SELECT * FROM workflow_db_connections WHERE id = $1")
            .bind(id)
            .fetch_optional(pool)
            .await?,
    )
}

// =============================================================================
// Secret helpers
// =============================================================================

fn clean_opt(s: &Option<String>) -> Option<String> {
    s.as_deref()
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(String::from)
}

fn non_empty(s: &str) -> Option<String> {
    let t = s.trim();
    (!t.is_empty()).then(|| t.to_string())
}

fn is_redacted(s: &str) -> bool {
    let t = s.trim();
    !t.is_empty() && t.chars().all(|c| c == '*')
}

fn redact_header_values(headers: &Value) -> Value {
    match headers.as_object() {
        Some(obj) => Value::Object(
            obj.iter()
                .map(|(k, _)| (k.clone(), Value::String(REDACTED.to_string())))
                .collect(),
        ),
        None => json!({}),
    }
}

/// Merge PATCHed extra headers: values sent back as `"***"` keep the stored value.
fn merge_header_values(new: &Value, old: &Value) -> Value {
    let Some(new_obj) = new.as_object() else {
        return json!({});
    };
    let mut out = Map::new();
    for (k, v) in new_obj {
        let keep_old = v.as_str().map(is_redacted).unwrap_or(false);
        if keep_old {
            if let Some(prev) = old.get(k) {
                out.insert(k.clone(), prev.clone());
            }
        } else if let Some(s) = v.as_str() {
            out.insert(k.clone(), Value::String(s.to_string()));
        } else if !v.is_null() {
            out.insert(k.clone(), Value::String(v.to_string()));
        }
    }
    Value::Object(out)
}

fn is_password_param(k: &str) -> bool {
    matches!(
        k.to_ascii_lowercase().as_str(),
        "password" | "pass" | "pwd" | "sslpassword"
    )
}

fn dsn_password(dsn: &str) -> Option<String> {
    let u = url::Url::parse(dsn.trim()).ok()?;
    if let Some(p) = u.password().filter(|p| !p.is_empty()) {
        return Some(p.to_string());
    }
    u.query_pairs()
        .find(|(k, v)| is_password_param(k) && !v.is_empty())
        .map(|(_, v)| v.into_owned())
}

/// Replace any password in a DSN (userinfo or `?password=`) with `***`.
pub fn redact_dsn(dsn: &str) -> String {
    let Ok(mut u) = url::Url::parse(dsn.trim()) else {
        return dsn.to_string();
    };
    if u.password().map(|p| !p.is_empty()).unwrap_or(false) {
        let _ = u.set_password(Some(REDACTED));
    }
    if u.query_pairs().any(|(k, _)| is_password_param(&k)) {
        let pairs: Vec<(String, String)> = u
            .query_pairs()
            .map(|(k, v)| {
                if is_password_param(&k) {
                    (k.into_owned(), REDACTED.to_string())
                } else {
                    (k.into_owned(), v.into_owned())
                }
            })
            .collect();
        u.query_pairs_mut().clear().extend_pairs(pairs);
    }
    u.to_string()
}

/// When a client sends back a redacted DSN, restore the stored secret.
pub fn merge_dsn_secret(new: &str, existing: &str) -> String {
    let new_t = new.trim();
    if new_t == redact_dsn(existing) {
        return existing.to_string();
    }
    let (Ok(mut nu), Ok(eu)) = (url::Url::parse(new_t), url::Url::parse(existing.trim())) else {
        return new_t.to_string();
    };
    if nu.password().map(is_redacted).unwrap_or(false) {
        let _ = nu.set_password(eu.password());
    }
    if nu
        .query_pairs()
        .any(|(k, v)| is_password_param(&k) && is_redacted(&v))
    {
        let pairs: Vec<(String, String)> = nu
            .query_pairs()
            .map(|(k, v)| {
                if is_password_param(&k) && is_redacted(&v) {
                    let prev = eu
                        .query_pairs()
                        .find(|(ek, _)| ek == &k)
                        .map(|(_, ev)| ev.into_owned())
                        .unwrap_or_default();
                    (k.into_owned(), prev)
                } else {
                    (k.into_owned(), v.into_owned())
                }
            })
            .collect();
        nu.query_pairs_mut().clear().extend_pairs(pairs);
    }
    nu.to_string()
}

fn scrub_secret(msg: &str, dsn: &str) -> String {
    match dsn_password(dsn) {
        Some(p) if p.len() >= 3 => msg.replace(&p, REDACTED),
        _ => msg.to_string(),
    }
}

fn truncate_str(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}… [truncated {} bytes]", &s[..end], s.len() - end)
}

// =============================================================================
// Shared LLM invocation
// =============================================================================

#[derive(Debug, Clone)]
pub struct LlmCallInput {
    pub provider_id: Option<Uuid>,
    pub provider_kind: Option<String>,
    pub model: Option<String>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub system_prompt: String,
    pub user_prompt: String,
    pub json_mode: bool,
    pub temperature: Option<f64>,
    pub max_tokens: Option<u32>,
    pub timeout_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LlmCallOutput {
    pub provider_used: String,
    pub model_used: String,
    pub text: String,
    pub parsed_json: Option<Value>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
}

#[derive(Debug, Clone)]
struct ResolvedProvider {
    kind: &'static str,
    info: &'static ProviderKindInfo,
    base_url: String,
    api_key: String,
    model: String,
    extra_headers: Value,
    cli_command: String,
    cli_args: Vec<String>,
}

fn json_string_array(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|x| match x {
                    Value::String(s) => Some(s.clone()),
                    Value::Object(o) => o
                        .get("id")
                        .or_else(|| o.get("name"))
                        .and_then(|n| n.as_str())
                        .map(String::from),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Resolve the provider, credentials and model to use for an LLM call.
///
/// Order: explicit `provider_id` → `provider_kind` (DB row, inline creds, env)
/// → kind inferred from model name → inline `base_url` (OpenAI-compatible)
/// → default DB provider → server env API keys → reachable local Ollama
/// → installed `claude -p` CLI.
async fn resolve_llm_provider(
    state: &AppState,
    req: &LlmCallInput,
) -> AppResult<ResolvedProvider> {
    let req_model = clean_opt(&req.model);
    let req_base = clean_opt(&req.base_url);
    let req_key = clean_opt(&req.api_key).filter(|k| !is_redacted(k));

    // 1. Explicit provider row
    if let Some(id) = req.provider_id {
        let row = fetch_provider(&state.pool, id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("Model provider {id} not found")))?;
        if !row.enabled {
            return Err(AppError::BadRequest(format!(
                "Model provider '{}' is disabled",
                row.name
            )));
        }
        return finalize_from_row(state, &row, req_model, req_base, req_key).await;
    }

    // 2. Explicit provider kind
    if let Some(raw_kind) = clean_opt(&req.provider_kind) {
        let kind = normalize_provider_kind(&raw_kind).ok_or_else(|| {
            AppError::BadRequest(format!("Unsupported provider_kind '{raw_kind}'"))
        })?;
        return resolve_for_kind(state, kind, req_model, req_base, req_key, true)
            .await?
            .ok_or_else(|| AppError::BadRequest(format!("Provider '{kind}' is not available")));
    }

    // 2b. Kind inferred from model name (non-strict)
    if let Some(kind) = req_model.as_deref().and_then(infer_kind_from_model) {
        if let Some(r) = resolve_for_kind(
            state,
            kind,
            req_model.clone(),
            req_base.clone(),
            req_key.clone(),
            false,
        )
        .await?
        {
            return Ok(r);
        }
    }

    // 2c. Inline base URL without kind => OpenAI-compatible endpoint
    if req_base.is_some() {
        return resolve_for_kind(state, "openai_compatible", req_model, req_base, req_key, true)
            .await?
            .ok_or_else(|| AppError::BadRequest("OpenAI-compatible provider unavailable".into()));
    }

    // 3. Default DB provider
    if let Some(row) = sqlx::query_as::<_, ProviderRow>(
        "SELECT * FROM workflow_model_providers WHERE enabled AND is_default ORDER BY updated_at DESC LIMIT 1",
    )
    .fetch_optional(&state.pool)
    .await?
    {
        let row_kind = normalize_provider_kind(&row.provider_kind).unwrap_or("openai_compatible");
        let model = req_model.clone().filter(|m| model_matches_kind(row_kind, m));
        return finalize_from_row(state, &row, model, None, None).await;
    }

    // 4. Server environment API keys
    for kind in ENV_FALLBACK_ORDER {
        let Some(info) = kind_info(kind) else { continue };
        if let Some((_var, key)) = env_api_key(state, info) {
            let model = req_model
                .clone()
                .filter(|m| model_matches_kind(kind, m))
                .unwrap_or_else(|| info.default_model.to_string());
            return Ok(ResolvedProvider {
                kind: info.kind,
                info,
                base_url: default_base_url(info),
                api_key: key,
                model,
                extra_headers: json!({}),
                cli_command: String::new(),
                cli_args: vec![],
            });
        }
    }

    // 5. Reachable local Ollama (127.0.0.1, then host.docker.internal)
    if let Some(info) = kind_info("ollama") {
        if let Some((base, models)) = probe_ollama(&default_base_url(info), LOCAL_PROBE_TIMEOUT).await {
            if !models.is_empty() {
                let model = req_model
                    .as_deref()
                    .and_then(|m| pick_ollama_model(&models, m))
                    .unwrap_or_else(|| models[0].clone());
                return Ok(ResolvedProvider {
                    kind: info.kind,
                    info,
                    base_url: base,
                    api_key: String::new(),
                    model,
                    extra_headers: json!({}),
                    cli_command: String::new(),
                    cli_args: vec![],
                });
            }
        }
    }

    // 6. Installed Claude Code CLI
    if find_binary("claude").is_some() {
        if let Some(info) = kind_info("claude_cli") {
            return Ok(ResolvedProvider {
                kind: info.kind,
                info,
                base_url: String::new(),
                api_key: String::new(),
                model: req_model
                    .filter(|m| model_matches_kind("claude_cli", m))
                    .unwrap_or_default(),
                extra_headers: json!({}),
                cli_command: String::new(),
                cli_args: vec![],
            });
        }
    }

    Err(AppError::BadRequest(
        "No LLM provider available: add one under Models, CLIs & DBs, set a server API key \
         (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, XAI_API_KEY, OPENROUTER_API_KEY, \
         GROQ_API_KEY, DEEPSEEK_API_KEY), run Ollama locally, or install the claude CLI"
            .into(),
    ))
}

fn pick_ollama_model(models: &[String], wanted: &str) -> Option<String> {
    let w = wanted.trim();
    models
        .iter()
        .find(|m| m.as_str() == w || m.trim_end_matches(":latest") == w)
        .cloned()
}

async fn resolve_for_kind(
    state: &AppState,
    kind: &'static str,
    model: Option<String>,
    base: Option<String>,
    key: Option<String>,
    strict: bool,
) -> AppResult<Option<ResolvedProvider>> {
    let info = kind_info(kind)
        .ok_or_else(|| AppError::BadRequest(format!("Unsupported provider_kind '{kind}'")))?;

    if let Some(row) = sqlx::query_as::<_, ProviderRow>(
        "SELECT * FROM workflow_model_providers WHERE provider_kind = $1 AND enabled ORDER BY is_default DESC, updated_at DESC LIMIT 1",
    )
    .bind(kind)
    .fetch_optional(&state.pool)
    .await?
    {
        return finalize_from_row(state, &row, model, base, key).await.map(Some);
    }

    let api_key = match key {
        Some(k) => k,
        None => env_api_key(state, info).map(|(_, k)| k).unwrap_or_default(),
    };
    if info.requires_api_key && api_key.is_empty() {
        if strict {
            return Err(AppError::BadRequest(format!(
                "No API key configured for provider '{kind}': add it under Models, CLIs & DBs or set {} on the server",
                info.env_keys.join(" / ")
            )));
        }
        return Ok(None);
    }
    if info.style == ApiStyle::Cli && find_binary("claude").is_none() {
        if strict {
            return Err(AppError::BadRequest(
                "The claude CLI is not installed on this server".into(),
            ));
        }
        return Ok(None);
    }
    let base_url = resolve_local_base(info, base.unwrap_or_else(|| default_base_url(info))).await;
    if base_url.is_empty() && info.style != ApiStyle::Cli {
        if strict {
            return Err(AppError::BadRequest(format!(
                "Provider '{kind}' requires a base_url"
            )));
        }
        return Ok(None);
    }
    let model = match finalize_model(info, &base_url, &api_key, &json!({}), model).await {
        Ok(m) => m,
        Err(e) if strict => return Err(e),
        Err(_) => return Ok(None),
    };
    Ok(Some(ResolvedProvider {
        kind: info.kind,
        info,
        base_url,
        api_key,
        model,
        extra_headers: json!({}),
        cli_command: String::new(),
        cli_args: vec![],
    }))
}

async fn finalize_from_row(
    state: &AppState,
    row: &ProviderRow,
    model: Option<String>,
    base: Option<String>,
    key: Option<String>,
) -> AppResult<ResolvedProvider> {
    let kind = normalize_provider_kind(&row.provider_kind).unwrap_or("openai_compatible");
    let info = kind_info(kind).ok_or_else(|| {
        AppError::Internal(format!("Unknown provider kind '{}'", row.provider_kind))
    })?;
    let api_key = key
        .or_else(|| non_empty(&row.api_key))
        .or_else(|| env_api_key(state, info).map(|(_, k)| k))
        .unwrap_or_default();
    if info.requires_api_key && api_key.is_empty() {
        return Err(AppError::BadRequest(format!(
            "Model provider '{}' has no API key configured",
            row.name
        )));
    }
    let base_url = resolve_local_base(
        info,
        base.or_else(|| non_empty(&row.base_url))
            .unwrap_or_else(|| default_base_url(info)),
    )
    .await;
    if base_url.is_empty() && info.style != ApiStyle::Cli {
        return Err(AppError::BadRequest(format!(
            "Model provider '{}' requires a base_url",
            row.name
        )));
    }
    let model = model
        .or_else(|| non_empty(&row.default_model))
        .or_else(|| json_string_array(&row.models).into_iter().next());
    let model = finalize_model(info, &base_url, &api_key, &row.extra_headers, model).await?;
    Ok(ResolvedProvider {
        kind: info.kind,
        info,
        base_url,
        api_key,
        model,
        extra_headers: row.extra_headers.clone(),
        cli_command: row.cli_command.trim().to_string(),
        cli_args: json_string_array(&row.cli_args),
    })
}

async fn finalize_model(
    info: &ProviderKindInfo,
    base_url: &str,
    api_key: &str,
    extra_headers: &Value,
    model: Option<String>,
) -> AppResult<String> {
    if let Some(m) = model {
        return Ok(m);
    }
    if info.style == ApiStyle::Cli {
        return Ok(String::new());
    }
    if info.kind == "ollama" {
        if let Some(models) = probe_ollama_models(base_url, Duration::from_millis(1500)).await {
            if let Some(first) = models.into_iter().next() {
                return Ok(first);
            }
        }
    }
    if !info.default_model.is_empty() {
        return Ok(info.default_model.to_string());
    }
    match list_models(info, base_url, api_key, extra_headers, Duration::from_millis(2500)).await {
        Ok(models) if !models.is_empty() => Ok(models[0].clone()),
        _ => Err(AppError::BadRequest(format!(
            "No model specified for provider '{}' and none could be discovered at {base_url}",
            info.kind
        ))),
    }
}

fn prepare_prompts(req: &LlmCallInput) -> (String, String) {
    let mut system = req.system_prompt.trim().to_string();
    if req.json_mode {
        let hint = "Respond ONLY with valid JSON (no prose, no markdown fences).";
        if system.is_empty() {
            system = hint.to_string();
        } else {
            system = format!("{system}\n\n{hint}");
        }
    }
    (system, req.user_prompt.clone())
}

/// Invoke an LLM through the resolved provider. Never leaks API keys in errors.
pub async fn invoke_llm(state: &AppState, req: LlmCallInput) -> AppResult<LlmCallOutput> {
    if req.user_prompt.trim().is_empty() && req.system_prompt.trim().is_empty() {
        return Err(AppError::BadRequest("LLM prompt is empty".into()));
    }
    let timeout = Duration::from_secs(if req.timeout_secs == 0 {
        120
    } else {
        req.timeout_secs.min(3600)
    });
    let provider = resolve_llm_provider(state, &req).await?;
    let (system, user) = prepare_prompts(&req);
    let mut out = match provider.info.style {
        ApiStyle::OpenAi => call_openai_style(&provider, &system, &user, &req, timeout).await?,
        ApiStyle::Anthropic => call_anthropic(&provider, &system, &user, &req, timeout).await?,
        ApiStyle::Gemini => call_gemini(&provider, &system, &user, &req, timeout).await?,
        ApiStyle::Ollama => call_ollama(&provider, &system, &user, &req, timeout).await?,
        ApiStyle::Cli => call_claude_cli(state, &provider, &system, &user, timeout).await?,
    };
    if req.json_mode {
        out.parsed_json = extract_json(&out.text);
    }
    Ok(out)
}

fn http_client(timeout: Duration) -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(timeout.min(Duration::from_secs(10)))
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client error: {e}")))
}

fn apply_extra_headers(mut rb: reqwest::RequestBuilder, headers: &Value) -> reqwest::RequestBuilder {
    if let Some(obj) = headers.as_object() {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                if !is_redacted(s) {
                    rb = rb.header(k.as_str(), s);
                }
            }
        }
    }
    rb
}

async fn send_json(rb: reqwest::RequestBuilder, label: &str) -> AppResult<Value> {
    let resp = rb.send().await.map_err(|e| {
        AppError::BadGateway(format!("{label} request failed: {}", e.without_url()))
    })?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| {
        AppError::BadGateway(format!("{label} response read failed: {}", e.without_url()))
    })?;
    if !status.is_success() {
        return Err(AppError::BadGateway(format!(
            "{label} returned HTTP {status}: {}",
            truncate_str(&text, 800)
        )));
    }
    serde_json::from_str(&text).map_err(|e| {
        AppError::BadGateway(format!(
            "{label} returned invalid JSON ({e}): {}",
            truncate_str(&text, 300)
        ))
    })
}

fn u64_at(v: &Value, ptr: &str) -> Option<u64> {
    v.pointer(ptr).and_then(|x| x.as_u64())
}

fn uses_reasoning_params(model: &str) -> bool {
    let m = model.to_lowercase();
    m.starts_with("o1") || m.starts_with("o3") || m.starts_with("o4") || m.starts_with("gpt-5")
}

async fn call_openai_style(
    p: &ResolvedProvider,
    system: &str,
    user: &str,
    req: &LlmCallInput,
    timeout: Duration,
) -> AppResult<LlmCallOutput> {
    let url = format!("{}/chat/completions", p.base_url.trim_end_matches('/'));
    let mut messages = Vec::new();
    if !system.is_empty() {
        messages.push(json!({ "role": "system", "content": system }));
    }
    messages.push(json!({ "role": "user", "content": user }));
    let mut body = json!({ "model": p.model, "messages": messages, "stream": false });
    let reasoning = p.kind == "openai" && uses_reasoning_params(&p.model);
    if let Some(t) = req.temperature {
        if !reasoning {
            body["temperature"] = json!(t);
        }
    }
    if let Some(mt) = req.max_tokens {
        if p.kind == "openai" {
            body["max_completion_tokens"] = json!(mt);
        } else {
            body["max_tokens"] = json!(mt);
        }
    }
    if req.json_mode && matches!(p.kind, "openai" | "deepseek" | "groq" | "xai") {
        body["response_format"] = json!({ "type": "json_object" });
    }
    let client = http_client(timeout)?;
    let mut rb = client.post(&url).json(&body);
    if !p.api_key.is_empty() {
        rb = rb.bearer_auth(&p.api_key);
    }
    if p.kind == "openrouter" {
        rb = rb
            .header("HTTP-Referer", "https://github.com/brain-memory")
            .header("X-Title", "Brain Workflows");
    }
    rb = apply_extra_headers(rb, &p.extra_headers);
    let v = send_json(rb, p.info.label).await?;
    let text = match v.pointer("/choices/0/message/content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|x| x.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    };
    Ok(LlmCallOutput {
        provider_used: p.kind.to_string(),
        model_used: v
            .get("model")
            .and_then(|m| m.as_str())
            .map(String::from)
            .unwrap_or_else(|| p.model.clone()),
        text,
        parsed_json: None,
        input_tokens: u64_at(&v, "/usage/prompt_tokens"),
        output_tokens: u64_at(&v, "/usage/completion_tokens"),
    })
}

async fn call_anthropic(
    p: &ResolvedProvider,
    system: &str,
    user: &str,
    req: &LlmCallInput,
    timeout: Duration,
) -> AppResult<LlmCallOutput> {
    let url = format!("{}/messages", p.base_url.trim_end_matches('/'));
    let mut body = json!({
        "model": p.model,
        "max_tokens": req.max_tokens.unwrap_or(4096),
        "messages": [ { "role": "user", "content": user } ],
    });
    if !system.is_empty() {
        body["system"] = json!(system);
    }
    if let Some(t) = req.temperature {
        body["temperature"] = json!(t);
    }
    let client = http_client(timeout)?;
    let mut rb = client
        .post(&url)
        .header("x-api-key", &p.api_key)
        .header("anthropic-version", "2023-06-01")
        .json(&body);
    rb = apply_extra_headers(rb, &p.extra_headers);
    let v = send_json(rb, p.info.label).await?;
    let text = v
        .get("content")
        .and_then(|c| c.as_array())
        .map(|blocks| {
            blocks
                .iter()
                .filter(|b| b.get("type").and_then(|t| t.as_str()) == Some("text"))
                .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();
    Ok(LlmCallOutput {
        provider_used: p.kind.to_string(),
        model_used: v
            .get("model")
            .and_then(|m| m.as_str())
            .map(String::from)
            .unwrap_or_else(|| p.model.clone()),
        text,
        parsed_json: None,
        input_tokens: u64_at(&v, "/usage/input_tokens"),
        output_tokens: u64_at(&v, "/usage/output_tokens"),
    })
}

async fn call_gemini(
    p: &ResolvedProvider,
    system: &str,
    user: &str,
    req: &LlmCallInput,
    timeout: Duration,
) -> AppResult<LlmCallOutput> {
    let model = p.model.trim().trim_start_matches("models/").to_string();
    let url = format!(
        "{}/models/{}:generateContent",
        p.base_url.trim_end_matches('/'),
        model
    );
    let mut body = json!({
        "contents": [ { "role": "user", "parts": [ { "text": user } ] } ],
    });
    if !system.is_empty() {
        body["systemInstruction"] = json!({ "parts": [ { "text": system } ] });
    }
    let mut gen = Map::new();
    if let Some(t) = req.temperature {
        gen.insert("temperature".into(), json!(t));
    }
    if let Some(mt) = req.max_tokens {
        gen.insert("maxOutputTokens".into(), json!(mt));
    }
    if req.json_mode {
        gen.insert("responseMimeType".into(), json!("application/json"));
    }
    if !gen.is_empty() {
        body["generationConfig"] = Value::Object(gen);
    }
    let client = http_client(timeout)?;
    let mut rb = client
        .post(&url)
        .query(&[("key", p.api_key.as_str())])
        .json(&body);
    rb = apply_extra_headers(rb, &p.extra_headers);
    let v = send_json(rb, p.info.label).await?;
    let text = v
        .pointer("/candidates/0/content/parts")
        .and_then(|parts| parts.as_array())
        .map(|parts| {
            parts
                .iter()
                .filter(|x| x.get("thought").and_then(|t| t.as_bool()) != Some(true))
                .filter_map(|x| x.get("text").and_then(|t| t.as_str()))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default();
    Ok(LlmCallOutput {
        provider_used: p.kind.to_string(),
        model_used: v
            .get("modelVersion")
            .and_then(|m| m.as_str())
            .map(String::from)
            .unwrap_or(model),
        text,
        parsed_json: None,
        input_tokens: u64_at(&v, "/usageMetadata/promptTokenCount"),
        output_tokens: u64_at(&v, "/usageMetadata/candidatesTokenCount"),
    })
}

fn ollama_root(base: &str) -> String {
    let mut b = base.trim().trim_end_matches('/').to_string();
    for suffix in ["/v1", "/api"] {
        if b.ends_with(suffix) {
            b.truncate(b.len() - suffix.len());
        }
    }
    b
}

async fn call_ollama(
    p: &ResolvedProvider,
    system: &str,
    user: &str,
    req: &LlmCallInput,
    timeout: Duration,
) -> AppResult<LlmCallOutput> {
    let url = format!("{}/api/chat", ollama_root(&p.base_url));
    let mut messages = Vec::new();
    if !system.is_empty() {
        messages.push(json!({ "role": "system", "content": system }));
    }
    messages.push(json!({ "role": "user", "content": user }));
    let mut body = json!({ "model": p.model, "messages": messages, "stream": false });
    if req.json_mode {
        body["format"] = json!("json");
    }
    let mut options = Map::new();
    if let Some(t) = req.temperature {
        options.insert("temperature".into(), json!(t));
    }
    if let Some(mt) = req.max_tokens {
        options.insert("num_predict".into(), json!(mt));
    }
    if !options.is_empty() {
        body["options"] = Value::Object(options);
    }
    let client = http_client(timeout)?;
    let mut rb = client.post(&url).json(&body);
    if !p.api_key.is_empty() {
        rb = rb.bearer_auth(&p.api_key);
    }
    rb = apply_extra_headers(rb, &p.extra_headers);
    let v = send_json(rb, p.info.label).await?;
    Ok(LlmCallOutput {
        provider_used: p.kind.to_string(),
        model_used: v
            .get("model")
            .and_then(|m| m.as_str())
            .map(String::from)
            .unwrap_or_else(|| p.model.clone()),
        text: v
            .pointer("/message/content")
            .and_then(|c| c.as_str())
            .unwrap_or_default()
            .to_string(),
        parsed_json: None,
        input_tokens: u64_at(&v, "/prompt_eval_count"),
        output_tokens: u64_at(&v, "/eval_count"),
    })
}

async fn call_claude_cli(
    state: &AppState,
    p: &ResolvedProvider,
    system: &str,
    user: &str,
    timeout: Duration,
) -> AppResult<LlmCallOutput> {
    let custom = !p.cli_command.is_empty();
    let out = invoke_cli_agent(
        state,
        CliAgentCallInput {
            cli_name: if custom { "custom".into() } else { "claude".into() },
            custom_command: custom.then(|| p.cli_command.clone()),
            custom_args: p.cli_args.clone(),
            model: non_empty(&p.model),
            system_prompt: system.to_string(),
            goal: String::new(),
            task_prompt: user.to_string(),
            workdir: std::env::temp_dir(),
            envs: vec![],
            timeout_secs: timeout.as_secs(),
        },
    )
    .await?;
    if out.exit_code != 0 {
        return Err(AppError::BadGateway(format!(
            "{} exited with code {}: {}",
            out.cli_used,
            out.exit_code,
            truncate_str(out.stderr.trim(), 800)
        )));
    }
    Ok(LlmCallOutput {
        provider_used: p.kind.to_string(),
        model_used: if p.model.is_empty() {
            format!("{} (default)", out.cli_used)
        } else {
            p.model.clone()
        },
        text: out.stdout.trim().to_string(),
        parsed_json: None,
        input_tokens: None,
        output_tokens: None,
    })
}

/// Extract a JSON value from model output: raw JSON, ```json fences, or the
/// outermost `{...}` / `[...]` span.
pub fn extract_json(text: &str) -> Option<Value> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    if let Ok(v) = serde_json::from_str::<Value>(t) {
        return Some(v);
    }
    let mut search = t;
    while let Some(start) = search.find("```") {
        let after = &search[start + 3..];
        let body_start = after.find('\n').map(|i| i + 1).unwrap_or(0);
        let body = &after[body_start..];
        let Some(end) = body.find("```") else { break };
        if let Ok(v) = serde_json::from_str::<Value>(body[..end].trim()) {
            return Some(v);
        }
        search = &body[end + 3..];
    }
    for (open, close) in [('{', '}'), ('[', ']')] {
        if let (Some(s), Some(e)) = (t.find(open), t.rfind(close)) {
            if e > s {
                if let Ok(v) = serde_json::from_str::<Value>(&t[s..=e]) {
                    return Some(v);
                }
            }
        }
    }
    None
}

// =============================================================================
// Model discovery & local server probes
// =============================================================================

async fn list_models(
    info: &ProviderKindInfo,
    base_url: &str,
    api_key: &str,
    extra_headers: &Value,
    timeout: Duration,
) -> Result<Vec<String>, String> {
    let client = http_client(timeout).map_err(|e| e.to_string())?;
    let base = base_url.trim_end_matches('/');
    let fetch = |rb: reqwest::RequestBuilder| async move {
        let resp = rb.send().await.map_err(|e| e.without_url().to_string())?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| e.without_url().to_string())?;
        if !status.is_success() {
            return Err(format!("HTTP {status}: {}", truncate_str(&text, 300)));
        }
        serde_json::from_str::<Value>(&text).map_err(|e| format!("invalid JSON: {e}"))
    };
    let mut models: Vec<String> = match info.style {
        ApiStyle::OpenAi => {
            if base.is_empty() {
                return Err("base_url is required".into());
            }
            let mut rb = client.get(format!("{base}/models"));
            if !api_key.is_empty() {
                rb = rb.bearer_auth(api_key);
            }
            let v = fetch(apply_extra_headers(rb, extra_headers)).await?;
            let list = v.get("data").or_else(|| v.get("models")).cloned().unwrap_or(json!([]));
            json_string_array(&list)
        }
        ApiStyle::Anthropic => {
            if api_key.is_empty() {
                return Err("API key is required".into());
            }
            let rb = client
                .get(format!("{base}/models?limit=100"))
                .header("x-api-key", api_key)
                .header("anthropic-version", "2023-06-01");
            let v = fetch(apply_extra_headers(rb, extra_headers)).await?;
            json_string_array(v.get("data").unwrap_or(&json!([])))
        }
        ApiStyle::Gemini => {
            if api_key.is_empty() {
                return Err("API key is required".into());
            }
            let rb = client
                .get(format!("{base}/models"))
                .query(&[("key", api_key), ("pageSize", "200")]);
            let v = fetch(apply_extra_headers(rb, extra_headers)).await?;
            v.get("models")
                .and_then(|m| m.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter(|m| {
                            m.get("supportedGenerationMethods")
                                .and_then(|s| s.as_array())
                                .map(|s| s.iter().any(|x| x.as_str() == Some("generateContent")))
                                .unwrap_or(true)
                        })
                        .filter_map(|m| m.get("name").and_then(|n| n.as_str()))
                        .map(|n| n.trim_start_matches("models/").to_string())
                        .collect()
                })
                .unwrap_or_default()
        }
        ApiStyle::Ollama => {
            let mut rb = client.get(format!("{}/api/tags", ollama_root(base)));
            if !api_key.is_empty() {
                rb = rb.bearer_auth(api_key);
            }
            let v = fetch(apply_extra_headers(rb, extra_headers)).await?;
            json_string_array(v.get("models").unwrap_or(&json!([])))
        }
        ApiStyle::Cli => {
            if find_binary("claude").is_none() {
                return Err("claude CLI is not installed".into());
            }
            vec!["sonnet".into(), "opus".into(), "haiku".into()]
        }
    };
    models.dedup();
    Ok(models)
}

/// Candidate base URLs for a local server: the given one, plus the same URL on
/// `host.docker.internal` when it points at loopback (Brain running in Docker).
fn local_candidates(base: &str) -> Vec<String> {
    let mut out = vec![base.trim_end_matches('/').to_string()];
    if let Ok(mut u) = url::Url::parse(base.trim()) {
        if matches!(u.host_str(), Some("127.0.0.1") | Some("localhost") | Some("0.0.0.0"))
            && u.set_host(Some("host.docker.internal")).is_ok()
        {
            out.push(u.to_string().trim_end_matches('/').to_string());
        }
    }
    out
}

/// For local kinds pointing at loopback, return the first reachable candidate
/// (falls back to the original URL when none answer).
async fn resolve_local_base(info: &ProviderKindInfo, base: String) -> String {
    if !info.is_local || info.style == ApiStyle::Cli || base.is_empty() {
        return base;
    }
    let candidates = local_candidates(&base);
    if candidates.len() < 2 {
        return base;
    }
    for c in &candidates {
        if list_models(info, c, "", &json!({}), LOCAL_PROBE_TIMEOUT).await.is_ok() {
            return c.clone();
        }
    }
    base
}

/// Probe Ollama (with Docker host fallback) → (reachable base, installed models).
async fn probe_ollama(base: &str, timeout: Duration) -> Option<(String, Vec<String>)> {
    let info = kind_info("ollama")?;
    for c in local_candidates(base) {
        if let Ok(models) = list_models(info, &c, "", &json!({}), timeout).await {
            return Some((c, models));
        }
    }
    None
}

async fn probe_ollama_models(base: &str, timeout: Duration) -> Option<Vec<String>> {
    probe_ollama(base, timeout).await.map(|(_, m)| m)
}

async fn probe_local_server(client: reqwest::Client, kind: &'static str) -> Value {
    let Some(info) = kind_info(kind) else {
        return json!({ "provider_kind": kind, "reachable": false });
    };
    let default_base = default_base_url(info);
    let started = Instant::now();
    let mut base = default_base.clone();
    let mut result: Result<Vec<String>, String> = Err("not probed".into());
    for candidate in local_candidates(&default_base) {
        let url = if info.style == ApiStyle::Ollama {
            format!("{}/api/tags", ollama_root(&candidate))
        } else {
            format!("{}/models", candidate.trim_end_matches('/'))
        };
        let attempt: Result<Vec<String>, String> = async {
            let resp = client
                .get(&url)
                .send()
                .await
                .map_err(|e| e.without_url().to_string())?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status()));
            }
            let v: Value = resp.json().await.map_err(|e| e.without_url().to_string())?;
            let list = if info.style == ApiStyle::Ollama {
                v.get("models").cloned().unwrap_or(json!([]))
            } else {
                v.get("data").or_else(|| v.get("models")).cloned().unwrap_or(json!([]))
            };
            Ok(json_string_array(&list))
        }
        .await;
        let ok = attempt.is_ok();
        if ok || result.is_err() {
            result = attempt;
            if ok {
                base = candidate;
                break;
            }
        }
    }
    let latency_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(models) => json!({
            "provider_kind": kind,
            "kind": kind,
            "label": info.label,
            "name": info.label,
            "base_url": base,
            "reachable": true,
            "models": models,
            "latency_ms": latency_ms,
        }),
        Err(e) => json!({
            "provider_kind": kind,
            "kind": kind,
            "label": info.label,
            "name": info.label,
            "base_url": base,
            "reachable": false,
            "models": [],
            "latency_ms": latency_ms,
            "error": e,
        }),
    }
}

async fn probe_local_servers() -> Vec<Value> {
    let client = match reqwest::Client::builder()
        .timeout(LOCAL_PROBE_TIMEOUT)
        .connect_timeout(LOCAL_PROBE_TIMEOUT)
        .build()
    {
        Ok(c) => c,
        Err(_) => return vec![],
    };
    futures_util::future::join_all(
        ["ollama", "vllm", "lmstudio", "llamacpp"]
            .into_iter()
            .map(|k| probe_local_server(client.clone(), k)),
    )
    .await
}

// =============================================================================
// Headless CLI agents
// =============================================================================

#[derive(Debug, Clone)]
pub struct CliAgentCallInput {
    pub cli_name: String,
    pub custom_command: Option<String>,
    pub custom_args: Vec<String>,
    pub model: Option<String>,
    pub system_prompt: String,
    pub goal: String,
    pub task_prompt: String,
    pub workdir: std::path::PathBuf,
    pub envs: Vec<(String, String)>,
    pub timeout_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliAgentCallOutput {
    pub cli_used: String,
    pub binary_path: String,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
}

fn expand_tilde(p: &str) -> PathBuf {
    if let Some(rest) = p.strip_prefix("~/") {
        if let Some(h) = home_dir() {
            return h.join(rest);
        }
    }
    PathBuf::from(p)
}

/// Host home directory when running in Docker with host dirs mounted (HOST_HOME).
fn host_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOST_HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
}

fn current_uid() -> Option<u32> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    status
        .lines()
        .find(|l| l.starts_with("Uid:"))?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()
}

/// (uid, gid) of HOST_HOME's owner when we run as root and it is a non-root user.
#[cfg(unix)]
fn host_user_ids() -> Option<(u32, u32)> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::metadata(host_home_dir()?).ok()?;
    (current_uid() == Some(0) && meta.uid() != 0).then(|| (meta.uid(), meta.gid()))
}

fn cli_search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if let Some(h) = home_dir() {
        dirs.push(h.join(".local/bin"));
    }
    if let Some(h) = host_home_dir() {
        dirs.push(h.join(".local/bin"));
    }
    dirs.push(PathBuf::from("/usr/local/bin"));
    dirs.push(PathBuf::from("/usr/bin"));
    dirs.push(PathBuf::from("/host-usr-local-bin"));
    if let Some(h) = home_dir() {
        for extra in [".npm-global/bin", ".bun/bin", ".cargo/bin", ".volta/bin"] {
            dirs.push(h.join(extra));
        }
    }
    dirs.push(PathBuf::from("/opt/homebrew/bin"));
    dirs.push(PathBuf::from("/bin"));
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|d| !d.as_os_str().is_empty() && seen.insert(d.clone()));
    dirs
}

fn augmented_path() -> String {
    std::env::join_paths(cli_search_dirs())
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| std::env::var("PATH").unwrap_or_default())
}

fn is_executable(p: &FsPath) -> bool {
    let Ok(meta) = std::fs::metadata(p) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Locate an installed binary on `PATH` plus `~/.local/bin`, `/usr/local/bin`, `/usr/bin`.
pub fn find_binary(name: &str) -> Option<PathBuf> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    if name.contains('/') {
        let p = expand_tilde(name);
        return is_executable(&p).then_some(p);
    }
    cli_search_dirs()
        .into_iter()
        .map(|d| d.join(name))
        .find(|c| is_executable(c))
}

/// Build the Crew-style prompt: Role/System + Goal + Task.
pub fn build_crew_prompt(system: &str, goal: &str, task: &str) -> String {
    let (s, g, t) = (system.trim(), goal.trim(), task.trim());
    if s.is_empty() && g.is_empty() {
        return t.to_string();
    }
    let mut out = String::new();
    if !s.is_empty() {
        out.push_str("# Role / System\n");
        out.push_str(s);
        out.push_str("\n\n");
    }
    if !g.is_empty() {
        out.push_str("# Goal\n");
        out.push_str(g);
        out.push_str("\n\n");
    }
    if !t.is_empty() {
        out.push_str("# Task\n");
        out.push_str(t);
    }
    out.trim_end().to_string()
}

#[derive(Debug, Clone, PartialEq)]
struct CliPlan {
    cli_used: String,
    program: String,
    args: Vec<String>,
}

fn interpolate_cli_arg(arg: &str, prompt: &str, req: &CliAgentCallInput) -> String {
    arg.replace("{{prompt}}", prompt)
        .replace("{{model}}", req.model.as_deref().unwrap_or("").trim())
        .replace("{{system}}", req.system_prompt.trim())
        .replace("{{goal}}", req.goal.trim())
        .replace("{{task}}", req.task_prompt.trim())
}

/// Build program + argv for a CLI agent (pure; `ollama_default` used when no model).
fn build_cli_plan(req: &CliAgentCallInput, prompt: &str, ollama_default: &str) -> AppResult<CliPlan> {
    let name = req.cli_name.trim().to_lowercase();
    let model = req.model.as_deref().map(str::trim).filter(|m| !m.is_empty());
    let custom = req
        .custom_command
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty());
    let extra: Vec<String> = req
        .custom_args
        .iter()
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty())
        .collect();

    let builtin = |cli: &str, program: &str, args: Vec<String>| CliPlan {
        cli_used: cli.to_string(),
        program: program.to_string(),
        args,
    };

    let plan = match name.as_str() {
        "claude" | "claude-code" | "claude_code" if custom.is_none() => {
            let mut args = vec![];
            if let Some(m) = model {
                args.extend(["--model".to_string(), m.to_string()]);
            }
            args.extend(extra);
            args.extend(["-p".to_string(), prompt.to_string()]);
            builtin("claude", "claude", args)
        }
        "codex" if custom.is_none() => {
            let mut args = vec!["exec".to_string(), "--skip-git-repo-check".to_string()];
            if let Some(m) = model {
                args.extend(["-m".to_string(), m.to_string()]);
            }
            args.extend(extra);
            args.push(prompt.to_string());
            builtin("codex", "codex", args)
        }
        "gemini" | "gemini-cli" | "gemini_cli" if custom.is_none() => {
            let mut args = vec![];
            if let Some(m) = model {
                args.extend(["-m".to_string(), m.to_string()]);
            }
            args.extend(extra);
            args.extend(["-p".to_string(), prompt.to_string()]);
            builtin("gemini", "gemini", args)
        }
        "cursor-agent" | "cursor_agent" | "cursor-cli" | "cursor_cli" if custom.is_none() => {
            let mut args = vec![];
            if let Some(m) = model {
                args.extend(["--model".to_string(), m.to_string()]);
            }
            args.extend(extra);
            args.extend(["-p".to_string(), prompt.to_string()]);
            builtin("cursor-agent", "cursor-agent", args)
        }
        "opencode" | "opencode-cli" | "opencode_cli" if custom.is_none() => {
            let mut args = vec!["run".to_string()];
            if let Some(m) = model {
                args.extend(["-m".to_string(), m.to_string()]);
            }
            args.extend(extra);
            args.push(prompt.to_string());
            builtin("opencode", "opencode", args)
        }
        "grok" | "grok-cli" | "grok_cli" if custom.is_none() => {
            let mut args = vec![];
            if let Some(m) = model {
                args.extend(["-m".to_string(), m.to_string()]);
            }
            args.extend(extra);
            args.extend(["-p".to_string(), prompt.to_string()]);
            builtin("grok", "grok", args)
        }
        "copilot" | "copilot-cli" | "copilot_cli" if custom.is_none() => {
            let mut args = vec![];
            if let Some(m) = model {
                args.extend(["--model".to_string(), m.to_string()]);
            }
            args.extend(extra);
            args.extend(["-p".to_string(), prompt.to_string()]);
            builtin("copilot", "copilot", args)
        }
        "ollama" if custom.is_none() => {
            let m = model.unwrap_or(ollama_default).to_string();
            let mut args = vec!["run".to_string(), m];
            args.extend(extra);
            args.push(prompt.to_string());
            builtin("ollama", "ollama", args)
        }
        "aider" if custom.is_none() => {
            let mut args = vec!["--yes-always".to_string(), "--no-git".to_string()];
            if let Some(m) = model {
                args.extend(["--model".to_string(), m.to_string()]);
            }
            args.extend(extra);
            args.extend(["--message".to_string(), prompt.to_string()]);
            builtin("aider", "aider", args)
        }
        _ => {
            let command = match (custom, name.as_str()) {
                (Some(c), _) => c.to_string(),
                (None, "agy") => "agy".to_string(),
                (None, "custom") | (None, "") => {
                    return Err(AppError::BadRequest(
                        "custom CLI agents require a custom_command".into(),
                    ))
                }
                (None, other) => other.to_string(),
            };
            let mut parts = command.split_whitespace().map(String::from);
            let program = parts
                .next()
                .ok_or_else(|| AppError::BadRequest("custom_command is empty".into()))?;
            let raw_args: Vec<String> = parts.chain(extra).collect();
            let has_placeholder = raw_args.iter().any(|a| a.contains("{{prompt}}"));
            let mut args: Vec<String> = raw_args
                .iter()
                .map(|a| interpolate_cli_arg(a, prompt, req))
                .filter(|a| !a.is_empty())
                .collect();
            if !has_placeholder {
                args.push(prompt.to_string());
            }
            let cli_used = if name.is_empty() || name == "custom" {
                program.clone()
            } else {
                name.clone()
            };
            CliPlan {
                cli_used,
                program,
                args,
            }
        }
    };
    Ok(plan)
}

/// Run a headless CLI coding agent (claude, codex, gemini, ollama, aider, agy/custom).
pub async fn invoke_cli_agent(
    _state: &AppState,
    req: CliAgentCallInput,
) -> AppResult<CliAgentCallOutput> {
    let prompt = build_crew_prompt(&req.system_prompt, &req.goal, &req.task_prompt);
    if prompt.trim().is_empty() {
        return Err(AppError::BadRequest("CLI agent prompt is empty".into()));
    }
    let name = req.cli_name.trim().to_lowercase();
    // For the ollama CLI: discover the reachable server (127.0.0.1 or Docker host)
    // and its first installed model when none was requested.
    let mut ollama_host_env: Option<String> = None;
    let mut ollama_default = "llama3.2".to_string();
    if name == "ollama" && req.custom_command.as_deref().map(str::trim).unwrap_or("").is_empty() {
        let default_base = kind_info("ollama").map(default_base_url).unwrap_or_default();
        if let Some((base, models)) = probe_ollama(&default_base, LOCAL_PROBE_TIMEOUT).await {
            if base != default_base && std::env::var_os("OLLAMA_HOST").map(|v| v.is_empty()).unwrap_or(true) {
                ollama_host_env = Some(base);
            }
            if let Some(first) = models.into_iter().next() {
                ollama_default = first;
            }
        }
    }
    let plan = build_cli_plan(&req, &prompt, &ollama_default)?;
    let binary = find_binary(&plan.program).ok_or_else(|| {
        AppError::BadRequest(format!(
            "CLI '{}' is not installed (searched PATH, ~/.local/bin, /usr/local/bin, /usr/bin)",
            plan.program
        ))
    })?;
    let workdir = if !req.workdir.as_os_str().is_empty() && req.workdir.is_dir() {
        req.workdir.clone()
    } else {
        std::env::temp_dir()
    };
    let timeout = Duration::from_secs(if req.timeout_secs == 0 {
        600
    } else {
        req.timeout_secs.min(6 * 3600)
    });

    let mut cmd = Command::new(&binary);
    cmd.args(&plan.args)
        .current_dir(&workdir)
        .env("PATH", augmented_path())
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // In Docker the host's CLI auth/config lives under HOST_HOME (mounted at the same path).
    if let Some(h) = host_home_dir() {
        cmd.env("HOME", h);
    }
    if let Some(host) = &ollama_host_env {
        cmd.env("OLLAMA_HOST", host);
    }
    for (k, v) in &req.envs {
        cmd.env(k, v);
    }
    // In Docker (running as root) drop to the owner of HOST_HOME so CLI agents
    // don't create root-owned files in the user's ~/.claude etc.
    #[cfg(unix)]
    if let Some((uid, gid)) = host_user_ids() {
        use std::os::unix::fs::MetadataExt;
        if std::fs::metadata(&workdir).map(|m| m.uid() != uid).unwrap_or(false)
            && workdir != std::env::temp_dir()
        {
            let _ = std::os::unix::fs::chown(&workdir, Some(uid), Some(gid));
        }
        cmd.uid(uid).gid(gid);
    }
    let child = cmd.spawn().map_err(|e| {
        AppError::Internal(format!("Failed to spawn {}: {e}", binary.display()))
    })?;
    let output = match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(res) => res.map_err(|e| {
            AppError::Internal(format!("Failed waiting for {}: {e}", plan.cli_used))
        })?,
        Err(_) => {
            return Err(AppError::BadGateway(format!(
                "CLI '{}' timed out after {}s",
                plan.cli_used,
                timeout.as_secs()
            )))
        }
    };
    Ok(CliAgentCallOutput {
        cli_used: plan.cli_used,
        binary_path: binary.display().to_string(),
        exit_code: output.status.code().unwrap_or(-1),
        stdout: truncate_str(&String::from_utf8_lossy(&output.stdout), MAX_CLI_OUTPUT_BYTES),
        stderr: truncate_str(&String::from_utf8_lossy(&output.stderr), MAX_CLI_OUTPUT_BYTES),
    })
}

fn detected_clis() -> Vec<Value> {
    DETECTED_CLI_NAMES
        .iter()
        .map(|(name, label, example)| {
            let path = find_binary(name);
            let path_str = path.as_ref().map(|p| p.display().to_string());
            json!({
                "name": name,
                "label": label,
                "installed": path.is_some(),
                "path": path.map(|p| p.display().to_string()),
                "headless_example": example,
                "binary_path": path_str,
            })
        })
        .collect()
}

// =============================================================================
// SQL execution (Brain Postgres, external Postgres, SQLite)
// =============================================================================

fn normalize_db_kind(raw: &str) -> Option<&'static str> {
    match raw.trim().to_lowercase().replace('-', "_").as_str() {
        "brain" | "brain_postgres" | "brain_pg" | "internal" | "builtin" => Some("brain_postgres"),
        "postgres" | "postgresql" | "pg" => Some("postgres"),
        "sqlite" | "sqlite3" => Some("sqlite"),
        _ => None,
    }
}

fn infer_db_kind_from_dsn(dsn: &str) -> &'static str {
    let d = dsn.trim().to_lowercase();
    if d.is_empty() {
        "brain_postgres"
    } else if d.starts_with("postgres://") || d.starts_with("postgresql://") {
        "postgres"
    } else {
        "sqlite"
    }
}

fn clean_sql(sql: &str) -> AppResult<String> {
    let mut s = sql.trim();
    while let Some(stripped) = s.strip_suffix(';') {
        s = stripped.trim_end();
    }
    if s.is_empty() {
        return Err(AppError::BadRequest("SQL query is empty".into()));
    }
    Ok(s.to_string())
}

/// First SQL keyword (lowercased), skipping leading comments and parentheses.
fn first_keyword(sql: &str) -> String {
    let mut s = sql.trim_start();
    loop {
        if let Some(rest) = s.strip_prefix("--") {
            s = rest.split_once('\n').map(|(_, r)| r).unwrap_or("").trim_start();
        } else if let Some(rest) = s.strip_prefix("/*") {
            s = rest.split_once("*/").map(|(_, r)| r).unwrap_or("").trim_start();
        } else if let Some(rest) = s.strip_prefix('(') {
            s = rest.trim_start();
        } else {
            break;
        }
    }
    s.chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect::<String>()
        .to_lowercase()
}

const SENSITIVE_SQL_MARKERS: &[&str] = &[
    "api_keys",
    "oauth_",
    "workflow_model_providers",
    "workflow_db_connections",
    "ingestion_connectors",
    "pg_authid",
    "pg_shadow",
    "_to_xml",
    "dblink",
    "pg_read_file",
    "pg_read_binary_file",
    "pg_ls_dir",
    "pg_stat_file",
    "lo_import",
    "lo_export",
    "lo_get",
];

/// Whether a workflow SQL query needs an admin principal (writes, custom DSN, SQLite path).
pub fn sql_access_requires_admin(
    connection_id: Option<Uuid>,
    db_kind: Option<&str>,
    inline_dsn: Option<&str>,
    read_only: bool,
) -> bool {
    if !read_only {
        return true;
    }
    if inline_dsn.map(|d| !d.trim().is_empty()).unwrap_or(false) {
        return true;
    }
    if connection_id.is_none() {
        if let Some(k) = db_kind.and_then(normalize_db_kind) {
            return k != "brain_postgres";
        }
    }
    false
}

/// Enforce SQL access rules for a principal. Call before `execute_workflow_sql_query`.
pub fn ensure_sql_access(
    principal: &AuthPrincipal,
    connection_id: Option<Uuid>,
    db_kind: Option<&str>,
    inline_dsn: Option<&str>,
    sql: &str,
    read_only: bool,
) -> AppResult<()> {
    if principal.is_admin() {
        return Ok(());
    }
    if sql_access_requires_admin(connection_id, db_kind, inline_dsn, read_only) {
        return Err(AppError::Forbidden(
            "Admin privileges required for write queries, custom DSNs or SQLite paths".into(),
        ));
    }
    if connection_id.is_none() {
        let lower = sql.to_lowercase();
        if let Some(m) = SENSITIVE_SQL_MARKERS.iter().find(|m| lower.contains(*m)) {
            return Err(AppError::Forbidden(format!(
                "Admin privileges required to query sensitive Brain objects ('{m}')"
            )));
        }
    }
    Ok(())
}

fn sql_err(e: sqlx::Error) -> AppError {
    match e {
        sqlx::Error::Database(db) => AppError::BadRequest(format!("SQL error: {}", db.message())),
        other => AppError::BadGateway(format!("SQL execution failed: {other}")),
    }
}

/// Collects object keys in document order (serde_json::Map sorts keys).
struct KeyOrder(Vec<String>);

impl<'de> Deserialize<'de> for KeyOrder {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> serde::de::Visitor<'de> for V {
            type Value = KeyOrder;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut m: A) -> Result<KeyOrder, A::Error> {
                let mut keys = Vec::new();
                while let Some(k) = m.next_key::<String>()? {
                    m.next_value::<serde::de::IgnoredAny>()?;
                    if !keys.contains(&k) {
                        keys.push(k);
                    }
                }
                Ok(KeyOrder(keys))
            }
        }
        d.deserialize_map(V)
    }
}

fn rows_from_json_texts(texts: &[String], max_rows: usize) -> Value {
    let truncated = texts.len() > max_rows;
    let columns = texts
        .first()
        .and_then(|t| serde_json::from_str::<KeyOrder>(t).ok())
        .map(|k| k.0)
        .unwrap_or_default();
    let rows: Vec<Value> = texts
        .iter()
        .take(max_rows)
        .filter_map(|t| serde_json::from_str(t).ok())
        .collect();
    json!({
        "columns": columns,
        "row_count": rows.len(),
        "rows": rows,
        "truncated": truncated,
    })
}

fn decode_pg_cell(row: &PgRow, i: usize) -> Value {
    if let Ok(raw) = row.try_get_raw(i) {
        if raw.is_null() {
            return Value::Null;
        }
    }
    if let Ok(v) = row.try_get::<String, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<i64, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<i32, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<i16, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<f64, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<f32, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<bool, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<Value, _>(i) {
        return v;
    }
    if let Ok(v) = row.try_get::<Uuid, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<DateTime<Utc>, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<chrono::NaiveDateTime, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<chrono::NaiveDate, _>(i) {
        return json!(v);
    }
    if let Ok(v) = row.try_get::<Vec<String>, _>(i) {
        return json!(v);
    }
    let type_name = row.columns()[i].type_info().name().to_string();
    Value::String(format!("<{type_name}>"))
}

async fn run_pg_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    sql: &str,
    read_only: bool,
    max_rows: usize,
) -> AppResult<Value> {
    if read_only {
        sqlx::query("SET TRANSACTION READ ONLY")
            .execute(&mut **tx)
            .await
            .map_err(sql_err)?;
    }
    sqlx::query("SET LOCAL statement_timeout = '15s'")
        .execute(&mut **tx)
        .await
        .map_err(sql_err)?;

    let kw = first_keyword(sql);
    let wrap = matches!(kw.as_str(), "select" | "values" | "table") || (kw == "with" && read_only);
    if wrap {
        let wrapped = format!(
            "SELECT row_to_json(_brain_q)::text FROM (\n{sql}\n) AS _brain_q LIMIT {}",
            max_rows + 1
        );
        let texts: Vec<String> = sqlx::query_scalar::<_, String>(&wrapped)
            .fetch_all(&mut **tx)
            .await
            .map_err(sql_err)?;
        return Ok(rows_from_json_texts(&texts, max_rows));
    }

    let returns_rows = matches!(kw.as_str(), "explain" | "show" | "with")
        || sql.to_lowercase().contains("returning");
    if returns_rows {
        let pg_rows = sqlx::query(sql).fetch_all(&mut **tx).await.map_err(sql_err)?;
        let columns: Vec<String> = pg_rows
            .first()
            .map(|r| r.columns().iter().map(|c| c.name().to_string()).collect())
            .unwrap_or_default();
        let truncated = pg_rows.len() > max_rows;
        let rows: Vec<Value> = pg_rows
            .iter()
            .take(max_rows)
            .map(|r| {
                let mut obj = Map::new();
                for (i, c) in r.columns().iter().enumerate() {
                    obj.insert(c.name().to_string(), decode_pg_cell(r, i));
                }
                Value::Object(obj)
            })
            .collect();
        return Ok(json!({
            "columns": columns,
            "row_count": rows.len(),
            "rows": rows,
            "truncated": truncated,
        }));
    }

    let res = sqlx::query(sql).execute(&mut **tx).await.map_err(sql_err)?;
    Ok(json!({
        "columns": [],
        "rows": [],
        "row_count": 0,
        "truncated": false,
        "rows_affected": res.rows_affected(),
    }))
}

async fn run_pg_query(pool: &PgPool, sql: &str, read_only: bool, max_rows: usize) -> AppResult<Value> {
    let mut tx = pool.begin().await.map_err(sql_err)?;
    let result = run_pg_in_tx(&mut tx, sql, read_only, max_rows).await;
    if read_only || result.is_err() {
        let _ = tx.rollback().await;
    } else {
        tx.commit().await.map_err(sql_err)?;
    }
    result
}

fn sqlite_path(dsn: &str) -> String {
    let d = dsn.trim();
    let stripped = d
        .strip_prefix("sqlite://")
        .or_else(|| d.strip_prefix("sqlite:"))
        .or_else(|| d.strip_prefix("file:"))
        .unwrap_or(d);
    let no_query = stripped.split('?').next().unwrap_or(stripped);
    expand_tilde(no_query).display().to_string()
}

async fn run_sqlite_cli(
    bin: &FsPath,
    path: &str,
    stmt: &str,
    read_only: bool,
    safe: bool,
) -> AppResult<std::process::Output> {
    let mut args: Vec<&str> = vec!["-bail", "-json"];
    if read_only {
        args.push("-readonly");
    }
    if safe {
        args.push("-safe");
    }
    args.push(path);
    args.push(stmt);
    let child = Command::new(bin)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| AppError::Internal(format!("Failed to spawn sqlite3: {e}")))?;
    match tokio::time::timeout(Duration::from_secs(15), child.wait_with_output()).await {
        Ok(r) => r.map_err(|e| AppError::Internal(format!("sqlite3 failed: {e}"))),
        Err(_) => Err(AppError::BadGateway("SQLite query timed out after 15s".into())),
    }
}

async fn run_sqlite_query(dsn: &str, sql: &str, read_only: bool, max_rows: usize) -> AppResult<Value> {
    let path = sqlite_path(dsn);
    if path.is_empty() {
        return Err(AppError::BadRequest(
            "SQLite queries require a database file path".into(),
        ));
    }
    if path.starts_with('-') {
        return Err(AppError::BadRequest("Invalid SQLite database path".into()));
    }
    if sql.lines().any(|l| l.trim_start().starts_with('.')) {
        return Err(AppError::BadRequest(
            "SQLite dot-commands are not allowed".into(),
        ));
    }
    if path != ":memory:" && read_only && !FsPath::new(&path).is_file() {
        return Err(AppError::BadRequest(format!(
            "SQLite database not found: {path}"
        )));
    }
    let bin = find_binary("sqlite3").ok_or_else(|| {
        AppError::BadRequest("The sqlite3 CLI is not installed on this server".into())
    })?;
    let kw = first_keyword(sql);
    let wrap = matches!(kw.as_str(), "select" | "values") || (kw == "with" && read_only);
    let stmt = if wrap {
        format!("SELECT * FROM (\n{sql}\n) LIMIT {};", max_rows + 1)
    } else {
        format!("{sql};")
    };

    let mut output = run_sqlite_cli(&bin, &path, &stmt, read_only, true).await?;
    if !output.status.success() && String::from_utf8_lossy(&output.stderr).contains("unknown option") {
        output = run_sqlite_cli(&bin, &path, &stmt, read_only, false).await?;
    }
    if !output.status.success() {
        return Err(AppError::BadRequest(format!(
            "SQLite error: {}",
            truncate_str(String::from_utf8_lossy(&output.stderr).trim(), 800)
        )));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let text = stdout.trim();
    if text.is_empty() {
        return Ok(json!({ "columns": [], "rows": [], "row_count": 0, "truncated": false }));
    }
    match serde_json::from_str::<Vec<Value>>(text) {
        Ok(all) => {
            let columns = serde_json::from_str::<Vec<KeyOrder>>(text)
                .ok()
                .and_then(|v| v.into_iter().next())
                .map(|k| k.0)
                .unwrap_or_default();
            let truncated = all.len() > max_rows;
            let rows: Vec<Value> = all.into_iter().take(max_rows).collect();
            Ok(json!({
                "columns": columns,
                "row_count": rows.len(),
                "rows": rows,
                "truncated": truncated,
            }))
        }
        Err(_) => Ok(json!({
            "columns": [],
            "rows": [],
            "row_count": 0,
            "truncated": false,
            "raw_output": truncate_str(text, 64 * 1024),
        })),
    }
}

/// Execute a workflow SQL query and return
/// `{ columns, rows, row_count, truncated, db_kind, read_only, elapsed_ms }`.
///
/// Callers must enforce access with [`ensure_sql_access`] first.
pub async fn execute_workflow_sql_query(
    state: &AppState,
    connection_id: Option<Uuid>,
    db_kind: Option<&str>,
    inline_dsn: Option<&str>,
    sql: &str,
    read_only: bool,
    max_rows: usize,
) -> AppResult<Value> {
    let max_rows = max_rows.clamp(1, 10_000);
    let (kind, dsn, ro, conn_name) = if let Some(id) = connection_id {
        let row = fetch_db_connection(&state.pool, id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("DB connection {id} not found")))?;
        let kind = normalize_db_kind(&row.db_kind).ok_or_else(|| {
            AppError::BadRequest(format!("Unsupported db_kind '{}'", row.db_kind))
        })?;
        (kind, row.connection_uri.clone(), read_only || row.read_only, Some(row.name))
    } else {
        let dsn = inline_dsn
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_default();
        let kind = match db_kind.map(str::trim).filter(|s| !s.is_empty()) {
            Some(k) => normalize_db_kind(k).ok_or_else(|| {
                AppError::BadRequest(format!(
                    "Unsupported db_kind '{k}' (use brain_postgres, postgres or sqlite)"
                ))
            })?,
            None => infer_db_kind_from_dsn(&dsn),
        };
        (kind, dsn, read_only, None)
    };
    let sql = clean_sql(sql)?;
    let started = Instant::now();

    let mut result = match kind {
        "brain_postgres" => run_pg_query(&state.pool, &sql, ro, max_rows).await?,
        "postgres" => {
            if dsn.is_empty() {
                return Err(AppError::BadRequest(
                    "Postgres queries require a connection URI".into(),
                ));
            }
            let pool = PgPoolOptions::new()
                .max_connections(1)
                .acquire_timeout(Duration::from_secs(10))
                .connect(&dsn)
                .await
                .map_err(|e| {
                    AppError::BadGateway(scrub_secret(
                        &format!("Could not connect to Postgres: {e}"),
                        &dsn,
                    ))
                })?;
            let r = run_pg_query(&pool, &sql, ro, max_rows).await;
            pool.close().await;
            r.map_err(|e| match e {
                AppError::BadGateway(m) => AppError::BadGateway(scrub_secret(&m, &dsn)),
                AppError::BadRequest(m) => AppError::BadRequest(scrub_secret(&m, &dsn)),
                other => other,
            })?
        }
        "sqlite" => run_sqlite_query(&dsn, &sql, ro, max_rows).await?,
        other => {
            return Err(AppError::BadRequest(format!(
                "Unsupported db_kind '{other}'"
            )))
        }
    };
    if let Some(obj) = result.as_object_mut() {
        obj.insert("db_kind".into(), json!(kind));
        obj.insert("read_only".into(), json!(ro));
        obj.insert("elapsed_ms".into(), json!(started.elapsed().as_millis() as u64));
        if let Some(name) = conn_name {
            obj.insert("connection_name".into(), json!(name));
        }
    }
    Ok(result)
}

// =============================================================================
// REST: Model providers
// =============================================================================

fn normalize_cli_args(v: Option<Value>) -> Value {
    match v {
        Some(Value::Array(arr)) => Value::Array(
            arr.into_iter()
                .filter_map(|x| match x {
                    Value::String(s) => Some(Value::String(s)),
                    Value::Null => None,
                    other => Some(Value::String(other.to_string())),
                })
                .collect(),
        ),
        Some(Value::String(s)) => {
            Value::Array(s.split_whitespace().map(|p| json!(p)).collect())
        }
        _ => json!([]),
    }
}

fn normalize_models(v: Option<Value>) -> Value {
    match v {
        Some(Value::Array(arr)) => Value::Array(arr),
        Some(Value::String(s)) => Value::Array(
            s.split(',')
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .map(|x| json!(x))
                .collect(),
        ),
        _ => json!([]),
    }
}

fn provider_kind_catalog(state: &AppState) -> Vec<Value> {
    PROVIDER_KINDS
        .iter()
        .map(|i| {
            json!({
                "provider_kind": i.kind,
                "label": i.label,
                "default_base_url": default_base_url(i),
                "default_model": i.default_model,
                "requires_api_key": i.requires_api_key,
                "is_local": i.is_local,
                "env_keys": i.env_keys,
                "env_configured": env_api_key(state, i).is_some(),
            })
        })
        .collect()
}

pub async fn list_providers_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let rows = sqlx::query_as::<_, ProviderRow>(
        "SELECT * FROM workflow_model_providers ORDER BY is_default DESC, name ASC",
    )
    .fetch_all(&state.pool)
    .await?;
    let providers: Vec<Value> = rows.iter().map(ProviderRow::to_public).collect();

    let env_providers: Vec<Value> = ENV_FALLBACK_ORDER
        .iter()
        .filter_map(|k| kind_info(k))
        .filter_map(|info| {
            env_api_key(&state, info).map(|(var, _)| {
                json!({
                    "provider_kind": info.kind,
                    "label": info.label,
                    "env_var": var,
                    "base_url": default_base_url(info),
                    "default_model": info.default_model,
                    "has_api_key": true,
                })
            })
        })
        .collect();

    let (local_servers, detected) = tokio::join!(
        probe_local_servers(),
        tokio::task::spawn_blocking(detected_clis)
    );
    let detected_clis = detected.unwrap_or_default();

    Ok(Json(json!({
        "providers": providers,
        "env_providers": env_providers,
        "local_servers": local_servers,
        "detected_clis": detected_clis,
        "provider_kinds": provider_kind_catalog(&state),
    })))
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateProviderRequest {
    pub name: Option<String>,
    pub provider_kind: String,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub default_model: Option<String>,
    pub models: Option<Value>,
    pub extra_headers: Option<Value>,
    pub cli_command: Option<String>,
    pub cli_args: Option<Value>,
    pub enabled: Option<bool>,
    pub is_default: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct UpdateProviderRequest {
    pub name: Option<String>,
    pub provider_kind: Option<String>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub default_model: Option<String>,
    pub models: Option<Value>,
    pub extra_headers: Option<Value>,
    pub cli_command: Option<String>,
    pub cli_args: Option<Value>,
    pub enabled: Option<bool>,
    pub is_default: Option<bool>,
}

fn parse_kind(raw: &str) -> AppResult<&'static str> {
    normalize_provider_kind(raw).ok_or_else(|| {
        AppError::BadRequest(format!(
            "Unsupported provider_kind '{raw}'. Supported: {}",
            PROVIDER_KINDS
                .iter()
                .map(|k| k.kind)
                .collect::<Vec<_>>()
                .join(", ")
        ))
    })
}

fn validate_headers(v: &Value) -> AppResult<()> {
    if !v.is_object() {
        return Err(AppError::BadRequest("extra_headers must be a JSON object".into()));
    }
    Ok(())
}

pub async fn create_provider_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateProviderRequest>,
) -> AppResult<(StatusCode, Json<Value>)> {
    require_admin(&state, &headers).await?;
    let kind = parse_kind(&req.provider_kind)?;
    let info = kind_info(kind).expect("kind catalog");
    let name = clean_opt(&req.name).unwrap_or_else(|| info.label.to_string());
    let api_key = clean_opt(&req.api_key)
        .filter(|k| !is_redacted(k))
        .unwrap_or_default();
    let base_url = clean_opt(&req.base_url).unwrap_or_default();
    if kind == "openai_compatible" && base_url.is_empty() {
        return Err(AppError::BadRequest(
            "openai_compatible providers require a base_url".into(),
        ));
    }
    let extra_headers = req.extra_headers.clone().unwrap_or_else(|| json!({}));
    validate_headers(&extra_headers)?;
    let extra_headers = merge_header_values(&extra_headers, &json!({}));

    let mut tx = state.pool.begin().await?;
    let row = sqlx::query_as::<_, ProviderRow>(
        r#"
        INSERT INTO workflow_model_providers
            (name, provider_kind, base_url, api_key, default_model, models, extra_headers,
             cli_command, cli_args, enabled, is_default)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        RETURNING *
        "#,
    )
    .bind(&name)
    .bind(kind)
    .bind(&base_url)
    .bind(&api_key)
    .bind(clean_opt(&req.default_model).unwrap_or_default())
    .bind(normalize_models(req.models.clone()))
    .bind(&extra_headers)
    .bind(clean_opt(&req.cli_command).unwrap_or_default())
    .bind(normalize_cli_args(req.cli_args.clone()))
    .bind(req.enabled.unwrap_or(true))
    .bind(req.is_default.unwrap_or(false))
    .fetch_one(&mut *tx)
    .await?;
    if row.is_default {
        sqlx::query(
            "UPDATE workflow_model_providers SET is_default = false WHERE id <> $1 AND is_default",
        )
        .bind(row.id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "provider": row.to_public() })),
    ))
}

pub async fn patch_provider_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<UpdateProviderRequest>,
) -> AppResult<Json<Value>> {
    require_admin(&state, &headers).await?;
    let existing = fetch_provider(&state.pool, id)
        .await?
        .ok_or_else(|| AppError::NotFound("Model provider not found".into()))?;

    let kind = match req.provider_kind.as_deref() {
        Some(k) => parse_kind(k)?.to_string(),
        None => existing.provider_kind.clone(),
    };
    let name = match req.name.as_deref().map(str::trim) {
        Some("") => return Err(AppError::BadRequest("Provider name cannot be empty".into())),
        Some(n) => n.to_string(),
        None => existing.name.clone(),
    };
    // api_key: omitted or "***" keeps the stored secret; "" clears it.
    let api_key = match req.api_key.as_deref() {
        None => existing.api_key.clone(),
        Some(k) if is_redacted(k) => existing.api_key.clone(),
        Some(k) => k.trim().to_string(),
    };
    let base_url = req
        .base_url
        .as_deref()
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| existing.base_url.clone());
    if kind == "openai_compatible" && base_url.is_empty() {
        return Err(AppError::BadRequest(
            "openai_compatible providers require a base_url".into(),
        ));
    }
    let extra_headers = match &req.extra_headers {
        Some(h) => {
            validate_headers(h)?;
            merge_header_values(h, &existing.extra_headers)
        }
        None => existing.extra_headers.clone(),
    };
    let models = if req.models.is_some() {
        normalize_models(req.models.clone())
    } else {
        existing.models.clone()
    };
    let cli_args = if req.cli_args.is_some() {
        normalize_cli_args(req.cli_args.clone())
    } else {
        existing.cli_args.clone()
    };

    let mut tx = state.pool.begin().await?;
    let row = sqlx::query_as::<_, ProviderRow>(
        r#"
        UPDATE workflow_model_providers SET
            name = $2, provider_kind = $3, base_url = $4, api_key = $5, default_model = $6,
            models = $7, extra_headers = $8, cli_command = $9, cli_args = $10,
            enabled = $11, is_default = $12, updated_at = now()
        WHERE id = $1
        RETURNING *
        "#,
    )
    .bind(id)
    .bind(&name)
    .bind(&kind)
    .bind(&base_url)
    .bind(&api_key)
    .bind(
        req.default_model
            .as_deref()
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|| existing.default_model.clone()),
    )
    .bind(&models)
    .bind(&extra_headers)
    .bind(
        req.cli_command
            .as_deref()
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|| existing.cli_command.clone()),
    )
    .bind(&cli_args)
    .bind(req.enabled.unwrap_or(existing.enabled))
    .bind(req.is_default.unwrap_or(existing.is_default))
    .fetch_one(&mut *tx)
    .await?;
    if row.is_default {
        sqlx::query(
            "UPDATE workflow_model_providers SET is_default = false WHERE id <> $1 AND is_default",
        )
        .bind(row.id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(Json(json!({ "provider": row.to_public() })))
}

pub async fn delete_provider_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_admin(&state, &headers).await?;
    let mut tx = state.pool.begin().await?;
    let res = sqlx::query("DELETE FROM workflow_model_providers WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound("Model provider not found".into()));
    }
    sqlx::query("UPDATE workflows SET default_provider_id = NULL WHERE default_provider_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "deleted": true, "id": id })))
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct DiscoverModelsRequest {
    pub provider_id: Option<Uuid>,
    pub provider_kind: Option<String>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
}

pub async fn discover_models_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<DiscoverModelsRequest>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let inline_key = clean_opt(&req.api_key).filter(|k| !is_redacted(k));
    let inline_base = clean_opt(&req.base_url);

    let (info, base_url, api_key, extra_headers, row_id) = if let Some(id) = req.provider_id {
        let row = fetch_provider(&state.pool, id)
            .await?
            .ok_or_else(|| AppError::NotFound("Model provider not found".into()))?;
        let kind = match clean_opt(&req.provider_kind) {
            Some(k) => parse_kind(&k)?,
            None => normalize_provider_kind(&row.provider_kind).unwrap_or("openai_compatible"),
        };
        let info = kind_info(kind).expect("kind catalog");
        let api_key = inline_key
            .or_else(|| non_empty(&row.api_key))
            .or_else(|| env_api_key(&state, info).map(|(_, k)| k))
            .unwrap_or_default();
        let base = inline_base
            .or_else(|| non_empty(&row.base_url))
            .unwrap_or_else(|| default_base_url(info));
        (info, base, api_key, row.extra_headers.clone(), Some(id))
    } else {
        let raw = clean_opt(&req.provider_kind).ok_or_else(|| {
            AppError::BadRequest("provider_id or provider_kind is required".into())
        })?;
        let info = kind_info(parse_kind(&raw)?).expect("kind catalog");
        let api_key = inline_key
            .or_else(|| env_api_key(&state, info).map(|(_, k)| k))
            .unwrap_or_default();
        let base = inline_base.unwrap_or_else(|| default_base_url(info));
        (info, base, api_key, json!({}), None)
    };

    let started = Instant::now();
    let result = list_models(info, &base_url, &api_key, &extra_headers, Duration::from_secs(10)).await;
    let latency_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(models) => {
            if let Some(id) = row_id {
                if !models.is_empty() {
                    let _ = sqlx::query(
                        "UPDATE workflow_model_providers SET models = $2, updated_at = now() WHERE id = $1",
                    )
                    .bind(id)
                    .bind(json!(models))
                    .execute(&state.pool)
                    .await;
                }
            }
            Ok(Json(json!({
                "ok": true,
                "provider_kind": info.kind,
                "base_url": base_url,
                "models": models,
                "latency_ms": latency_ms,
                "message": format!("Discovered {} model(s) in {latency_ms} ms", models.len()),
            })))
        }
        Err(e) => Ok(Json(json!({
            "ok": false,
            "provider_kind": info.kind,
            "base_url": base_url,
            "models": [],
            "latency_ms": latency_ms,
            "message": e,
        }))),
    }
}

// =============================================================================
// REST: DB connections
// =============================================================================

#[derive(Debug, Clone, Deserialize)]
pub struct CreateDbConnectionRequest {
    pub name: String,
    pub db_kind: Option<String>,
    pub connection_uri: Option<String>,
    pub read_only: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct UpdateDbConnectionRequest {
    pub name: Option<String>,
    pub db_kind: Option<String>,
    pub connection_uri: Option<String>,
    pub read_only: Option<bool>,
}

fn validate_db_connection(kind: &str, uri: &str) -> AppResult<()> {
    match kind {
        "postgres" => {
            let l = uri.to_lowercase();
            if !(l.starts_with("postgres://") || l.starts_with("postgresql://")) {
                return Err(AppError::BadRequest(
                    "Postgres connections require a postgres:// or postgresql:// URI".into(),
                ));
            }
        }
        "sqlite" => {
            if sqlite_path(uri).is_empty() {
                return Err(AppError::BadRequest(
                    "SQLite connections require a database file path".into(),
                ));
            }
        }
        _ => {}
    }
    Ok(())
}

fn parse_db_kind(raw: &str) -> AppResult<&'static str> {
    normalize_db_kind(raw).ok_or_else(|| {
        AppError::BadRequest(format!(
            "Unsupported db_kind '{raw}' (use postgres, sqlite or brain_postgres)"
        ))
    })
}

pub async fn list_db_connections_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let rows = sqlx::query_as::<_, DbConnectionRow>(
        "SELECT * FROM workflow_db_connections ORDER BY name ASC",
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(json!({
        "connections": rows.iter().map(DbConnectionRow::to_public).collect::<Vec<_>>(),
        "builtin": [{
            "id": null,
            "name": "Brain Postgres (this server)",
            "db_kind": "brain_postgres",
            "connection_uri": "",
            "has_password": false,
            "read_only": true,
        }],
        "sqlite_available": find_binary("sqlite3").is_some(),
    })))
}

pub async fn create_db_connection_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateDbConnectionRequest>,
) -> AppResult<(StatusCode, Json<Value>)> {
    require_admin(&state, &headers).await?;
    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("Connection name is required".into()));
    }
    let uri = clean_opt(&req.connection_uri).unwrap_or_default();
    let kind = match clean_opt(&req.db_kind) {
        Some(k) => parse_db_kind(&k)?,
        None => infer_db_kind_from_dsn(&uri),
    };
    validate_db_connection(kind, &uri)?;
    let row = sqlx::query_as::<_, DbConnectionRow>(
        r#"
        INSERT INTO workflow_db_connections (name, db_kind, connection_uri, read_only)
        VALUES ($1, $2, $3, $4)
        RETURNING *
        "#,
    )
    .bind(name)
    .bind(kind)
    .bind(&uri)
    .bind(req.read_only.unwrap_or(true))
    .fetch_one(&state.pool)
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "connection": row.to_public() })),
    ))
}

pub async fn patch_db_connection_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<UpdateDbConnectionRequest>,
) -> AppResult<Json<Value>> {
    require_admin(&state, &headers).await?;
    let existing = fetch_db_connection(&state.pool, id)
        .await?
        .ok_or_else(|| AppError::NotFound("DB connection not found".into()))?;
    let name = match req.name.as_deref().map(str::trim) {
        Some("") => return Err(AppError::BadRequest("Connection name cannot be empty".into())),
        Some(n) => n.to_string(),
        None => existing.name.clone(),
    };
    let kind = match req.db_kind.as_deref() {
        Some(k) => parse_db_kind(k)?.to_string(),
        None => existing.db_kind.clone(),
    };
    let uri = match req.connection_uri.as_deref() {
        None => existing.connection_uri.clone(),
        Some(u) => merge_dsn_secret(u, &existing.connection_uri),
    };
    validate_db_connection(&kind, &uri)?;
    let row = sqlx::query_as::<_, DbConnectionRow>(
        r#"
        UPDATE workflow_db_connections SET
            name = $2, db_kind = $3, connection_uri = $4, read_only = $5, updated_at = now()
        WHERE id = $1
        RETURNING *
        "#,
    )
    .bind(id)
    .bind(&name)
    .bind(&kind)
    .bind(&uri)
    .bind(req.read_only.unwrap_or(existing.read_only))
    .fetch_one(&state.pool)
    .await?;
    Ok(Json(json!({ "connection": row.to_public() })))
}

pub async fn delete_db_connection_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_admin(&state, &headers).await?;
    let res = sqlx::query("DELETE FROM workflow_db_connections WHERE id = $1")
        .bind(id)
        .execute(&state.pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound("DB connection not found".into()));
    }
    Ok(Json(json!({ "deleted": true, "id": id })))
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct TestDbConnectionRequest {
    pub connection_id: Option<Uuid>,
    pub db_kind: Option<String>,
    pub connection_uri: Option<String>,
    pub dsn: Option<String>,
    pub sql: Option<String>,
    pub read_only: Option<bool>,
    pub max_rows: Option<usize>,
}

pub async fn test_db_connection_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<TestDbConnectionRequest>,
) -> AppResult<Json<Value>> {
    let principal = require_auth(&state, &headers).await?;
    let read_only = req.read_only.unwrap_or(true);
    let sql = clean_opt(&req.sql).unwrap_or_else(|| "SELECT 1 AS ok".to_string());
    let max_rows = req.max_rows.unwrap_or(50).clamp(1, 1000);
    let inline = clean_opt(&req.connection_uri).or_else(|| clean_opt(&req.dsn));
    let db_kind = clean_opt(&req.db_kind);

    // A saved connection is used as-is unless the client sent an edited URI,
    // in which case redacted secrets are restored from the saved row.
    let (conn_id, inline_dsn) = match (req.connection_id, inline) {
        (Some(id), None) => (Some(id), None),
        (Some(id), Some(uri)) => {
            let existing = fetch_db_connection(&state.pool, id)
                .await?
                .ok_or_else(|| AppError::NotFound("DB connection not found".into()))?;
            let merged = merge_dsn_secret(&uri, &existing.connection_uri);
            if merged == existing.connection_uri {
                (Some(id), None)
            } else {
                (None, Some(merged))
            }
        }
        (None, uri) => (None, uri),
    };

    ensure_sql_access(
        &principal,
        conn_id,
        db_kind.as_deref(),
        inline_dsn.as_deref(),
        &sql,
        read_only,
    )?;

    let started = Instant::now();
    let outcome = execute_workflow_sql_query(
        &state,
        conn_id,
        db_kind.as_deref(),
        inline_dsn.as_deref(),
        &sql,
        read_only,
        max_rows,
    )
    .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(result) => {
            let n = result.get("row_count").and_then(|v| v.as_u64()).unwrap_or(0);
            Ok(Json(json!({
                "ok": true,
                "latency_ms": latency_ms,
                "message": format!("Connected — query returned {n} row(s) in {latency_ms} ms"),
                "result": result,
            })))
        }
        Err(AppError::NotFound(m)) => Err(AppError::NotFound(m)),
        Err(e) => {
            let msg = match &inline_dsn {
                Some(d) => scrub_secret(&e.to_string(), d),
                None => e.to_string(),
            };
            Ok(Json(json!({
                "ok": false,
                "latency_ms": latency_ms,
                "message": msg,
            })))
        }
    }
}

// =============================================================================
// REST: Workflow templates
// =============================================================================

#[derive(Debug, Clone, Deserialize)]
pub struct CreateTemplateRequest {
    pub slug: Option<String>,
    pub name: String,
    pub category: Option<String>,
    pub badge: Option<String>,
    pub tagline: Option<String>,
    pub description: Option<String>,
    pub required_capabilities: Option<Value>,
    pub graph_spec: Value,
}

pub fn slugify(s: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in s.trim().to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
    }
    out.trim_end_matches('-').chars().take(80).collect()
}

pub async fn list_templates_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let templates = sqlx::query_as::<_, WorkflowTemplate>(
        "SELECT * FROM workflow_templates ORDER BY is_builtin DESC, category ASC, name ASC",
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(json!({ "templates": templates })))
}

pub async fn create_template_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateTemplateRequest>,
) -> AppResult<(StatusCode, Json<Value>)> {
    require_auth(&state, &headers).await?;
    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("Template name is required".into()));
    }
    if !req.graph_spec.is_object() {
        return Err(AppError::BadRequest(
            "graph_spec must be a JSON object with nodes/edges".into(),
        ));
    }
    let mut slug = clean_opt(&req.slug)
        .map(|s| slugify(&s))
        .unwrap_or_else(|| slugify(name));
    if slug.is_empty() {
        slug = format!("template-{}", &Uuid::new_v4().simple().to_string()[..8]);
    }
    let caps = match req.required_capabilities.clone() {
        Some(v @ Value::Array(_)) => v,
        _ => json!([]),
    };
    let tpl = sqlx::query_as::<_, WorkflowTemplate>(
        r#"
        INSERT INTO workflow_templates
            (slug, name, category, badge, tagline, description, is_builtin, required_capabilities, graph_spec)
        VALUES ($1, $2, $3, $4, $5, $6, false, $7, $8)
        ON CONFLICT (slug) DO UPDATE SET
            name = EXCLUDED.name,
            category = EXCLUDED.category,
            badge = EXCLUDED.badge,
            tagline = EXCLUDED.tagline,
            description = EXCLUDED.description,
            required_capabilities = EXCLUDED.required_capabilities,
            graph_spec = EXCLUDED.graph_spec,
            updated_at = now()
        WHERE workflow_templates.is_builtin = false
        RETURNING *
        "#,
    )
    .bind(&slug)
    .bind(name)
    .bind(clean_opt(&req.category).unwrap_or_else(|| "general".to_string()))
    .bind(clean_opt(&req.badge).unwrap_or_default())
    .bind(clean_opt(&req.tagline).unwrap_or_default())
    .bind(req.description.as_deref().map(str::trim).unwrap_or(""))
    .bind(&caps)
    .bind(&req.graph_spec)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| {
        AppError::Conflict(format!(
            "A built-in template with slug '{slug}' already exists"
        ))
    })?;
    Ok((StatusCode::CREATED, Json(json!({ "template": tpl }))))
}

pub async fn delete_template_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let is_builtin: Option<bool> =
        sqlx::query_scalar("SELECT is_builtin FROM workflow_templates WHERE id = $1")
            .bind(id)
            .fetch_optional(&state.pool)
            .await?;
    match is_builtin {
        None => Err(AppError::NotFound("Template not found".into())),
        Some(true) => Err(AppError::Forbidden(
            "Built-in templates cannot be deleted".into(),
        )),
        Some(false) => {
            sqlx::query("DELETE FROM workflow_templates WHERE id = $1")
                .bind(id)
                .execute(&state.pool)
                .await?;
            Ok(Json(json!({ "deleted": true, "id": id })))
        }
    }
}

// =============================================================================
// Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn cli_req(name: &str) -> CliAgentCallInput {
        CliAgentCallInput {
            cli_name: name.into(),
            custom_command: None,
            custom_args: vec![],
            model: None,
            system_prompt: String::new(),
            goal: String::new(),
            task_prompt: "do it".into(),
            workdir: PathBuf::new(),
            envs: vec![],
            timeout_secs: 5,
        }
    }

    #[test]
    fn test_normalize_provider_kind_aliases() {
        assert_eq!(normalize_provider_kind("OpenAI"), Some("openai"));
        assert_eq!(normalize_provider_kind("google"), Some("gemini"));
        assert_eq!(normalize_provider_kind("grok"), Some("xai"));
        assert_eq!(normalize_provider_kind("lm-studio"), Some("lmstudio"));
        assert_eq!(normalize_provider_kind("llama.cpp"), Some("llamacpp"));
        assert_eq!(normalize_provider_kind("openai-compatible"), Some("openai_compatible"));
        assert_eq!(normalize_provider_kind("claude-cli"), Some("claude_cli"));
        assert_eq!(normalize_provider_kind("nope"), None);
        for k in PROVIDER_KINDS {
            assert_eq!(normalize_provider_kind(k.kind), Some(k.kind));
        }
    }

    #[test]
    fn test_model_inference() {
        assert_eq!(infer_kind_from_model("gpt-4o"), Some("openai"));
        assert_eq!(infer_kind_from_model("claude-sonnet-4-5"), Some("anthropic"));
        assert_eq!(infer_kind_from_model("gemini-2.5-pro"), Some("gemini"));
        assert_eq!(infer_kind_from_model("grok-4"), Some("xai"));
        assert_eq!(infer_kind_from_model("meta-llama/llama-3-70b"), Some("openrouter"));
        assert_eq!(infer_kind_from_model("llama3.2"), None);
        assert!(model_matches_kind("ollama", "llama3.2"));
        assert!(!model_matches_kind("ollama", "claude-opus-4"));
        assert!(!model_matches_kind("openai", "llama3.2"));
    }

    #[test]
    fn test_extract_json_variants() {
        assert_eq!(extract_json(r#"{"a":1}"#), Some(json!({"a":1})));
        assert_eq!(
            extract_json("Here you go:\n```json\n{\"ok\": true}\n```\nthanks"),
            Some(json!({"ok": true}))
        );
        assert_eq!(
            extract_json("prefix [1, 2, 3] suffix"),
            Some(json!([1, 2, 3]))
        );
        assert_eq!(extract_json("The answer is {\"x\": \"y\"}."), Some(json!({"x": "y"})));
        assert_eq!(extract_json("no json here"), None);
        assert_eq!(extract_json(""), None);
    }

    #[test]
    fn test_dsn_redaction_and_merge() {
        let dsn = "postgres://user:s3cret@db.example.com:5432/app?sslmode=require";
        let red = redact_dsn(dsn);
        assert!(!red.contains("s3cret"));
        assert!(red.contains("user:***@db.example.com"));
        assert_eq!(merge_dsn_secret(&red, dsn), dsn);
        let edited = red.replace("/app", "/other");
        let merged = merge_dsn_secret(&edited, dsn);
        assert!(merged.contains("s3cret") && merged.contains("/other"));
        let qp = "postgres://db/app?user=u&password=hunter22";
        assert!(!redact_dsn(qp).contains("hunter22"));
        assert_eq!(dsn_password(qp).as_deref(), Some("hunter22"));
        assert_eq!(redact_dsn("/tmp/x.db"), "/tmp/x.db");
        assert_eq!(
            scrub_secret("failed for s3cret", dsn),
            "failed for ***"
        );
    }

    #[test]
    fn test_header_merge_preserves_secrets() {
        let old = json!({"Authorization": "Bearer abc", "X-Org": "o1"});
        let new = json!({"Authorization": "***", "X-Org": "o2", "X-New": "n"});
        let merged = merge_header_values(&new, &old);
        assert_eq!(merged["Authorization"], "Bearer abc");
        assert_eq!(merged["X-Org"], "o2");
        assert_eq!(merged["X-New"], "n");
        assert_eq!(redact_header_values(&old)["Authorization"], "***");
    }

    #[test]
    fn test_build_crew_prompt() {
        assert_eq!(build_crew_prompt("", "", " task "), "task");
        let p = build_crew_prompt("You are a reviewer", "Ship it", "Review X");
        assert!(p.starts_with("# Role / System\nYou are a reviewer"));
        assert!(p.contains("# Goal\nShip it"));
        assert!(p.ends_with("# Task\nReview X"));
    }

    #[test]
    fn test_cli_plans() {
        let mut r = cli_req("claude");
        r.model = Some("sonnet".into());
        let p = build_cli_plan(&r, "hi", "llama3.2").unwrap();
        assert_eq!(p.program, "claude");
        assert_eq!(p.args, vec!["--model", "sonnet", "-p", "hi"]);

        let p = build_cli_plan(&cli_req("codex"), "hi", "llama3.2").unwrap();
        assert_eq!(p.args, vec!["exec", "--skip-git-repo-check", "hi"]);

        let mut r = cli_req("gemini-cli");
        r.model = Some("gemini-2.5-pro".into());
        let p = build_cli_plan(&r, "hi", "x").unwrap();
        assert_eq!((p.program.as_str(), p.args.clone()), ("gemini", vec!["-m".to_string(), "gemini-2.5-pro".into(), "-p".into(), "hi".into()]));

        let p = build_cli_plan(&cli_req("ollama"), "hi", "qwen3").unwrap();
        assert_eq!(p.args, vec!["run", "qwen3", "hi"]);

        let p = build_cli_plan(&cli_req("aider"), "hi", "x").unwrap();
        assert_eq!(p.args, vec!["--yes-always", "--no-git", "--message", "hi"]);

        let mut r = cli_req("custom");
        r.custom_command = Some("agy chat".into());
        r.custom_args = vec!["--prompt={{prompt}}".into(), "--json".into()];
        let p = build_cli_plan(&r, "hi", "x").unwrap();
        assert_eq!(p.program, "agy");
        assert_eq!(p.args, vec!["chat", "--prompt=hi", "--json"]);

        let mut r = cli_req("agy");
        r.custom_args = vec!["--headless".into()];
        let p = build_cli_plan(&r, "hi", "x").unwrap();
        assert_eq!(p.program, "agy");
        assert_eq!(p.args, vec!["--headless", "hi"]);

        assert!(build_cli_plan(&cli_req("custom"), "hi", "x").is_err());
    }

    #[test]
    fn test_sql_helpers() {
        assert_eq!(clean_sql("  SELECT 1 ;; ").unwrap(), "SELECT 1");
        assert!(clean_sql(" ; ").is_err());
        assert_eq!(first_keyword("-- c\n/* x */ (SELECT 1)"), "select");
        assert_eq!(first_keyword("WITH a AS (SELECT 1) SELECT * FROM a"), "with");
        assert_eq!(normalize_db_kind("PostgreSQL"), Some("postgres"));
        assert_eq!(normalize_db_kind("brain-postgres"), Some("brain_postgres"));
        assert_eq!(infer_db_kind_from_dsn(""), "brain_postgres");
        assert_eq!(infer_db_kind_from_dsn("postgresql://x/y"), "postgres");
        assert_eq!(infer_db_kind_from_dsn("/tmp/a.db"), "sqlite");
        assert_eq!(sqlite_path("sqlite:///tmp/a.db?mode=ro"), "/tmp/a.db");
    }

    #[test]
    fn test_sql_access_rules() {
        assert!(!sql_access_requires_admin(None, Some("brain_postgres"), None, true));
        assert!(!sql_access_requires_admin(None, None, None, true));
        assert!(sql_access_requires_admin(None, None, None, false));
        assert!(sql_access_requires_admin(None, Some("postgres"), Some("postgres://x"), true));
        assert!(sql_access_requires_admin(None, Some("sqlite"), None, true));
        assert!(!sql_access_requires_admin(Some(Uuid::new_v4()), None, None, true));

        let oauth = AuthPrincipal::OAuthAccess {
            client_id: "c".into(),
            scopes: vec!["mcp".into()],
        };
        assert!(ensure_sql_access(&oauth, None, None, None, "SELECT count(*) FROM workflows", true).is_ok());
        assert!(ensure_sql_access(&oauth, None, None, None, "SELECT * FROM api_keys", true).is_err());
        assert!(ensure_sql_access(&oauth, None, None, None, "DELETE FROM workflows", false).is_err());
        assert!(ensure_sql_access(&AuthPrincipal::LocalOpen, None, None, None, "SELECT * FROM api_keys", false).is_ok());
    }

    #[test]
    fn test_rows_from_json_texts_preserves_column_order() {
        let texts = vec![
            r#"{"zeta":1,"alpha":"a"}"#.to_string(),
            r#"{"zeta":2,"alpha":"b"}"#.to_string(),
            r#"{"zeta":3,"alpha":"c"}"#.to_string(),
        ];
        let v = rows_from_json_texts(&texts, 2);
        assert_eq!(v["columns"], json!(["zeta", "alpha"]));
        assert_eq!(v["row_count"], 2);
        assert_eq!(v["truncated"], true);
        assert_eq!(v["rows"][1]["alpha"], "b");
    }

    #[test]
    fn test_slugify_and_ollama_root() {
        assert_eq!(slugify("  My Cool Template!! v2 "), "my-cool-template-v2");
        assert_eq!(ollama_root("http://127.0.0.1:11434/v1/"), "http://127.0.0.1:11434");
        assert_eq!(ollama_root("http://h:11434/api"), "http://h:11434");
        assert_eq!(normalize_cli_args(Some(json!("--a --b"))), json!(["--a", "--b"]));
    }

    #[test]
    fn test_local_candidates_docker_fallback() {
        assert_eq!(
            local_candidates("http://127.0.0.1:11434"),
            vec!["http://127.0.0.1:11434", "http://host.docker.internal:11434"]
        );
        assert_eq!(
            local_candidates("http://localhost:8000/v1/"),
            vec!["http://localhost:8000/v1", "http://host.docker.internal:8000/v1"]
        );
        assert_eq!(local_candidates("http://gpu-box:8000/v1"), vec!["http://gpu-box:8000/v1"]);
    }
}
