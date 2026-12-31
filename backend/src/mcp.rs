use axum::{
    extract::State,
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use uuid::Uuid;

use crate::{
    auth::require_mcp_auth,
    core::{
        build_timeline, graph_query, hybrid_search, merge_threads, resume_handoff, store_turn,
        update_thread_handoff,
    },
    error::AppError,
    models::{GraphQueryInput, ResumeInput, SearchRequest, StoreTurnInput, Topic},
    AppState,
};

#[derive(Debug, Deserialize)]
pub struct JsonRpcRequest {
    #[allow(dead_code)]
    pub jsonrpc: Option<String>,
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Option<Value>,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    code: i32,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

fn ok_rpc(id: Option<Value>, result: Value, session_id: &str) -> Response {
    let body = JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: Some(result),
        error: None,
    };
    let mut resp = (StatusCode::OK, Json(body)).into_response();
    if let Ok(hv) = HeaderValue::from_str(session_id) {
        resp.headers_mut().insert("mcp-session-id", hv);
    }
    resp
}

fn err_rpc(id: Option<Value>, code: i32, message: impl Into<String>, session_id: &str) -> Response {
    let body = JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: None,
        error: Some(JsonRpcError {
            code,
            message: message.into(),
            data: None,
        }),
    };
    let mut resp = (StatusCode::OK, Json(body)).into_response();
    if let Ok(hv) = HeaderValue::from_str(session_id) {
        resp.headers_mut().insert("mcp-session-id", hv);
    }
    resp
}

pub async fn mcp_get() -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, "POST, DELETE")],
        Json(json!({ "error": "Use POST /mcp for JSON-RPC Streamable HTTP requests" })),
    )
        .into_response()
}

pub async fn mcp_delete(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    require_mcp_auth(&state, &headers).await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

pub async fn mcp_post(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<JsonRpcRequest>,
) -> Result<Response, AppError> {
    require_mcp_auth(&state, &headers).await?;

    let session_id = headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    if req.method.starts_with("notifications/") || (req.id.is_none() && req.method == "initialized")
    {
        let mut resp = StatusCode::ACCEPTED.into_response();
        if let Ok(hv) = HeaderValue::from_str(&session_id) {
            resp.headers_mut().insert("mcp-session-id", hv);
        }
        return Ok(resp);
    }

    let id = req.id.clone();
    let params = req.params.unwrap_or_else(|| json!({}));

    let resp = match req.method.as_str() {
        "initialize" => {
            let requested_version = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2025-03-26");
            let protocol_version = match requested_version {
                "2024-11-05" => "2024-11-05",
                _ => "2025-03-26",
            };
            ok_rpc(
                id,
                json!({
                    "protocolVersion": protocol_version,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "prompts": { "listChanged": false },
                        "resources": { "subscribe": false, "listChanged": false }
                    },
                    "serverInfo": {
                        "name": "brain-neural-memory",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": "Brain is your cross-agent persistent memory and knowledge graph. ALWAYS call memory_resume or memory_recall BEFORE answering questions about prior work, and ALWAYS call memory_store_turn AFTER answering with updated handoff state, entities, and relations (unless the user says off the record / private)."
                }),
                &session_id,
            )
        }
        "ping" => ok_rpc(id, json!({}), &session_id),
        "tools/list" => ok_rpc(id, json!({ "tools": mcp_tools_schema() }), &session_id),
        "tools/call" => {
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match dispatch_tool(&state, tool_name, args).await {
                Ok(val) => {
                    let text =
                        serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
                    ok_rpc(
                        id,
                        json!({
                            "content": [{ "type": "text", "text": text }],
                            "structuredContent": val,
                            "isError": false
                        }),
                        &session_id,
                    )
                }
                Err(e) => ok_rpc(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": format!("Error: {e}") }],
                        "isError": true
                    }),
                    &session_id,
                ),
            }
        }
        "prompts/list" => ok_rpc(id, json!({ "prompts": mcp_prompts_list() }), &session_id),
        "prompts/get" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match get_prompt(&state, name, &args).await {
                Ok(result) => ok_rpc(id, result, &session_id),
                Err(e) => err_rpc(id, -32602, e.to_string(), &session_id),
            }
        }
        "resources/list" => ok_rpc(
            id,
            json!({ "resources": mcp_resources_list() }),
            &session_id,
        ),
        "resources/read" => {
            let uri = params.get("uri").and_then(|v| v.as_str()).unwrap_or("");
            match read_resource(&state, uri).await {
                Ok(contents) => ok_rpc(id, json!({ "contents": contents }), &session_id),
                Err(e) => err_rpc(id, -32602, e.to_string(), &session_id),
            }
        }
        other => err_rpc(id, -32601, format!("Method not found: {other}"), &session_id),
    };

    Ok(resp)
}

