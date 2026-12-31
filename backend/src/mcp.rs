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
        build_timeline, escape_like_pattern, graph_query, hybrid_search, merge_threads,
        resume_handoff, store_turn, update_thread_handoff,
    },
    error::AppError,
    models::{
        CodeSymbolDto, GraphEdgeDto, GraphNodeDto, GraphQueryInput, Memory, ProjectWithStats,
        ResumeInput, SearchRequest, StoreTurnInput, Topic, Workspace, WorkspaceFileSummary,
        WorkspaceSnapshot, WorkspaceWithProject,
    },
    workspaces::validate_relative_path,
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
                memory_type: args
                    .get("memory_type")
                    .and_then(|v| v.as_str())
                    .map(String::from),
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
        "workspace_list" => {
            let project_id = args
                .get("project_id")
                .and_then(|v| v.as_str())
                .and_then(|s| Uuid::parse_str(s).ok());
            let machine_name = args
                .get("machine_name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);

            let projects = sqlx::query_as::<_, ProjectWithStats>(
                r#"
                SELECT p.id, p.slug, p.name, p.description, p.repo_url, p.default_branch, p.metadata,
                       (SELECT COUNT(*)::bigint FROM workspaces w WHERE w.project_id = p.id) AS workspace_count,
                       (SELECT COUNT(*)::bigint FROM workspace_files wf WHERE wf.project_id = p.id AND NOT wf.is_deleted) AS file_count,
                       (SELECT COUNT(*)::bigint FROM code_symbols cs WHERE cs.project_id = p.id) AS symbol_count,
                       p.created_at, p.updated_at
                FROM projects p
                WHERE ($1::uuid IS NULL OR p.id = $1)
                ORDER BY p.updated_at DESC
                "#,
            )
            .bind(project_id)
            .fetch_all(&state.pool)
            .await?;

            let workspaces = sqlx::query_as::<_, WorkspaceWithProject>(
                r#"
                SELECT w.id, w.project_id, p.name AS project_name, p.slug AS project_slug,
                       w.name, w.machine_name, w.local_path, w.branch, w.base_commit,
                       w.last_snapshot_id,
                       (SELECT COUNT(*)::bigint FROM workspace_files wf WHERE wf.workspace_id = w.id AND NOT wf.is_deleted) AS file_count,
                       (SELECT COUNT(*)::bigint FROM code_symbols cs WHERE cs.workspace_id = w.id) AS symbol_count,
                       w.metadata, w.created_at, w.updated_at
                FROM workspaces w
                JOIN projects p ON p.id = w.project_id
                WHERE ($1::uuid IS NULL OR w.project_id = $1)
                  AND ($2::text IS NULL OR lower(w.machine_name) = lower($2))
                ORDER BY w.updated_at DESC
                "#,
            )
            .bind(project_id)
            .bind(machine_name)
            .fetch_all(&state.pool)
            .await?;

            Ok(json!({
                "projects": projects,
                "workspaces": workspaces
            }))
        }
        "workspace_sync_status" => {
            let workspace_id = parse_uuid_arg(&args, "workspace_id")?;
            let workspace = sqlx::query_as::<_, Workspace>(
                r#"
                SELECT id, project_id, name, machine_name, local_path, branch, base_commit,
                       last_snapshot_id, metadata, created_at, updated_at
                FROM workspaces WHERE id = $1
                "#,
            )
            .bind(workspace_id)
            .fetch_optional(&state.pool)
            .await?
            .ok_or_else(|| AppError::NotFound("Workspace not found".into()))?;

            let snapshots = sqlx::query_as::<_, WorkspaceSnapshot>(
                r#"
                SELECT id, workspace_id, project_id, parent_snapshot_id, machine_name, branch,
                       base_commit, message, file_count, changed_count, manifest, created_at
                FROM workspace_snapshots
                WHERE workspace_id = $1
                ORDER BY created_at DESC
                LIMIT 20
                "#,
            )
            .bind(workspace_id)
            .fetch_all(&state.pool)
            .await?;

            let file_count: i64 = sqlx::query_scalar(
                "SELECT COUNT(*)::bigint FROM workspace_files WHERE workspace_id = $1 AND NOT is_deleted",
            )
            .bind(workspace_id)
            .fetch_one(&state.pool)
            .await?;

            let symbol_count: i64 = sqlx::query_scalar(
                "SELECT COUNT(*)::bigint FROM code_symbols WHERE workspace_id = $1",
            )
            .bind(workspace_id)
            .fetch_one(&state.pool)
            .await?;

            let latest_snapshot = snapshots.first().cloned();
            Ok(json!({
                "workspace": workspace,
                "file_count": file_count,
                "symbol_count": symbol_count,
                "snapshot_count": snapshots.len(),
                "latest_snapshot": latest_snapshot,
                "snapshots": snapshots
            }))
        }
        "code_graph_query" => {
            let workspace_id = args
                .get("workspace_id")
                .and_then(|v| v.as_str())
                .and_then(|s| Uuid::parse_str(s).ok());
            let project_id = args
                .get("project_id")
                .and_then(|v| v.as_str())
                .and_then(|s| Uuid::parse_str(s).ok());
            let query_str = args
                .get("query")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let file_path = args
                .get("file_path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let symbol_name = args
                .get("symbol_name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let hops = args.get("hops").and_then(|v| v.as_i64()).unwrap_or(2).clamp(1, 3) as i32;
            let limit = args.get("limit").and_then(|v| v.as_i64()).unwrap_or(60).clamp(1, 200);

            let ws_str = workspace_id.map(|u| u.to_string());
            let proj_str = project_id.map(|u| u.to_string());
            let q_pat = query_str
                .as_deref()
                .map(|s| format!("%{}%", escape_like_pattern(s)));
            let fp_pat = file_path
                .as_deref()
                .map(|s| format!("%{}%", escape_like_pattern(s)));
            let sym_pat = symbol_name
                .as_deref()
                .map(|s| format!("%{}%", escape_like_pattern(s)));

            let seed_ids: Vec<Uuid> = sqlx::query_scalar(
                r#"
                SELECT id FROM graph_nodes
                WHERE node_type IN ('code_file', 'code_symbol', 'workspace')
                  AND ($1::text IS NULL OR properties->>'workspace_id' = $1)
                  AND ($2::text IS NULL OR properties->>'project_id' = $2)
                  AND ($3::text IS NULL OR properties->>'file_path' ILIKE $3 ESCAPE '\' OR name ILIKE $3 ESCAPE '\')
                  AND ($4::text IS NULL OR (node_type = 'code_symbol' AND (name ILIKE $4 ESCAPE '\' OR properties->>'qualified_name' ILIKE $4 ESCAPE '\')))
                  AND ($5::text IS NULL OR name ILIKE $5 ESCAPE '\' OR description ILIKE $5 ESCAPE '\' OR properties->>'file_path' ILIKE $5 ESCAPE '\')
                ORDER BY CASE WHEN node_type = 'code_symbol' THEN 0 WHEN node_type = 'code_file' THEN 1 ELSE 2 END,
                         last_seen DESC
                LIMIT 20
                "#,
            )
            .bind(&ws_str)
            .bind(&proj_str)
            .bind(&fp_pat)
            .bind(&sym_pat)
            .bind(&q_pat)
            .fetch_all(&state.pool)
            .await?;

            let (nodes, edges, evidence_memories) = if seed_ids.is_empty() {
                (vec![], vec![], vec![])
            } else {
                let nodes = sqlx::query_as::<_, GraphNodeDto>(
                    r#"
                    WITH RECURSIVE walk(node_id, depth, path) AS (
                        SELECT s.id, 0 AS depth, ARRAY[s.id] AS path
                        FROM unnest($1::uuid[]) AS s(id)
                        UNION ALL
                        SELECT next_step.next_id, w.depth + 1, array_append(w.path, next_step.next_id)
                        FROM walk w
                        JOIN LATERAL (
                            SELECT e.target_id AS next_id FROM graph_edges e WHERE e.source_id = w.node_id
                            UNION ALL
                            SELECT e.source_id AS next_id FROM graph_edges e WHERE e.target_id = w.node_id
                        ) next_step ON true
                        WHERE w.depth < $2
                          AND NOT (next_step.next_id = ANY(w.path))
                    ),
                    unique_nodes AS (
                        SELECT node_id, MIN(depth) AS min_depth FROM walk GROUP BY node_id
                    )
                    SELECT gn.id, gn.name, gn.canonical_name, gn.node_type, gn.description, gn.properties,
                           gn.embedding_status, gn.mention_count, gn.first_seen, gn.last_seen
                    FROM unique_nodes u
                    JOIN graph_nodes gn ON gn.id = u.node_id
                    ORDER BY u.min_depth ASC, gn.mention_count DESC
                    LIMIT $3
                    "#,
                )
                .bind(&seed_ids)
                .bind(hops)
                .bind(limit)
                .fetch_all(&state.pool)
                .await?;

                let node_ids: Vec<Uuid> = nodes.iter().map(|n| n.id).collect();
                let edges = sqlx::query_as::<_, GraphEdgeDto>(
                    r#"
                    SELECT id, source_id, target_id, relation, weight, evidence_memory_id, properties, created_at
                    FROM graph_edges
                    WHERE source_id = ANY($1) AND target_id = ANY($1)
                    ORDER BY weight DESC
                    LIMIT 250
                    "#,
                )
                .bind(&node_ids)
                .fetch_all(&state.pool)
                .await?;

                let evidence_memories = sqlx::query_as::<_, Memory>(
                    r#"
                    SELECT DISTINCT m.id, m.thread_id, m.topic_id, m.date_bucket, m.role, m.content, m.summary,
                           m.source_agent, m.model, m.turn_index, m.token_count, m.pinned, m.is_private,
                           m.tags, m.metadata, m.memory_type, m.source_connector_id, m.external_id,
                           m.project_id, m.workspace_id, m.embedding_status, m.embedding_error, m.created_at, m.updated_at
                    FROM memory_entities me
                    JOIN memories m ON m.id = me.memory_id
                    WHERE me.node_id = ANY($1) AND NOT m.is_private
                    ORDER BY m.created_at DESC
                    LIMIT 15
                    "#,
                )
                .bind(&node_ids)
                .fetch_all(&state.pool)
                .await?;

                (nodes, edges, evidence_memories)
            };

            let files = sqlx::query_as::<_, WorkspaceFileSummary>(
                r#"
                SELECT id, workspace_id, project_id, snapshot_id, file_path, blob_hash, language,
                       change_kind, is_deleted, line_count, ast_summary, graph_node_id, updated_at
                FROM workspace_files
                WHERE NOT is_deleted
                  AND ($1::uuid IS NULL OR workspace_id = $1)
                  AND ($2::uuid IS NULL OR project_id = $2)
                  AND ($3::text IS NULL OR file_path ILIKE $3 ESCAPE '\')
                  AND ($4::text IS NULL OR file_path ILIKE $4 ESCAPE '\')
                ORDER BY updated_at DESC
                LIMIT $5
                "#,
            )
            .bind(workspace_id)
            .bind(project_id)
            .bind(&fp_pat)
            .bind(&q_pat)
            .bind(limit)
            .fetch_all(&state.pool)
            .await?;

            let symbols = sqlx::query_as::<_, CodeSymbolDto>(
                r#"
                SELECT id, workspace_id, project_id, file_id, file_path, symbol_name, qualified_name,
                       symbol_kind, language, signature, start_line, end_line, exported, parent_symbol,
                       graph_node_id, metadata, updated_at
                FROM code_symbols
                WHERE ($1::uuid IS NULL OR workspace_id = $1)
                  AND ($2::uuid IS NULL OR project_id = $2)
                  AND ($3::text IS NULL OR file_path ILIKE $3 ESCAPE '\')
                  AND ($4::text IS NULL OR symbol_name ILIKE $4 ESCAPE '\' OR qualified_name ILIKE $4 ESCAPE '\')
                  AND ($5::text IS NULL OR symbol_name ILIKE $5 ESCAPE '\' OR qualified_name ILIKE $5 ESCAPE '\' OR signature ILIKE $5 ESCAPE '\' OR file_path ILIKE $5 ESCAPE '\')
                ORDER BY exported DESC, start_line ASC
                LIMIT $6
                "#,
            )
            .bind(workspace_id)
            .bind(project_id)
            .bind(&fp_pat)
            .bind(&sym_pat)
            .bind(&q_pat)
            .bind(limit)
            .fetch_all(&state.pool)
            .await?;

            Ok(json!({
                "source": "brain_postgres_graph",
                "nodes": nodes,
                "edges": edges,
                "files": files,
                "symbols": symbols,
                "evidence_memories": evidence_memories
            }))
        }
        "code_get_file" => {
            let workspace_id = parse_uuid_arg(&args, "workspace_id")?;
            let raw_path = args
                .get("file_path")
                .or_else(|| args.get("path"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| AppError::BadRequest("file_path is required".into()))?;
            let clean_path = validate_relative_path(raw_path)?;

            #[derive(sqlx::FromRow)]
            struct FileBlobRow {
                id: Uuid,
                workspace_id: Uuid,
                project_id: Uuid,
                snapshot_id: Option<Uuid>,
                file_path: String,
                blob_hash: String,
                language: String,
                change_kind: String,
                is_deleted: bool,
                line_count: i32,
                ast_summary: Value,
                graph_node_id: Option<Uuid>,
                updated_at: chrono::DateTime<chrono::Utc>,
                content: String,
            }

            let row = sqlx::query_as::<_, FileBlobRow>(
                r#"
                SELECT wf.id, wf.workspace_id, wf.project_id, wf.snapshot_id, wf.file_path, wf.blob_hash,
                       wf.language, wf.change_kind, wf.is_deleted, wf.line_count, wf.ast_summary,
                       wf.graph_node_id, wf.updated_at, cb.content
                FROM workspace_files wf
                JOIN code_blobs cb ON cb.hash = wf.blob_hash
                WHERE wf.workspace_id = $1 AND wf.file_path = $2 AND NOT wf.is_deleted
                "#,
            )
            .bind(workspace_id)
            .bind(&clean_path)
            .fetch_optional(&state.pool)
            .await?
            .ok_or_else(|| {
                AppError::NotFound(format!("File '{clean_path}' not found in workspace"))
            })?;

            let symbols = sqlx::query_as::<_, CodeSymbolDto>(
                r#"
                SELECT id, workspace_id, project_id, file_id, file_path, symbol_name, qualified_name,
                       symbol_kind, language, signature, start_line, end_line, exported, parent_symbol,
                       graph_node_id, metadata, updated_at
                FROM code_symbols
                WHERE file_id = $1
                ORDER BY start_line ASC
                "#,
            )
            .bind(row.id)
            .fetch_all(&state.pool)
            .await?;

            #[derive(sqlx::FromRow, Serialize)]
            struct NamedDep {
                relation: String,
                node_id: Uuid,
                node_name: String,
                node_type: String,
                properties: Value,
            }

            let (outgoing_deps, incoming_deps) = if let Some(node_id) = row.graph_node_id {
                let outgoing = sqlx::query_as::<_, NamedDep>(
                    r#"
                    SELECT e.relation, gn.id AS node_id, gn.name AS node_name, gn.node_type, e.properties
                    FROM graph_edges e
                    JOIN graph_nodes gn ON gn.id = e.target_id
                    WHERE e.source_id = $1
                    ORDER BY e.relation ASC, gn.name ASC
                    "#,
                )
                .bind(node_id)
                .fetch_all(&state.pool)
                .await?;

                let incoming = sqlx::query_as::<_, NamedDep>(
                    r#"
                    SELECT e.relation, gn.id AS node_id, gn.name AS node_name, gn.node_type, e.properties
                    FROM graph_edges e
                    JOIN graph_nodes gn ON gn.id = e.source_id
                    WHERE e.target_id = $1
                    ORDER BY e.relation ASC, gn.name ASC
                    "#,
                )
                .bind(node_id)
                .fetch_all(&state.pool)
                .await?;

                (outgoing, incoming)
            } else {
                (vec![], vec![])
            };

            let file = WorkspaceFileSummary {
                id: row.id,
                workspace_id: row.workspace_id,
                project_id: row.project_id,
                snapshot_id: row.snapshot_id,
                file_path: row.file_path,
                blob_hash: row.blob_hash,
                language: row.language,
                change_kind: row.change_kind,
                is_deleted: row.is_deleted,
                line_count: row.line_count,
                ast_summary: row.ast_summary,
                graph_node_id: row.graph_node_id,
                updated_at: row.updated_at,
            };

            Ok(json!({
                "source": "brain_postgres_graph",
                "file": file,
                "content": row.content,
                "symbols": symbols,
                "dependencies": {
                    "outgoing": outgoing_deps,
                    "incoming": incoming_deps
                }
            }))
        }
        "code_get_symbol" => {
            let workspace_id = parse_uuid_arg(&args, "workspace_id")?;
            let symbol_name = args
                .get("symbol_name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::BadRequest("symbol_name is required".into()))?;
            let file_path = match args
                .get("file_path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(p) => Some(validate_relative_path(p)?),
                None => None,
            };

            let pat = format!("%{}%", escape_like_pattern(symbol_name));
            let symbols = sqlx::query_as::<_, CodeSymbolDto>(
                r#"
                SELECT id, workspace_id, project_id, file_id, file_path, symbol_name, qualified_name,
                       symbol_kind, language, signature, start_line, end_line, exported, parent_symbol,
                       graph_node_id, metadata, updated_at
                FROM code_symbols
                WHERE workspace_id = $1
                  AND ($2::text IS NULL OR file_path = $2)
                  AND (symbol_name = $3 OR qualified_name = $3 OR symbol_name ILIKE $4 ESCAPE '\' OR qualified_name ILIKE $4 ESCAPE '\')
                ORDER BY CASE WHEN qualified_name = $3 THEN 0 WHEN symbol_name = $3 THEN 1 ELSE 2 END,
                         start_line ASC
                LIMIT 15
                "#,
            )
            .bind(workspace_id)
            .bind(&file_path)
            .bind(symbol_name)
            .bind(&pat)
            .fetch_all(&state.pool)
            .await?;

            if symbols.is_empty() {
                return Err(AppError::NotFound(format!(
                    "Symbol '{symbol_name}' not found in workspace"
                )));
            }

            let file_ids: Vec<Uuid> = symbols.iter().map(|s| s.file_id).collect();
            #[derive(sqlx::FromRow)]
            struct FileContentRow {
                id: Uuid,
                content: String,
                ast_summary: Value,
                graph_node_id: Option<Uuid>,
            }
            let file_rows = sqlx::query_as::<_, FileContentRow>(
                r#"
                SELECT wf.id, cb.content, wf.ast_summary, wf.graph_node_id
                FROM workspace_files wf
                JOIN code_blobs cb ON cb.hash = wf.blob_hash
                WHERE wf.id = ANY($1) AND NOT wf.is_deleted
                "#,
            )
            .bind(&file_ids)
            .fetch_all(&state.pool)
            .await?;

            let file_map: std::collections::HashMap<Uuid, FileContentRow> =
                file_rows.into_iter().map(|f| (f.id, f)).collect();

            #[derive(sqlx::FromRow, Serialize)]
            struct CallLink {
                relation: String,
                node_id: Uuid,
                name: String,
                node_type: String,
                properties: Value,
            }

            let mut results = Vec::with_capacity(symbols.len());
            for sym in symbols {
                let (source_slice, imports, file_calls) = if let Some(fr) = file_map.get(&sym.file_id) {
                    let lines: Vec<&str> = fr.content.lines().collect();
                    let start = (sym.start_line.max(1) as usize).saturating_sub(1);
                    let end = (sym.end_line.max(sym.start_line) as usize).min(lines.len());
                    let slice = if start < lines.len() && start < end {
                        lines[start..end].join("\n")
                    } else {
                        String::new()
                    };
                    let imports = fr
                        .ast_summary
                        .get("imports")
                        .cloned()
                        .unwrap_or_else(|| json!([]));
                    let fcalls = if let Some(fnode) = fr.graph_node_id {
                        sqlx::query_as::<_, CallLink>(
                            r#"
                            SELECT e.relation, gn.id AS node_id, gn.name, gn.node_type, e.properties
                            FROM graph_edges e
                            JOIN graph_nodes gn ON gn.id = e.target_id
                            WHERE e.source_id = $1 AND e.relation IN ('calls', 'imports')
                            "#,
                        )
                        .bind(fnode)
                        .fetch_all(&state.pool)
                        .await?
                    } else {
                        vec![]
                    };
                    (slice, imports, fcalls)
                } else {
                    (String::new(), json!([]), vec![])
                };

                let callers = if let Some(snode) = sym.graph_node_id {
                    sqlx::query_as::<_, CallLink>(
                        r#"
                        SELECT e.relation, gn.id AS node_id, gn.name, gn.node_type, e.properties
                        FROM graph_edges e
                        JOIN graph_nodes gn ON gn.id = e.source_id
                        WHERE e.target_id = $1 AND e.relation IN ('calls', 'contains', 'defines')
                        "#,
                    )
                    .bind(snode)
                    .fetch_all(&state.pool)
                    .await?
                } else {
                    vec![]
                };

                results.push(json!({
                    "symbol": sym,
                    "source_slice": source_slice,
                    "file_imports": imports,
                    "callers": callers,
                    "file_calls_and_imports": file_calls
                }));
            }

            Ok(json!({
                "source": "brain_postgres_graph",
                "matches": results
            }))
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
    Value::Array(vec![
        json!({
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
                    "memory_type": { "type": "string", "enum": ["conversation", "email", "plaud", "mcp", "code", "agent_run", "note"], "description": "Optional memory_type filter" },
                    "limit": { "type": "integer", "default": 10, "minimum": 1, "maximum": 100 },
                    "include_private": { "type": "boolean", "default": false }
                },
                "required": ["query"]
            }
        }),
        json!({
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
        }),
        json!({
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
        }),
        json!({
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
        }),
        json!({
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
        }),
        json!({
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
        }),
        json!({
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
        }),
        json!({
            "name": "workspace_list",
            "description": "List Brain projects and their machine-scoped workspaces (e.g. spark-54b2, spark-7df1, MOAB) with file and symbol counts.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": { "type": "string", "description": "Optional project UUID filter" },
                    "machine_name": { "type": "string", "description": "Optional machine_name filter" }
                }
            }
        }),
        json!({
            "name": "workspace_sync_status",
            "description": "Inspect synchronization status, file/symbol counts, and recent uncommitted snapshots for a workspace.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspace_id": { "type": "string", "description": "Workspace UUID" }
                },
                "required": ["workspace_id"]
            }
        }),
        json!({
            "name": "code_graph_query",
            "description": "Query and traverse the multi-language AST/symbol and dependency code graph stored in Brain Postgres (never reads local disk). Returns matching files, symbols, dependency edges, and linked memories.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspace_id": { "type": "string", "description": "Optional workspace UUID filter" },
                    "project_id": { "type": "string", "description": "Optional project UUID filter" },
                    "query": { "type": "string", "description": "Keyword match across file paths, symbols, and signatures" },
                    "file_path": { "type": "string", "description": "Optional file path filter" },
                    "symbol_name": { "type": "string", "description": "Optional symbol name filter" },
                    "hops": { "type": "integer", "default": 2, "minimum": 1, "maximum": 3 },
                    "limit": { "type": "integer", "default": 60, "minimum": 1, "maximum": 200 }
                }
            }
        }),
        json!({
            "name": "code_get_file",
            "description": "Retrieve full uncommitted file content, parsed AST symbols, and incoming/outgoing graph dependencies directly from the Brain Postgres code graph without touching local disk.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspace_id": { "type": "string", "description": "Workspace UUID" },
                    "file_path": { "type": "string", "description": "Relative file path inside the workspace" }
                },
                "required": ["workspace_id", "file_path"]
            }
        }),
        json!({
            "name": "code_get_symbol",
            "description": "Retrieve symbol metadata, exact source code slice (start_line..end_line), callers/callees, and file imports directly from the Brain Postgres code graph without touching local disk.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspace_id": { "type": "string", "description": "Workspace UUID" },
                    "symbol_name": { "type": "string", "description": "Symbol name or qualified name" },
                    "file_path": { "type": "string", "description": "Optional relative file path to narrow the match" }
                },
                "required": ["workspace_id", "symbol_name"]
            }
        })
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