async fn dispatch_tool(state: &AppState, name: &str, args: Value) -> Result<Value, AppError> {
    match name {
        "memory_recall" => {
            let req = SearchRequest {
                query: args
                    .get("query")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                mode: args
                    .get("mode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("hybrid")
                    .to_string(),
                agent: args.get("agent").and_then(|v| v.as_str()).map(String::from),
                topic: args.get("topic").and_then(|v| v.as_str()).map(String::from),
                date_from: args
                    .get("date_from")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                date_to: args
                    .get("date_to")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                pinned_only: args
                    .get("pinned_only")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                include_private: args
                    .get("include_private")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                limit: args.get("limit").and_then(|v| v.as_i64()),
            };
            let res = hybrid_search(state, req).await?;
            Ok(serde_json::to_value(res).unwrap_or_default())
        }
        "memory_resume" => {
            let input: ResumeInput = serde_json::from_value(args)
                .map_err(|e| AppError::BadRequest(format!("Invalid memory_resume args: {e}")))?;
            let res = resume_handoff(state, input).await?;
            Ok(serde_json::to_value(res).unwrap_or_default())
        }
        "memory_store_turn" => {
            let input: StoreTurnInput = serde_json::from_value(args)
                .map_err(|e| AppError::BadRequest(format!("Invalid memory_store_turn args: {e}")))?;
            let res = store_turn(state, input).await?;
            Ok(serde_json::to_value(res).unwrap_or_default())
        }
        "memory_update_handoff" => {
            let thread_id: Uuid = args
                .get("thread_id")
                .and_then(|v| v.as_str())
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or_else(|| AppError::BadRequest("Valid thread_id UUID is required".into()))?;
            let thread = update_thread_handoff(
                state,
                thread_id,
                args.get("title").and_then(|v| v.as_str()).map(String::from),
                args.get("current_goal")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                args.get("key_decisions").cloned(),
                args.get("open_next_steps").cloned(),
                args.get("summary")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                args.get("is_private").and_then(|v| v.as_bool()),
            )
            .await?;
            Ok(serde_json::to_value(thread).unwrap_or_default())
        }
        "memory_graph_query" => {
            let input: GraphQueryInput = serde_json::from_value(args)
                .map_err(|e| AppError::BadRequest(format!("Invalid memory_graph_query args: {e}")))?;
            let res = graph_query(state, input).await?;
            Ok(serde_json::to_value(res).unwrap_or_default())
        }
        "memory_list_timeline" => {
            let res = build_timeline(
                state,
                args.get("date_from").and_then(|v| v.as_str()),
                args.get("date_to").and_then(|v| v.as_str()),
                args.get("agent").and_then(|v| v.as_str()),
                args.get("topic").and_then(|v| v.as_str()),
                args.get("include_private")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                args.get("limit").and_then(|v| v.as_i64()).unwrap_or(50),
            )
            .await?;
            Ok(res)
        }
        "memory_manage" => {
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .ok_or_else(|| AppError::BadRequest("action is required".into()))?;
            match action {
                "pin" | "unpin" => {
                    let mid = parse_uuid_arg(&args, "memory_id")?;
                    let pinned = action == "pin";
                    sqlx::query("UPDATE memories SET pinned = $2, updated_at = now() WHERE id = $1")
                        .bind(mid)
                        .bind(pinned)
                        .execute(&state.pool)
                        .await?;
                    Ok(json!({ "ok": true, "memory_id": mid, "pinned": pinned }))
                }
                "set_private" => {
                    let is_private = args
                        .get("is_private")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(true);
                    if let Ok(mid) = parse_uuid_arg(&args, "memory_id") {
                        sqlx::query(
                            "UPDATE memories SET is_private = $2, updated_at = now() WHERE id = $1",
                        )
                        .bind(mid)
                        .bind(is_private)
                        .execute(&state.pool)
                        .await?;
                        Ok(json!({ "ok": true, "memory_id": mid, "is_private": is_private }))
                    } else {
                        let tid = parse_uuid_arg(&args, "thread_id")?;
                        sqlx::query(
                            "UPDATE threads SET is_private = $2, updated_at = now() WHERE id = $1",
                        )
                        .bind(tid)
                        .bind(is_private)
                        .execute(&state.pool)
                        .await?;
                        Ok(json!({ "ok": true, "thread_id": tid, "is_private": is_private }))
                    }
                }
                "delete_memory" => {
                    let mid = parse_uuid_arg(&args, "memory_id")?;
                    sqlx::query("DELETE FROM memories WHERE id = $1")
                        .bind(mid)
                        .execute(&state.pool)
                        .await?;
                    Ok(json!({ "ok": true, "deleted_memory_id": mid }))
                }
                "delete_thread" => {
                    let tid = parse_uuid_arg(&args, "thread_id")?;
                    sqlx::query("DELETE FROM threads WHERE id = $1")
                        .bind(tid)
                        .execute(&state.pool)
                        .await?;
                    Ok(json!({ "ok": true, "deleted_thread_id": tid }))
                }
                "merge_threads" => {
                    let target = parse_uuid_arg(&args, "target_thread_id")?;
                    let sources: Vec<Uuid> = args
                        .get("source_thread_ids")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|x| x.as_str().and_then(|s| Uuid::parse_str(s).ok()))
                                .collect()
                        })
                        .unwrap_or_default();
                    let merged = merge_threads(state, target, &sources, None).await?;
                    Ok(serde_json::to_value(merged).unwrap_or_default())
                }
                "update_memory" => {
                    let mid = parse_uuid_arg(&args, "memory_id")?;
                    let content = args.get("content").and_then(|v| v.as_str());
                    let summary = args.get("summary").and_then(|v| v.as_str());
                    let tags: Option<Vec<String>> = args
                        .get("tags")
                        .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok());
                    let status_reset = content.is_some() || summary.is_some();
                    sqlx::query(
                        r#"
                        UPDATE memories
                        SET content = COALESCE($2, content),
                            summary = COALESCE($3, summary),
                            tags = COALESCE($4, tags),
                            embedding_status = CASE WHEN $5 THEN 'pending' ELSE embedding_status END,
                            embedding_claimed_at = CASE WHEN $5 THEN NULL ELSE embedding_claimed_at END,
                            updated_at = now()
                        WHERE id = $1
                        "#,
                    )
                    .bind(mid)
                    .bind(content)
                    .bind(summary)
                    .bind(tags)
                    .bind(status_reset)
                    .execute(&state.pool)
                    .await?;
                    if status_reset {
                        state.worker_notify.notify_one();
                    }
                    Ok(json!({ "ok": true, "memory_id": mid }))
                }
                other => Err(AppError::BadRequest(format!(
                    "Unsupported memory_manage action: {other}"
                ))),
            }
        }
        other => Err(AppError::NotFound(format!("Unknown MCP tool: {other}"))),
    }
}

fn parse_uuid_arg(args: &Value, key: &str) -> Result<Uuid, AppError> {
    args.get(key)
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| AppError::BadRequest(format!("Valid UUID required for '{key}'")))
}

fn mcp_tools_schema() -> Value {
    json!([
        {
            "name": "memory_recall",
            "description": "Hybrid Reciprocal Rank Fusion (RRF) search across all agents, topics, and dates combining pgvectorscale DiskANN cosine vector search, Postgres full-text search, and knowledge-graph neighborhood boost. Call BEFORE answering any question that may relate to prior cross-agent context.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Semantic or keyword search query" },
                    "mode": { "type": "string", "enum": ["hybrid", "vector", "keyword", "graph"], "default": "hybrid" },
                    "agent": { "type": "string", "description": "Optional agent filter (e.g. antigravity, claude-code, claude-desktop, chatgpt, grok, cursor, windsurf, codex, gemini-cli)" },
                    "topic": { "type": "string", "description": "Optional topic name or slug filter" },
                    "date_from": { "type": "string", "description": "Optional start date YYYY-MM-DD" },
                    "date_to": { "type": "string", "description": "Optional end date YYYY-MM-DD" },
                    "pinned_only": { "type": "boolean", "default": false, "description": "Return only pinned memories" },
                    "limit": { "type": "integer", "default": 10, "minimum": 1, "maximum": 100 },
                    "include_private": { "type": "boolean", "default": false }
                },
                "required": ["query"]
            }
        },
        {
            "name": "memory_resume",
            "description": "One-call cross-agent handoff brief! Call this when switching agents or continuing a conversation thread. Returns thread metadata, rolling handoff (current_goal, key_decisions, open_next_steps, summary), recent verbatim turns with source_agent provenance, connected knowledge graph entities/relations, and a ready-to-continue markdown handoff_brief.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "topic": { "type": "string", "description": "Topic slug or name to resume" },
                    "thread_id": { "type": "string", "description": "Exact thread UUID to resume" },
                    "date": { "type": "string", "description": "Optional date YYYY-MM-DD" },
                    "query": { "type": "string", "description": "Optional semantic query to find the right thread" },
                    "recent_turns": { "type": "integer", "default": 8, "minimum": 1, "maximum": 50 },
                    "target_agent": { "type": "string", "description": "Name of the agent resuming the thread (e.g. antigravity, claude-code, claude-desktop, chatgpt, grok, cursor)" },
                    "include_private": { "type": "boolean", "default": false }
                }
            }
        },
        {
            "name": "memory_store_turn",
            "description": "Ultra-fast non-blocking write! Persists user/assistant turns into Postgres immediately (async background DiskANN embedding) and updates topic, thread provenance, rolling handoff state, and knowledge graph nodes/edges. Call AFTER answering unless the user explicitly requested off-the-record / private.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "source_agent": { "type": "string", "description": "Exact identifier of your agent (e.g. antigravity, claude-code, claude-desktop, chatgpt, grok, cursor, windsurf, codex, gemini-cli)" },
                    "topic": { "type": "string", "description": "Topic name or slug (auto-created if new)" },
                    "user_message": { "type": "string", "description": "The user's prompt/message" },
                    "assistant_message": { "type": "string", "description": "Your response" },
                    "content": { "type": "string", "description": "Fallback single content string if user/assistant are not split" },
                    "role": { "type": "string", "default": "turn" },
                    "thread_id": { "type": "string", "description": "Existing thread UUID when continuing a thread" },
                    "thread_title": { "type": "string", "description": "Optional human-readable title for the thread" },
                    "date": { "type": "string", "description": "YYYY-MM-DD (defaults to today UTC)" },
                    "model": { "type": "string", "description": "Model name used for this turn" },
                    "summary": { "type": "string", "description": "Concise 1-sentence summary of this turn" },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "is_private": { "type": "boolean", "default": false },
                    "pinned": { "type": "boolean", "default": false },
                    "handoff": {
                        "type": "object",
                        "properties": {
                            "current_goal": { "type": "string" },
                            "key_decisions": { "type": "array", "items": { "type": "string" } },
                            "open_next_steps": { "type": "array", "items": { "type": "string" } },
                            "summary": { "type": "string" }
                        }
                    },
                    "entities": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string" },
                                "node_type": { "type": "string", "description": "entity, project, decision, person, concept, tool, service, topic, agent" },
                                "description": { "type": "string" }
                            },
                            "required": ["name"]
                        }
                    },
                    "relations": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "source": { "type": "string" },
                                "source_type": { "type": "string" },
                                "relation": { "type": "string" },
                                "target": { "type": "string" },
                                "target_type": { "type": "string" },
                                "weight": { "type": "number" }
                            },
                            "required": ["source", "relation", "target"]
                        }
                    }
                },
                "required": ["source_agent", "topic"]
            }
        },
        {
            "name": "memory_update_handoff",
            "description": "Update rolling handoff state (current_goal, key_decisions, open_next_steps, summary, title) on an existing thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "thread_id": { "type": "string" },
                    "title": { "type": "string" },
                    "current_goal": { "type": "string" },
                    "key_decisions": { "type": "array", "items": { "type": "string" } },
                    "open_next_steps": { "type": "array", "items": { "type": "string" } },
                    "summary": { "type": "string" },
                    "is_private": { "type": "boolean" }
                },
                "required": ["thread_id"]
            }
        },
        {
            "name": "memory_graph_query",
            "description": "Multi-hop recursive knowledge graph traversal (1..=3 hops) starting from an entity name, node_id, topic, or agent. Returns connected nodes, edges, and supporting evidence_memories.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "entity": { "type": "string", "description": "Entity name to start traversal from" },
                    "node_id": { "type": "string", "description": "Exact graph_node UUID" },
                    "topic": { "type": "string", "description": "Topic slug or name" },
                    "agent": { "type": "string", "description": "Agent name" },
                    "hops": { "type": "integer", "default": 2, "minimum": 1, "maximum": 3 },
                    "limit": { "type": "integer", "default": 80, "minimum": 1, "maximum": 300 }
                }
            }
        },
        {
            "name": "memory_list_timeline",
            "description": "List dates, topics, and conversation threads chronologically with activity heatmap counts and agent provenance.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "date_from": { "type": "string", "description": "YYYY-MM-DD" },
                    "date_to": { "type": "string", "description": "YYYY-MM-DD" },
                    "topic": { "type": "string" },
                    "agent": { "type": "string" },
                    "include_private": { "type": "boolean", "default": false },
                    "limit": { "type": "integer", "default": 50 }
                }
            }
        },
        {
            "name": "memory_manage",
            "description": "Manage stored memories and threads: pin, unpin, set_private, delete_memory, delete_thread, merge_threads, or update_memory.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": {
                        "type": "string",
                        "enum": ["pin", "unpin", "set_private", "delete_memory", "delete_thread", "merge_threads", "update_memory"]
                    },
                    "memory_id": { "type": "string" },
                    "thread_id": { "type": "string" },
                    "target_thread_id": { "type": "string" },
                    "source_thread_ids": { "type": "array", "items": { "type": "string" } },
                    "is_private": { "type": "boolean" },
                    "content": { "type": "string" },
                    "summary": { "type": "string" },
                    "tags": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["action"]
            }
        }
    ])
}

fn mcp_prompts_list() -> Value {
    json!([
        {
            "name": "brain-loop",
            "description": "Mandatory cross-agent memory protocol: read before answering, write after answering, and respect off-the-record privacy."
        },
        {
            "name": "brain-resume",
            "description": "Resume an ongoing conversation seamlessly from another AI agent using Brain handoff state.",
            "arguments": [
                {
                    "name": "topic",
                    "description": "Optional topic or keyword to resume",
                    "required": false
                }
            ]
        },
        {
            "name": "brain-handoff",
            "description": "Prepare and persist a clean cross-agent handoff summary before switching to another AI agent.",
            "arguments": [
                {
                    "name": "target_agent",
                    "description": "Optional agent you are handing off to (e.g. claude-code, chatgpt, antigravity, grok)",
                    "required": false
                }
            ]
        }
    ])
}

async fn get_prompt(state: &AppState, name: &str, args: &Value) -> Result<Value, AppError> {
    match name {
        "brain-loop" => Ok(json!({
            "description": "Mandatory cross-agent Brain memory loop",
            "messages": [
                {
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": "Follow the Brain Cross-Agent Memory Loop on EVERY substantive turn:\n1. BEFORE ANSWERING: Call `memory_resume` (if continuing a topic/thread or switching agents) or `memory_recall` (for semantic + keyword + graph lookup). Never say you lack prior context without checking Brain first.\n2. ANSWER: Incorporate the retrieved `current_goal`, `key_decisions`, `open_next_steps`, recent turns, and graph relations.\n3. AFTER ANSWERING: Call `memory_store_turn` with your exact `source_agent`, `date` (YYYY-MM-DD), `topic`, `thread_id` (if continuing), `user_message`, `assistant_message`, updated `handoff`, and extracted `entities` + `relations`.\n4. PRIVACY ESCAPE HATCH: If the user says 'off the record', '[private]', or 'don't store this', skip `memory_store_turn` or pass `is_private: true` as requested and confirm."
                    }
                }
            ]
        })),
        "brain-resume" => {
            let topic = args.get("topic").and_then(|v| v.as_str()).map(String::from);
            let brief = match resume_handoff(
                state,
                ResumeInput {
                    topic: topic.clone(),
                    thread_id: None,
                    date: None,
                    query: None,
                    recent_turns: Some(8),
                    target_agent: None,
                    include_private: false,
                },
            )
            .await
            {
                Ok(r) => r.handoff_brief,
                Err(_) => format!(
                    "Call `memory_resume` (topic: {}) or `memory_list_timeline` to inspect recent threads and continue seamlessly.",
                    topic.unwrap_or_else(|| "latest".into())
                ),
            };
            Ok(json!({
                "description": "Resume cross-agent conversation from Brain",
                "messages": [
                    {
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": brief
                        }
                    }
                ]
            }))
        }
        "brain-handoff" => {
            let target = args
                .get("target_agent")
                .and_then(|v| v.as_str())
                .unwrap_or("the next AI agent");
            Ok(json!({
                "description": "Prepare a clean handoff before switching agents",
                "messages": [
                    {
                        "role": "user",
                        "content": {
                            "type": "text",
                            "text": format!("Prepare a crisp handoff for {target}: call `memory_update_handoff` (or `memory_store_turn`) with our exact `current_goal`, finalized `key_decisions`, concrete `open_next_steps`, concise `summary`, and key `entities` + `relations` so {target} can resume immediately with `memory_resume`.")
                        }
                    }
                ]
            }))
        }
        other => Err(AppError::NotFound(format!("Unknown prompt: {other}"))),
    }
}

fn mcp_resources_list() -> Value {
    json!([
        {
            "uri": "brain://timeline/recent",
            "name": "Recent Memory Timeline",
            "description": "Chronological summary of recent dates, topics, threads, and participating agents",
            "mimeType": "application/json"
        },
        {
            "uri": "brain://handoff/latest",
            "name": "Latest Cross-Agent Handoff Brief",
            "description": "Ready-to-continue markdown handoff brief for the most recently active thread",
            "mimeType": "text/markdown"
        },
        {
            "uri": "brain://topics",
            "name": "All Brain Topics",
            "description": "List of all topics in the cross-agent memory store",
            "mimeType": "application/json"
        }
    ])
}

async fn read_resource(state: &AppState, uri: &str) -> Result<Value, AppError> {
    match uri {
        "brain://timeline/recent" => {
            let timeline = build_timeline(state, None, None, None, None, false, 25).await?;
            Ok(json!([{
                "uri": uri,
                "mimeType": "application/json",
                "text": serde_json::to_string_pretty(&timeline).unwrap_or_default()
            }]))
        }
        "brain://handoff/latest" => {
            let text = match resume_handoff(
                state,
                ResumeInput {
                    topic: None,
                    thread_id: None,
                    date: None,
                    query: None,
                    recent_turns: Some(8),
                    target_agent: None,
                    include_private: false,
                },
            )
            .await
            {
                Ok(r) => r.handoff_brief,
                Err(_) => "# No active threads yet\nStore a turn with `memory_store_turn` to start building cross-agent memory.\n".to_string(),
            };
            Ok(json!([{
                "uri": uri,
                "mimeType": "text/markdown",
                "text": text
            }]))
        }
        "brain://topics" => {
            let topics = sqlx::query_as::<_, Topic>(
                "SELECT id, slug, name, description, color, created_at, updated_at FROM topics ORDER BY updated_at DESC",
            )
            .fetch_all(&state.pool)
            .await?;
            Ok(json!([{
                "uri": uri,
                "mimeType": "application/json",
                "text": serde_json::to_string_pretty(&topics).unwrap_or_default()
            }]))
        }
        other => Err(AppError::NotFound(format!("Unknown resource URI: {other}"))),
    }
}
