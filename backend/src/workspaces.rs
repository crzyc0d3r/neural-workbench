use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use base64::Engine as _;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{Postgres, Transaction};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use uuid::Uuid;

use crate::{
    auth::require_auth,
    blobs::{Blob, INLINE_BYTES},
    code_parser::{self, ParsedFile},
    core::{canonicalize, escape_like_pattern, slugify},
    error::{AppError, AppResult},
    models::*,
    ws::record_and_broadcast,
    AppState,
};

#[derive(Debug, Deserialize)]
pub struct WorkspaceListQuery {
    pub project_id: Option<Uuid>,
    pub machine_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SnapshotManifestEntry {
    path: String,
    blob_hash: String,
    #[serde(default = "default_text_lang")]
    language: String,
    #[serde(default = "default_modified_kind")]
    change_kind: String,
    #[serde(default)]
    line_count: i32,
    #[serde(default)]
    is_deleted: bool,
}

fn default_text_lang() -> String {
    "text".to_string()
}

fn default_modified_kind() -> String {
    "modified".to_string()
}

#[derive(sqlx::FromRow)]
struct ExistingFileRow {
    id: Uuid,
    file_path: String,
    blob_hash: String,
    language: String,
    change_kind: String,
    line_count: i32,
    is_deleted: bool,
}

#[derive(sqlx::FromRow)]
struct ExistingSymbolNodeRow {
    graph_node_id: Option<Uuid>,
}

pub fn validate_relative_path(raw: &str) -> AppResult<String> {
    if raw.contains('\0') {
        return Err(AppError::BadRequest("Path contains null byte".into()));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("File path cannot be empty".into()));
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') || trimmed.contains('\\') {
        return Err(AppError::BadRequest(format!(
            "Invalid path '{trimmed}': must be a relative forward-slash path"
        )));
    }
    // Reject Windows drive prefix like C:...
    if trimmed.len() >= 2 && trimmed.as_bytes()[0].is_ascii_alphabetic() && trimmed.as_bytes()[1] == b':' {
        return Err(AppError::BadRequest(format!(
            "Invalid path '{trimmed}': drive-letter paths are not allowed"
        )));
    }
    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(AppError::BadRequest(format!(
                "Invalid or traversal path segment in '{trimmed}'"
            )));
        }
        segments.push(seg);
    }
    Ok(segments.join("/"))
}

async fn upsert_code_graph_node_tx(
    tx: &mut Transaction<'_, Postgres>,
    name: &str,
    canonical_name: &str,
    node_type: &str,
    description: &str,
    properties: Value,
) -> AppResult<Uuid> {
    let id: Uuid = sqlx::query_scalar(
        r#"
        INSERT INTO graph_nodes (name, canonical_name, node_type, description, properties, embedding_status, mention_count, first_seen, last_seen)
        VALUES ($1, $2, $3, $4, $5, 'pending', 1, now(), now())
        ON CONFLICT (canonical_name, node_type) DO UPDATE SET
            name = EXCLUDED.name,
            description = CASE WHEN length(EXCLUDED.description) > 0 THEN EXCLUDED.description ELSE graph_nodes.description END,
            properties = graph_nodes.properties || EXCLUDED.properties,
            last_seen = now()
        RETURNING id
        "#,
    )
    .bind(name)
    .bind(canonical_name)
    .bind(node_type)
    .bind(description)
    .bind(properties)
    .fetch_one(&mut **tx)
    .await?;
    Ok(id)
}

async fn ensure_module_node_tx(
    tx: &mut Transaction<'_, Postgres>,
    module_name: &str,
) -> AppResult<Uuid> {
    let clean = module_name.trim();
    let canon = canonicalize(clean);
    if let Some(id) = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM graph_nodes WHERE canonical_name = $1 AND node_type = 'module'",
    )
    .bind(&canon)
    .fetch_optional(&mut **tx)
    .await?
    {
        return Ok(id);
    }
    let id: Uuid = sqlx::query_scalar(
        r#"
        INSERT INTO graph_nodes (name, canonical_name, node_type, description, properties, embedding_status, mention_count, first_seen, last_seen)
        VALUES ($1, $2, 'module', $3, $4, 'pending', 1, now(), now())
        ON CONFLICT (canonical_name, node_type) DO UPDATE SET last_seen = now()
        RETURNING id
        "#,
    )
    .bind(clean)
    .bind(&canon)
    .bind(format!("Module/dependency: {clean}"))
    .bind(json!({ "module": clean }))
    .fetch_one(&mut **tx)
    .await?;
    Ok(id)
}

async fn upsert_graph_edge_tx(
    tx: &mut Transaction<'_, Postgres>,
    source_id: Uuid,
    target_id: Uuid,
    relation: &str,
    weight: f32,
    properties: Value,
) -> AppResult<()> {
    if source_id == target_id {
        return Ok(());
    }
    sqlx::query(
        r#"
        INSERT INTO graph_edges (source_id, target_id, relation, weight, properties)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (source_id, target_id, relation) DO UPDATE SET
            weight = GREATEST(graph_edges.weight, EXCLUDED.weight),
            properties = graph_edges.properties || EXCLUDED.properties
        "#,
    )
    .bind(source_id)
    .bind(target_id)
    .bind(relation)
    .bind(weight)
    .bind(properties)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn prune_unlinked_graph_nodes_tx(
    tx: &mut Transaction<'_, Postgres>,
    candidate_ids: &[Uuid],
) -> AppResult<()> {
    if candidate_ids.is_empty() {
        return Ok(());
    }
    sqlx::query(
        r#"
        DELETE FROM graph_nodes gn
        WHERE gn.id = ANY($1)
          AND gn.node_type IN ('code_symbol', 'code_file', 'workspace', 'project')
          AND NOT EXISTS (
              SELECT 1 FROM memory_entities me WHERE me.node_id = gn.id
          )
        "#,
    )
    .bind(candidate_ids)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn is_deadlock_error(err: &AppError) -> bool {
    match err {
        AppError::Database(sqlx::Error::Database(db_err)) => {
            db_err.code().as_deref() == Some("40P01")
        }
        _ => false,
    }
}

async fn backoff_on_deadlock(attempt: u32) {
    let base_ms = 25u64.saturating_mul(u64::from(attempt) + 1);
    let jitter_ms = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0))
        % 20;
    tokio::time::sleep(std::time::Duration::from_millis(base_ms + jitter_ms)).await;
}

pub(crate) fn resolve_import_target<'a>(
    from_file: &str,
    import_spec: &str,
    active_files_by_path: &'a HashMap<String, Uuid>,
) -> Option<(&'a str, Uuid)> {
    let spec = import_spec.trim();
    if spec.is_empty() {
        return None;
    }

    // Direct match
    if let Some((k, &id)) = active_files_by_path.get_key_value(spec) {
        return Some((k.as_str(), id));
    }

    // Relative TS/JS import resolution: ./foo, ../bar/baz
    if spec.starts_with("./") || spec.starts_with("../") {
        let base_dir = from_file.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
        let mut parts: Vec<&str> = if base_dir.is_empty() {
            Vec::new()
        } else {
            base_dir.split('/').collect()
        };
        for seg in spec.split('/') {
            match seg {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                s => parts.push(s),
            }
        }
        let joined = parts.join("/");
        let candidates = [
            joined.clone(),
            format!("{joined}.ts"),
            format!("{joined}.tsx"),
            format!("{joined}.mts"),
            format!("{joined}.js"),
            format!("{joined}.jsx"),
            format!("{joined}.mjs"),
            format!("{joined}.cjs"),
            format!("{joined}.py"),
            format!("{joined}.rs"),
            format!("{joined}/index.ts"),
            format!("{joined}/index.tsx"),
            format!("{joined}/index.js"),
            format!("{joined}/mod.rs"),
            format!("{joined}/__init__.py"),
        ];
        for cand in candidates {
            if let Some((k, &id)) = active_files_by_path.get_key_value(&cand) {
                return Some((k.as_str(), id));
            }
        }
    }

    // Rust `crate::foo::bar` or Python `pkg.sub`
    let normalized = spec
        .strip_prefix("crate::")
        .unwrap_or(spec)
        .replace("::", "/")
        .replace('.', "/");
    for suffix in [
        format!("{normalized}.rs"),
        format!("{normalized}/mod.rs"),
        format!("src/{normalized}.rs"),
        format!("{normalized}.py"),
        format!("{normalized}/__init__.py"),
        format!("{normalized}.ts"),
        format!("{normalized}.js"),
    ] {
        if let Some((k, &id)) = active_files_by_path.get_key_value(&suffix) {
            return Some((k.as_str(), id));
        }
        for (path, &id) in active_files_by_path {
            if path.ends_with(&format!("/{suffix}")) || path == &suffix {
                return Some((path.as_str(), id));
            }
        }
    }

    None
}

async fn index_parsed_files_tx(
    tx: &mut Transaction<'_, Postgres>,
    project: &Project,
    workspace: &Workspace,
    parsed_inputs: &[(Uuid, String, ParsedFile)],
    deleted_file_ids: &[Uuid],
) -> AppResult<(usize, usize, usize)> {
    let mut symbols_indexed = 0usize;
    let mut nodes_upserted = 0usize;
    let mut edges_upserted = 0usize;
    let mut prune_node_candidates: Vec<Uuid> = Vec::new();

    // 1. Ensure project & workspace graph nodes + belongs_to edge
    let project_node_id = upsert_code_graph_node_tx(
        tx,
        &project.name,
        &canonicalize(&project.name),
        "project",
        &project.description,
        json!({
            "project_id": project.id,
            "slug": project.slug,
        }),
    )
    .await?;
    nodes_upserted += 1;

    let ws_display = format!("{} ({})", workspace.name, workspace.machine_name);
    let ws_canon = format!("ws:{}", workspace.id);
    let workspace_node_id = upsert_code_graph_node_tx(
        tx,
        &ws_display,
        &ws_canon,
        "workspace",
        &format!("Workspace {} on {}", workspace.name, workspace.machine_name),
        json!({
            "project_id": project.id,
            "workspace_id": workspace.id,
            "machine_name": workspace.machine_name,
        }),
    )
    .await?;
    nodes_upserted += 1;

    upsert_graph_edge_tx(
        tx,
        workspace_node_id,
        project_node_id,
        "belongs_to",
        1.0,
        json!({ "project_id": project.id, "workspace_id": workspace.id }),
    )
    .await?;
    edges_upserted += 1;

    // 2. Clean up deleted files' symbols and graph nodes
    if !deleted_file_ids.is_empty() {
        let deleted_sym_nodes: Vec<Uuid> = sqlx::query_scalar(
            "DELETE FROM code_symbols WHERE file_id = ANY($1) AND graph_node_id IS NOT NULL RETURNING graph_node_id",
        )
        .bind(deleted_file_ids)
        .fetch_all(&mut **tx)
        .await?;
        prune_node_candidates.extend(deleted_sym_nodes);

        sqlx::query("DELETE FROM code_symbols WHERE file_id = ANY($1)")
            .bind(deleted_file_ids)
            .execute(&mut **tx)
            .await?;

        let deleted_file_nodes: Vec<Uuid> = sqlx::query_scalar(
            "SELECT graph_node_id FROM workspace_files WHERE id = ANY($1) AND graph_node_id IS NOT NULL",
        )
        .bind(deleted_file_ids)
        .fetch_all(&mut **tx)
        .await?;
        prune_node_candidates.extend(deleted_file_nodes);

        sqlx::query(
            "UPDATE workspace_files SET graph_node_id = NULL WHERE id = ANY($1) AND graph_node_id IS NOT NULL",
        )
        .bind(deleted_file_ids)
        .execute(&mut **tx)
        .await?;
    }

    // 3. Upsert code_file & code_symbol nodes/edges in deterministic sorted order to prevent deadlocks
    let mut sorted_parsed: Vec<&(Uuid, String, ParsedFile)> = parsed_inputs.iter().collect();
    sorted_parsed.sort_by(|a, b| a.1.cmp(&b.1));

    let mut file_node_by_path: HashMap<String, Uuid> = HashMap::new();
    let mut parsed_by_file_node: Vec<(Uuid, String, &ParsedFile, HashMap<String, Uuid>)> =
        Vec::with_capacity(sorted_parsed.len());

    for (file_id, file_path, parsed) in sorted_parsed {
        let file_canon = format!("ws:{}:{}", workspace.id, file_path);
        let file_node_id = upsert_code_graph_node_tx(
            tx,
            file_path,
            &file_canon,
            "code_file",
            &format!("{} source file ({} lines)", parsed.language, parsed.line_count),
            json!({
                "project_id": project.id,
                "workspace_id": workspace.id,
                "file_id": file_id,
                "file_path": file_path,
                "language": parsed.language,
            }),
        )
        .await?;
        nodes_upserted += 1;
        file_node_by_path.insert(file_path.clone(), file_node_id);

        sqlx::query("UPDATE workspace_files SET graph_node_id = $2 WHERE id = $1")
            .bind(file_id)
            .bind(file_node_id)
            .execute(&mut **tx)
            .await?;

        upsert_graph_edge_tx(
            tx,
            file_node_id,
            workspace_node_id,
            "in_workspace",
            1.0,
            json!({ "workspace_id": workspace.id }),
        )
        .await?;
        edges_upserted += 1;

        // Collect existing symbol graph_node_ids before replacing code_symbols
        let old_syms = sqlx::query_as::<_, ExistingSymbolNodeRow>(
            "SELECT graph_node_id FROM code_symbols WHERE file_id = $1",
        )
        .bind(file_id)
        .fetch_all(&mut **tx)
        .await?;

        let old_sym_node_ids: Vec<Uuid> = old_syms
            .iter()
            .filter_map(|s| s.graph_node_id)
            .collect();

        // Clear stale outgoing file edges before recreating current ones
        sqlx::query(
            "DELETE FROM graph_edges WHERE source_id = $1 AND relation IN ('defines', 'imports', 'calls')",
        )
        .bind(file_node_id)
        .execute(&mut **tx)
        .await?;
        if !old_sym_node_ids.is_empty() {
            sqlx::query(
                "DELETE FROM graph_edges WHERE source_id = ANY($1) AND relation IN ('contains', 'calls')",
            )
            .bind(&old_sym_node_ids)
            .execute(&mut **tx)
            .await?;
        }

        sqlx::query("DELETE FROM code_symbols WHERE file_id = $1")
            .bind(file_id)
            .execute(&mut **tx)
            .await?;

        let mut sym_node_by_qname: HashMap<String, Uuid> = HashMap::new();
        let mut sym_node_by_short: HashMap<String, Uuid> = HashMap::new();
        let mut new_sym_node_ids: HashSet<Uuid> = HashSet::new();

        let mut sorted_syms: Vec<&crate::code_parser::ParsedSymbol> =
            parsed.symbols.iter().collect();
        sorted_syms.sort_by(|a, b| {
            a.qualified_name
                .cmp(&b.qualified_name)
                .then(a.symbol_kind.cmp(&b.symbol_kind))
                .then(a.start_line.cmp(&b.start_line))
        });

        for sym in sorted_syms {
            let sym_canon = format!("ws:{}:{}::{}", workspace.id, file_path, sym.qualified_name);
            let sym_node_id = upsert_code_graph_node_tx(
                tx,
                &sym.qualified_name,
                &sym_canon,
                "code_symbol",
                &sym.signature,
                json!({
                    "project_id": project.id,
                    "workspace_id": workspace.id,
                    "file_id": file_id,
                    "file_path": file_path,
                    "language": parsed.language,
                    "symbol_kind": sym.symbol_kind,
                    "qualified_name": sym.qualified_name,
                    "start_line": sym.start_line,
                    "end_line": sym.end_line,
                }),
            )
            .await?;
            nodes_upserted += 1;
            new_sym_node_ids.insert(sym_node_id);
            sym_node_by_qname.insert(sym.qualified_name.clone(), sym_node_id);
            sym_node_by_short
                .entry(sym.symbol_name.clone())
                .or_insert(sym_node_id);

            sqlx::query(
                r#"
                INSERT INTO code_symbols (
                    workspace_id, project_id, file_id, file_path, symbol_name, qualified_name,
                    symbol_kind, language, signature, start_line, end_line, exported,
                    parent_symbol, graph_node_id, metadata, updated_at
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, '{}'::jsonb, now())
                ON CONFLICT (workspace_id, file_path, qualified_name, symbol_kind, start_line) DO UPDATE SET
                    file_id = EXCLUDED.file_id,
                    symbol_name = EXCLUDED.symbol_name,
                    language = EXCLUDED.language,
                    signature = EXCLUDED.signature,
                    end_line = EXCLUDED.end_line,
                    exported = EXCLUDED.exported,
                    parent_symbol = EXCLUDED.parent_symbol,
                    graph_node_id = EXCLUDED.graph_node_id,
                    updated_at = now()
                "#,
            )
            .bind(workspace.id)
            .bind(project.id)
            .bind(file_id)
            .bind(file_path)
            .bind(&sym.symbol_name)
            .bind(&sym.qualified_name)
            .bind(&sym.symbol_kind)
            .bind(&parsed.language)
            .bind(&sym.signature)
            .bind(sym.start_line)
            .bind(sym.end_line)
            .bind(sym.exported)
            .bind(&sym.parent_symbol)
            .bind(sym_node_id)
            .execute(&mut **tx)
            .await?;
            symbols_indexed += 1;

            upsert_graph_edge_tx(
                tx,
                file_node_id,
                sym_node_id,
                "defines",
                1.0,
                json!({ "symbol_kind": sym.symbol_kind }),
            )
            .await?;
            edges_upserted += 1;
        }

        // Link parent_symbol --[contains]--> child_symbol
        let mut sorted_syms: Vec<&crate::code_parser::ParsedSymbol> =
            parsed.symbols.iter().collect();
        sorted_syms.sort_by(|a, b| {
            a.qualified_name
                .cmp(&b.qualified_name)
                .then(a.symbol_kind.cmp(&b.symbol_kind))
                .then(a.start_line.cmp(&b.start_line))
        });

        for sym in sorted_syms {
            if let Some(ref parent_name) = sym.parent_symbol {
                if let (Some(&parent_id), Some(&child_id)) = (
                    sym_node_by_qname
                        .get(parent_name)
                        .or_else(|| sym_node_by_short.get(parent_name)),
                    sym_node_by_qname.get(&sym.qualified_name),
                ) {
                    upsert_graph_edge_tx(
                        tx,
                        parent_id,
                        child_id,
                        "contains",
                        1.0,
                        json!({ "file_path": file_path }),
                    )
                    .await?;
                    edges_upserted += 1;
                }
            }
        }

        // Prune stale code_symbol graph nodes that disappeared from this file
        for old in old_syms {
            if let Some(old_id) = old.graph_node_id {
                if !new_sym_node_ids.contains(&old_id) {
                    prune_node_candidates.push(old_id);
                }
            }
        }

        parsed_by_file_node.push((file_node_id, file_path.clone(), parsed, sym_node_by_short));
    }

    // Load all active files & symbols in this workspace for cross-file import/call resolution
    #[derive(sqlx::FromRow)]
    struct WsFileNodeRow {
        file_path: String,
        graph_node_id: Option<Uuid>,
    }
    let all_ws_files = sqlx::query_as::<_, WsFileNodeRow>(
        "SELECT file_path, graph_node_id FROM workspace_files WHERE workspace_id = $1 AND NOT is_deleted AND graph_node_id IS NOT NULL",
    )
    .bind(workspace.id)
    .fetch_all(&mut **tx)
    .await?;

    let mut active_files_map: HashMap<String, Uuid> = all_ws_files
        .into_iter()
        .filter_map(|r| r.graph_node_id.map(|gid| (r.file_path, gid)))
        .collect();
    for (p, gid) in &file_node_by_path {
        active_files_map.insert(p.clone(), *gid);
    }

    #[derive(sqlx::FromRow)]
    struct WsSymNodeRow {
        symbol_name: String,
        graph_node_id: Option<Uuid>,
    }
    let all_ws_syms = sqlx::query_as::<_, WsSymNodeRow>(
        "SELECT symbol_name, graph_node_id FROM code_symbols WHERE workspace_id = $1 AND graph_node_id IS NOT NULL",
    )
    .bind(workspace.id)
    .fetch_all(&mut **tx)
    .await?;

    let mut ws_sym_map: HashMap<String, Uuid> = HashMap::new();
    for row in all_ws_syms {
        if let Some(gid) = row.graph_node_id {
            ws_sym_map.entry(row.symbol_name).or_insert(gid);
        }
    }

    // 4. Create `imports` and `calls` edges in deterministic sorted order
    parsed_by_file_node.sort_by(|a, b| a.1.cmp(&b.1));
    for (file_node_id, file_path, parsed, local_syms) in parsed_by_file_node {
        let mut sorted_imports: Vec<&String> = parsed.imports.iter().collect();
        sorted_imports.sort();
        sorted_imports.dedup();

        for imp in sorted_imports {
            if let Some((target_path, target_file_node)) =
                resolve_import_target(&file_path, imp, &active_files_map)
            {
                upsert_graph_edge_tx(
                    tx,
                    file_node_id,
                    target_file_node,
                    "imports",
                    1.0,
                    json!({ "spec": imp, "resolved_path": target_path }),
                )
                .await?;
                edges_upserted += 1;
            } else {
                let mod_node_id = ensure_module_node_tx(tx, imp).await?;
                upsert_graph_edge_tx(
                    tx,
                    file_node_id,
                    mod_node_id,
                    "imports",
                    0.8,
                    json!({ "spec": imp }),
                )
                .await?;
                edges_upserted += 1;
            }
        }

        let mut sorted_calls: Vec<&String> = parsed.calls.iter().collect();
        sorted_calls.sort();
        sorted_calls.dedup();

        for call_name in sorted_calls {
            let target_sym_node = local_syms
                .get(call_name)
                .copied()
                .or_else(|| ws_sym_map.get(call_name).copied());
            if let Some(target_id) = target_sym_node {
                upsert_graph_edge_tx(
                    tx,
                    file_node_id,
                    target_id,
                    "calls",
                    1.0,
                    json!({ "callee": call_name, "caller_file": file_path }),
                )
                .await?;
                edges_upserted += 1;
            }
        }
    }

    // 5. Prune stale/deleted graph nodes unlinked from memory_entities
    prune_node_candidates.sort();
    prune_node_candidates.dedup();
    prune_unlinked_graph_nodes_tx(tx, &prune_node_candidates).await?;

    Ok((symbols_indexed, nodes_upserted, edges_upserted))
}

// =============================================================================
// Project Handlers
// =============================================================================

pub async fn list_projects_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let projects = sqlx::query_as::<_, ProjectWithStats>(
        r#"
        SELECT p.id, p.slug, p.name, p.description, p.repo_url, p.default_branch, p.metadata,
               (SELECT COUNT(*)::bigint FROM workspaces w WHERE w.project_id = p.id) AS workspace_count,
               (SELECT COUNT(*)::bigint FROM workspace_files wf WHERE wf.project_id = p.id AND NOT wf.is_deleted) AS file_count,
               (SELECT COUNT(*)::bigint FROM code_symbols cs WHERE cs.project_id = p.id) AS symbol_count,
               p.created_at, p.updated_at
        FROM projects p
        ORDER BY p.updated_at DESC
        "#,
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(json!({ "projects": projects })))
}

pub async fn create_project_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateProjectRequest>,
) -> AppResult<(StatusCode, Json<Project>)> {
    require_auth(&state, &headers).await?;
    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("Project name is required".into()));
    }
    let slug = req
        .slug
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(slugify)
        .unwrap_or_else(|| slugify(name));
    let description = req.description.unwrap_or_default();
    let repo_url = req.repo_url.unwrap_or_default();
    let default_branch = req
        .default_branch
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "main".to_string());
    let metadata = req.metadata.unwrap_or_else(|| json!({}));

    let mut tx = state.pool.begin().await?;
    let project = sqlx::query_as::<_, Project>(
        r#"
        INSERT INTO projects (slug, name, description, repo_url, default_branch, metadata)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (slug) DO NOTHING
        RETURNING id, slug, name, description, repo_url, default_branch, metadata, created_at, updated_at
        "#,
    )
    .bind(&slug)
    .bind(name)
    .bind(&description)
    .bind(&repo_url)
    .bind(&default_branch)
    .bind(&metadata)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::Conflict(format!("Project with slug '{slug}' already exists")))?;

    upsert_code_graph_node_tx(
        &mut tx,
        &project.name,
        &canonicalize(&project.name),
        "project",
        &project.description,
        json!({ "project_id": project.id, "slug": project.slug }),
    )
    .await?;

    tx.commit().await?;

    record_and_broadcast(
        &state.pool,
        &state.ws,
        "project_created",
        "system",
        &format!("Created project '{}'", project.name),
        json!({ "project_id": project.id, "slug": project.slug }),
    )
    .await;

    Ok((StatusCode::CREATED, Json(project)))
}

pub async fn get_project_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let project = sqlx::query_as::<_, Project>(
        "SELECT id, slug, name, description, repo_url, default_branch, metadata, created_at, updated_at FROM projects WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Project not found".into()))?;

    let workspaces = sqlx::query_as::<_, Workspace>(
        r#"
        SELECT id, project_id, name, machine_name, local_path, branch, base_commit,
               last_snapshot_id, metadata, created_at, updated_at
        FROM workspaces
        WHERE project_id = $1
        ORDER BY updated_at DESC
        "#,
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({
        "project": project,
        "workspaces": workspaces
    })))
}

pub async fn patch_project_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<UpdateProjectRequest>,
) -> AppResult<Json<Project>> {
    require_auth(&state, &headers).await?;
    let project = sqlx::query_as::<_, Project>(
        r#"
        UPDATE projects
        SET name = COALESCE($2, name),
            description = COALESCE($3, description),
            repo_url = COALESCE($4, repo_url),
            default_branch = COALESCE($5, default_branch),
            metadata = CASE WHEN $6::jsonb IS NOT NULL THEN metadata || $6 ELSE metadata END,
            updated_at = now()
        WHERE id = $1
        RETURNING id, slug, name, description, repo_url, default_branch, metadata, created_at, updated_at
        "#,
    )
    .bind(id)
    .bind(req.name.as_deref().map(str::trim).filter(|s| !s.is_empty()))
    .bind(req.description)
    .bind(req.repo_url)
    .bind(req.default_branch)
    .bind(req.metadata)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Project not found".into()))?;

    Ok(Json(project))
}

pub async fn delete_project_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let mut tx = state.pool.begin().await?;

    let candidate_nodes: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM graph_nodes WHERE properties->>'project_id' = $1 AND node_type IN ('code_symbol', 'code_file', 'workspace', 'project')",
    )
    .bind(id.to_string())
    .fetch_all(&mut *tx)
    .await?;

    let res = sqlx::query("DELETE FROM projects WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound("Project not found".into()));
    }

    prune_unlinked_graph_nodes_tx(&mut tx, &candidate_nodes).await?;
    tx.commit().await?;

    Ok(Json(json!({ "deleted": true, "id": id })))
}

// =============================================================================
// Workspace Handlers
// =============================================================================

pub async fn list_workspaces_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceListQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let machine_filter = q
        .machine_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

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
    .bind(q.project_id)
    .bind(machine_filter)
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({ "workspaces": workspaces })))
}

pub async fn create_workspace_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(project_id): Path<Uuid>,
    Json(req): Json<CreateWorkspaceRequest>,
) -> AppResult<(StatusCode, Json<Workspace>)> {
    require_auth(&state, &headers).await?;
    let name = req.name.trim();
    let machine_name = req.machine_name.trim();
    if name.is_empty() || machine_name.is_empty() {
        return Err(AppError::BadRequest(
            "Workspace name and machine_name are required".into(),
        ));
    }

    let project = sqlx::query_as::<_, Project>(
        "SELECT id, slug, name, description, repo_url, default_branch, metadata, created_at, updated_at FROM projects WHERE id = $1",
    )
    .bind(project_id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Project not found".into()))?;

    let local_path = req.local_path.unwrap_or_default();
    let branch = req
        .branch
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| project.default_branch.clone());
    let base_commit = req.base_commit.unwrap_or_default();
    let metadata = req.metadata.unwrap_or_else(|| json!({}));

    let mut tx = state.pool.begin().await?;
    let workspace = sqlx::query_as::<_, Workspace>(
        r#"
        INSERT INTO workspaces (project_id, name, machine_name, local_path, branch, base_commit, metadata)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (project_id, name, machine_name) DO UPDATE SET
            local_path = CASE WHEN EXCLUDED.local_path <> '' THEN EXCLUDED.local_path ELSE workspaces.local_path END,
            branch = CASE WHEN EXCLUDED.branch <> '' THEN EXCLUDED.branch ELSE workspaces.branch END,
            base_commit = CASE WHEN EXCLUDED.base_commit <> '' THEN EXCLUDED.base_commit ELSE workspaces.base_commit END,
            metadata = workspaces.metadata || EXCLUDED.metadata,
            updated_at = now()
        RETURNING id, project_id, name, machine_name, local_path, branch, base_commit,
                  last_snapshot_id, metadata, created_at, updated_at
        "#,
    )
    .bind(project_id)
    .bind(name)
    .bind(machine_name)
    .bind(&local_path)
    .bind(&branch)
    .bind(&base_commit)
    .bind(&metadata)
    .fetch_one(&mut *tx)
    .await?;

    let proj_node_id = upsert_code_graph_node_tx(
        &mut tx,
        &project.name,
        &canonicalize(&project.name),
        "project",
        &project.description,
        json!({ "project_id": project.id, "slug": project.slug }),
    )
    .await?;

    let ws_node_id = upsert_code_graph_node_tx(
        &mut tx,
        &format!("{} ({})", workspace.name, workspace.machine_name),
        &format!("ws:{}", workspace.id),
        "workspace",
        &format!("Workspace {} on {}", workspace.name, workspace.machine_name),
        json!({
            "project_id": project.id,
            "workspace_id": workspace.id,
            "machine_name": workspace.machine_name,
        }),
    )
    .await?;

    upsert_graph_edge_tx(
        &mut tx,
        ws_node_id,
        proj_node_id,
        "belongs_to",
        1.0,
        json!({ "project_id": project.id, "workspace_id": workspace.id }),
    )
    .await?;

    tx.commit().await?;

    Ok((StatusCode::CREATED, Json(workspace)))
}

pub async fn get_workspace_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let workspace = sqlx::query_as::<_, Workspace>(
        r#"
        SELECT id, project_id, name, machine_name, local_path, branch, base_commit,
               last_snapshot_id, metadata, created_at, updated_at
        FROM workspaces WHERE id = $1
        "#,
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Workspace not found".into()))?;

    let project = sqlx::query_as::<_, Project>(
        "SELECT id, slug, name, description, repo_url, default_branch, metadata, created_at, updated_at FROM projects WHERE id = $1",
    )
    .bind(workspace.project_id)
    .fetch_optional(&state.pool)
    .await?;

    let snapshots = sqlx::query_as::<_, WorkspaceSnapshot>(
        r#"
        SELECT id, workspace_id, project_id, parent_snapshot_id, machine_name, branch,
               base_commit, message, file_count, changed_count, manifest, created_at
        FROM workspace_snapshots
        WHERE workspace_id = $1
        ORDER BY created_at DESC
        LIMIT 30
        "#,
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;

    let file_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM workspace_files WHERE workspace_id = $1 AND NOT is_deleted",
    )
    .bind(id)
    .fetch_one(&state.pool)
    .await?;

    let symbol_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM code_symbols WHERE workspace_id = $1")
            .bind(id)
            .fetch_one(&state.pool)
            .await?;

    Ok(Json(json!({
        "workspace": workspace,
        "project": project,
        "snapshots": snapshots,
        "file_count": file_count,
        "symbol_count": symbol_count
    })))
}

pub async fn delete_workspace_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let mut tx = state.pool.begin().await?;

    let candidate_nodes: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM graph_nodes WHERE properties->>'workspace_id' = $1 AND node_type IN ('code_symbol', 'code_file', 'workspace')",
    )
    .bind(id.to_string())
    .fetch_all(&mut *tx)
    .await?;

    let res = sqlx::query("DELETE FROM workspaces WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound("Workspace not found".into()));
    }

    prune_unlinked_graph_nodes_tx(&mut tx, &candidate_nodes).await?;
    tx.commit().await?;

    Ok(Json(json!({ "deleted": true, "id": id })))
}

// =============================================================================
// Push, Pull & Cross-Workspace Sync Handlers
// =============================================================================

pub async fn push_workspace_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<PushWorkspaceRequest>,
) -> AppResult<Json<PushWorkspaceResponse>> {
    require_auth(&state, &headers).await?;
    Ok(Json(push_workspace(&state, id, req, None).await?))
}

struct PreparedFile {
    path: String,
    blob: Blob,
    change: String,
    parsed: ParsedFile,
}

impl PreparedFile {
    fn new(path: String, blob: Blob, change: String) -> Self {
        let parsed = if blob.binary.is_some() || blob.byte_size > INLINE_BYTES {
            ParsedFile {
                language: code_parser::detect_language(&path),
                line_count: blob.text.lines().count() as i32,
                ..Default::default()
            }
        } else {
            code_parser::parse_source(&path, &blob.text)
        };
        Self { path, blob, change, parsed }
    }
}

pub(crate) async fn push_raw_file(
    state: &AppState, id: Uuid, path: String, blob: Blob, expected_head: Option<Uuid>,
) -> AppResult<PushWorkspaceResponse> {
    let req = PushWorkspaceRequest {
        machine_name:None, branch:None, base_commit:None,
        message:Some(format!("Upload {path}")), parent_snapshot_id:None,
        incremental:true, files:vec![], deleted_paths:vec![],
    };
    push_prepared(state,id,req,expected_head,vec![PreparedFile::new(path,blob,"modified".into())]).await
}

pub(crate) async fn push_workspace(
    state: &AppState,
    id: Uuid,
    mut req: PushWorkspaceRequest,
    expected_head: Option<Uuid>,
) -> AppResult<PushWorkspaceResponse> {
    let mut files = Vec::with_capacity(req.files.len());
    for item in std::mem::take(&mut req.files) {
        let path = validate_relative_path(&item.path)?;
        let change = item.change_kind.clone();
        files.push(PreparedFile::new(path, Blob::from_item(item)?, change));
    }
    push_prepared(state,id,req,expected_head,files).await
}

async fn push_prepared(
    state: &AppState, id: Uuid, req: PushWorkspaceRequest, expected_head: Option<Uuid>,
    validated_files: Vec<PreparedFile>,
) -> AppResult<PushWorkspaceResponse> {
    let pushed_path_set: HashSet<_> = validated_files.iter().map(|f|f.path.clone()).collect();
    if pushed_path_set.len()!=validated_files.len() {
        return Err(AppError::BadRequest("Duplicate path in file upload".into()));
    }

    let mut validated_deletes = Vec::with_capacity(req.deleted_paths.len());
    let mut deleted_path_set = HashSet::with_capacity(req.deleted_paths.len());
    for raw_del in &req.deleted_paths {
        let clean_del = validate_relative_path(raw_del)?;
        if pushed_path_set.contains(&clean_del) {
            return Err(AppError::BadRequest("Cannot push and delete the same path".into()));
        }
        deleted_path_set.insert(clean_del.clone());
        validated_deletes.push(clean_del);
    }

    let mut last_err: Option<AppError> = None;
    for attempt in 0..4u32 {
        match push_workspace_once(
            state,
            id,
            &req,
            expected_head,
            &validated_files,
            &pushed_path_set,
            &validated_deletes,
            &deleted_path_set,
        )
        .await
        {
            Ok((project, workspace, resp)) => {
                state.worker_notify.notify_one();
                record_and_broadcast(
                    &state.pool,
                    &state.ws,
                    "workspace_pushed",
                    &workspace.machine_name,
                    &format!(
                        "Pushed {} file(s) ({} symbols) to workspace '{}'",
                        resp.files_synced, resp.symbols_indexed, workspace.name
                    ),
                    json!({
                        "project_id": project.id,
                        "workspace_id": workspace.id,
                        "snapshot_id": resp.snapshot.id,
                        "files_synced": resp.files_synced,
                        "files_deleted": resp.files_deleted,
                        "symbols_indexed": resp.symbols_indexed,
                    }),
                )
                .await;
                return Ok(resp);
            }
            Err(err) if is_deadlock_error(&err) && attempt < 3 => {
                tracing::warn!(
                    attempt,
                    workspace_id = %id,
                    "Deadlock (40P01) during workspace push; retrying"
                );
                last_err = Some(err);
                backoff_on_deadlock(attempt).await;
            }
            Err(err) => return Err(err),
        }
    }

    Err(last_err.unwrap_or_else(|| AppError::Internal("Push failed after retries".into())))
}

#[allow(clippy::too_many_arguments)]
async fn push_workspace_once(
    state: &AppState,
    id: Uuid,
    req: &PushWorkspaceRequest,
    expected_head: Option<Uuid>,
    validated_files: &[PreparedFile],
    pushed_path_set: &HashSet<String>,
    validated_deletes: &[String],
    deleted_path_set: &HashSet<String>,
) -> AppResult<(Project, Workspace, PushWorkspaceResponse)> {
    let mut tx = state.pool.begin().await?;

    let mut workspace = sqlx::query_as::<_, Workspace>(
        r#"
        SELECT id, project_id, name, machine_name, local_path, branch, base_commit,
               last_snapshot_id, metadata, created_at, updated_at
        FROM workspaces WHERE id = $1 FOR UPDATE
        "#,
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound("Workspace not found".into()))?;

    // A refactor is computed outside the transaction. Recheck its base under the
    // same row lock used by pushes and cross-machine sync, including retries.
    if expected_head.is_some_and(|id| id != workspace.last_snapshot_id.unwrap_or_default()) {
        return Err(AppError::Conflict(
            "Workspace changed. Refresh the snapshot before retrying.".into(),
        ));
    }

    let project = sqlx::query_as::<_, Project>(
        "SELECT id, slug, name, description, repo_url, default_branch, metadata, created_at, updated_at FROM projects WHERE id = $1",
    )
    .bind(workspace.project_id)
    .fetch_one(&mut *tx)
    .await?;

    // Load current workspace files to build complete snapshot manifest & handle non-incremental deletions
    let existing_files = sqlx::query_as::<_, ExistingFileRow>(
        r#"
        SELECT id, file_path, blob_hash, language, change_kind, line_count, is_deleted
        FROM workspace_files
        WHERE workspace_id = $1
        "#,
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;

    let mut manifest_map: BTreeMap<String, Value> = BTreeMap::new();
    let mut existing_by_path: HashMap<String, ExistingFileRow> = HashMap::new();
    for ef in existing_files {
        manifest_map.insert(
            ef.file_path.clone(),
            json!({
                "path": ef.file_path,
                "blob_hash": ef.blob_hash,
                "language": ef.language,
                "change_kind": ef.change_kind,
                "line_count": ef.line_count,
                "is_deleted": ef.is_deleted,
            }),
        );
        existing_by_path.insert(ef.file_path.clone(), ef);
    }

    // Insert blobs
    let mut parsed_entries = Vec::with_capacity(validated_files.len());
    for PreparedFile {path:clean_path,blob,change:change_kind,parsed} in validated_files {
        let hash = &blob.hash;
        sqlx::query(
            r#"
            INSERT INTO code_blobs (hash, content, byte_size, is_binary, binary_data)
            VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (hash) DO UPDATE SET attachment_only=false
            WHERE code_blobs.attachment_only
            "#,
        )
        .bind(hash)
        .bind(&blob.text)
        .bind(blob.byte_size)
        .bind(blob.binary.is_some())
        .bind(blob.binary.as_deref())
        .execute(&mut *tx)
        .await?;

        manifest_map.insert(
            clean_path.clone(),
            json!({
                "path": clean_path,
                "blob_hash": hash,
                "language": parsed.language,
                "change_kind": change_kind,
                "line_count": parsed.line_count,
                "is_deleted": false,
            }),
        );

        parsed_entries.push((clean_path.clone(), hash.clone(), change_kind.clone(), parsed.clone()));
    }

    let mut deleted_file_ids: Vec<Uuid> = Vec::new();
    let mut files_deleted_count = 0usize;

    for del_path in validated_deletes {
        if let Some(ef) = existing_by_path.get(del_path) {
            deleted_file_ids.push(ef.id);
            manifest_map.insert(
                del_path.clone(),
                json!({
                    "path": del_path,
                    "blob_hash": ef.blob_hash,
                    "language": ef.language,
                    "change_kind": "deleted",
                    "line_count": ef.line_count,
                    "is_deleted": true,
                }),
            );
            files_deleted_count += 1;
        } else {
            manifest_map.insert(
                del_path.clone(),
                json!({
                    "path": del_path,
                    "blob_hash": "",
                    "language": code_parser::detect_language(del_path),
                    "change_kind": "deleted",
                    "line_count": 0,
                    "is_deleted": true,
                }),
            );
            files_deleted_count += 1;
        }
    }

    // If incremental == false, mark omitted previously-active files as deleted
    let mut non_inc_deleted_paths: Vec<String> = Vec::new();
    if !req.incremental {
        for (path, ef) in &existing_by_path {
            if !ef.is_deleted
                && !pushed_path_set.contains(path)
                && !deleted_path_set.contains(path)
            {
                deleted_file_ids.push(ef.id);
                non_inc_deleted_paths.push(path.clone());
                manifest_map.insert(
                    path.clone(),
                    json!({
                        "path": path,
                        "blob_hash": ef.blob_hash,
                        "language": ef.language,
                        "change_kind": "deleted",
                        "line_count": ef.line_count,
                        "is_deleted": true,
                    }),
                );
                files_deleted_count += 1;
            }
        }
    }

    let manifest_vec: Vec<Value> = manifest_map.into_values().collect();
    let active_file_count = manifest_vec
        .iter()
        .filter(|e| !e.get("is_deleted").and_then(|v| v.as_bool()).unwrap_or(false))
        .count() as i32;
    let changed_count = (parsed_entries.len() + files_deleted_count) as i32;

    let snap_machine = req
        .machine_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&workspace.machine_name)
        .to_string();
    let snap_branch = req
        .branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&workspace.branch)
        .to_string();
    let snap_base_commit = req
        .base_commit
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&workspace.base_commit)
        .to_string();
    let snap_message = req.message.clone().unwrap_or_default();
    let parent_snap = req.parent_snapshot_id.or(workspace.last_snapshot_id);

    let snapshot = sqlx::query_as::<_, WorkspaceSnapshot>(
        r#"
        INSERT INTO workspace_snapshots (
            workspace_id, project_id, parent_snapshot_id, machine_name, branch,
            base_commit, message, file_count, changed_count, manifest
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING id, workspace_id, project_id, parent_snapshot_id, machine_name, branch,
                  base_commit, message, file_count, changed_count, manifest, created_at
        "#,
    )
    .bind(id)
    .bind(project.id)
    .bind(parent_snap)
    .bind(&snap_machine)
    .bind(&snap_branch)
    .bind(&snap_base_commit)
    .bind(&snap_message)
    .bind(active_file_count)
    .bind(changed_count)
    .bind(json!(manifest_vec))
    .fetch_one(&mut *tx)
    .await?;

    workspace = sqlx::query_as::<_, Workspace>(
        r#"
        UPDATE workspaces
        SET last_snapshot_id = $2,
            branch = $3,
            base_commit = $4,
            updated_at = now()
        WHERE id = $1
        RETURNING id, project_id, name, machine_name, local_path, branch, base_commit,
                  last_snapshot_id, metadata, created_at, updated_at
        "#,
    )
    .bind(id)
    .bind(snapshot.id)
    .bind(&snap_branch)
    .bind(&snap_base_commit)
    .fetch_one(&mut *tx)
    .await?;

    // Upsert pushed workspace_files
    let mut parsed_for_indexing: Vec<(Uuid, String, ParsedFile)> =
        Vec::with_capacity(parsed_entries.len());

    for (clean_path, hash, change_kind, parsed) in parsed_entries {
        let ast_summary = json!({
            "symbol_count": parsed.symbols.len(),
            "import_count": parsed.imports.len(),
            "line_count": parsed.line_count,
            "imports": parsed.imports,
            "exports": parsed.exports,
            "call_sites": parsed.call_sites,
        });

        let file_id: Uuid = sqlx::query_scalar(
            r#"
            INSERT INTO workspace_files (
                workspace_id, project_id, snapshot_id, file_path, blob_hash,
                language, change_kind, is_deleted, line_count, ast_summary, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8, $9, now())
            ON CONFLICT (workspace_id, file_path) DO UPDATE SET
                snapshot_id = EXCLUDED.snapshot_id,
                blob_hash = EXCLUDED.blob_hash,
                language = EXCLUDED.language,
                change_kind = EXCLUDED.change_kind,
                is_deleted = false,
                line_count = EXCLUDED.line_count,
                ast_summary = EXCLUDED.ast_summary,
                updated_at = now()
            RETURNING id
            "#,
        )
        .bind(id)
        .bind(project.id)
        .bind(snapshot.id)
        .bind(&clean_path)
        .bind(&hash)
        .bind(&parsed.language)
        .bind(&change_kind)
        .bind(parsed.line_count)
        .bind(&ast_summary)
        .fetch_one(&mut *tx)
        .await?;

        parsed_for_indexing.push((file_id, clean_path, parsed));
    }

    // Apply deletions to workspace_files
    let mut all_del_paths: Vec<String> = validated_deletes.to_vec();
    all_del_paths.extend(non_inc_deleted_paths);
    if !all_del_paths.is_empty() {
        sqlx::query(
            r#"
            UPDATE workspace_files
            SET is_deleted = true,
                change_kind = 'deleted',
                snapshot_id = $2,
                updated_at = now()
            WHERE workspace_id = $1 AND file_path = ANY($3)
            "#,
        )
        .bind(id)
        .bind(snapshot.id)
        .bind(&all_del_paths)
        .execute(&mut *tx)
        .await?;
    }

    let (symbols_indexed, graph_nodes_upserted, graph_edges_upserted) =
        index_parsed_files_tx(&mut tx, &project, &workspace, &parsed_for_indexing, &deleted_file_ids)
            .await?;

    let files_synced = parsed_for_indexing.len();

    tx.commit().await?;

    Ok((
        project,
        workspace,
        PushWorkspaceResponse {
            snapshot,
            files_synced,
            files_deleted: files_deleted_count,
            symbols_indexed,
            graph_nodes_upserted,
            graph_edges_upserted,
        },
    ))
}

fn apply_pull_filters_and_diff(
    raw_items: Vec<PullFileItem>,
    since_map: Option<&HashMap<String, (String, bool)>>,
    prefix: Option<&str>,
    include_deleted: bool,
) -> (Vec<PullFileItem>, Vec<String>) {
    let mut files = Vec::new();
    let mut deleted_paths = Vec::new();
    let mut active_paths = HashSet::new();

    for item in raw_items {
        if let Some(pfx) = prefix {
            if !item.path.starts_with(pfx) {
                continue;
            }
        }
        if !item.is_deleted {
            active_paths.insert(item.path.clone());
        }
        if let Some(base) = since_map {
            if let Some((old_hash, old_del)) = base.get(&item.path) {
                if old_hash == &item.blob_hash && *old_del == item.is_deleted {
                    continue;
                }
            }
        }
        if item.is_deleted {
            deleted_paths.push(item.path.clone());
            if include_deleted {
                files.push(item);
            }
        } else {
            files.push(item);
        }
    }

    // Only mark a path from since_snapshot_id as deleted if it was active then and is NOT active now
    if let Some(base) = since_map {
        for (old_path, (_, old_del)) in base {
            if !*old_del && !active_paths.contains(old_path) && !deleted_paths.contains(old_path) {
                if let Some(pfx) = prefix {
                    if !old_path.starts_with(pfx) {
                        continue;
                    }
                }
                deleted_paths.push(old_path.clone());
            }
        }
    }

    (files, deleted_paths)
}

pub async fn pull_workspace_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Query(q): Query<PullWorkspaceQuery>,
) -> AppResult<Json<PullWorkspaceResponse>> {
    require_auth(&state, &headers).await?;

    let workspace = sqlx::query_as::<_, Workspace>(
        r#"
        SELECT id, project_id, name, machine_name, local_path, branch, base_commit,
               last_snapshot_id, metadata, created_at, updated_at
        FROM workspaces WHERE id = $1
        "#,
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Workspace not found".into()))?;

    let source_workspace_id = q.source_workspace_id.unwrap_or(id);
    if source_workspace_id != id {
        let src_proj: Option<Uuid> =
            sqlx::query_scalar("SELECT project_id FROM workspaces WHERE id = $1")
                .bind(source_workspace_id)
                .fetch_optional(&state.pool)
                .await?;
        match src_proj {
            None => return Err(AppError::NotFound("Source workspace not found".into())),
            Some(sp) if sp != workspace.project_id => {
                return Err(AppError::BadRequest(
                    "source_workspace_id belongs to a different project".into(),
                ));
            }
            _ => {}
        }
    }

    // Build baseline map if since_snapshot_id is provided
    let since_map: Option<HashMap<String, (String, bool)>> =
        if let Some(since_id) = q.since_snapshot_id {
            let since_snap = sqlx::query_as::<_, WorkspaceSnapshot>(
                r#"
                SELECT id, workspace_id, project_id, parent_snapshot_id, machine_name, branch,
                       base_commit, message, file_count, changed_count, manifest, created_at
                FROM workspace_snapshots
                WHERE id = $1 AND workspace_id = $2
                "#,
            )
            .bind(since_id)
            .bind(source_workspace_id)
            .fetch_optional(&state.pool)
            .await?
            .ok_or_else(|| AppError::NotFound("since_snapshot_id not found".into()))?;

            let entries: Vec<SnapshotManifestEntry> =
                serde_json::from_value(since_snap.manifest).unwrap_or_default();
            Some(
                entries
                    .into_iter()
                    .map(|e| (e.path, (e.blob_hash, e.is_deleted)))
                    .collect(),
            )
        } else {
            None
        };

    let prefix = q
        .path_prefix
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    // Resolve current and historical pulls to one immutable manifest. A push
    // racing a metadata-only pull cannot mix versions on a follow-up download.
    let snapshot = sqlx::query_as::<_, WorkspaceSnapshot>(
        r#"
        SELECT s.id, s.workspace_id, s.project_id, s.parent_snapshot_id, s.machine_name, s.branch,
               s.base_commit, s.message, s.file_count, s.changed_count, s.manifest, s.created_at
        FROM workspace_snapshots s JOIN workspaces w ON w.id=s.workspace_id
        WHERE s.workspace_id=$1 AND s.id=COALESCE($2,w.last_snapshot_id)
        "#,
    )
    .bind(source_workspace_id)
    .bind(q.snapshot_id)
    .fetch_optional(&state.pool)
    .await?;
    if q.snapshot_id.is_some() && snapshot.is_none() {
        return Err(AppError::NotFound("Snapshot not found".into()));
    }
    let entries: Vec<SnapshotManifestEntry> = match &snapshot {
        Some(s) => serde_json::from_value(s.manifest.clone())
            .map_err(|_| AppError::Internal("Invalid workspace manifest".into()))?,
        None => vec![],
    };
    let raw_items = entries.into_iter().map(|e| PullFileItem {
        path: e.path, blob_hash: e.blob_hash, language: e.language, change_kind: e.change_kind,
        is_deleted: e.is_deleted, line_count:e.line_count,
        content: None, encoding:"utf8".into(), byte_size:0, is_binary:false,
    }).collect();

    let (mut files, deleted_paths) = apply_pull_filters_and_diff(
        raw_items,
        since_map.as_ref(),
        prefix.as_deref(),
        q.include_deleted,
    );

    let hashes: Vec<_> = files.iter().filter(|f|!f.is_deleted).map(|f|f.blob_hash.clone()).collect();
    let sizes: HashMap<String,(i32,bool)> = sqlx::query_as::<_,(String,i32,bool)>(
        "SELECT hash,byte_size,is_binary FROM code_blobs WHERE hash=ANY($1)"
    ).bind(&hashes).fetch_all(&state.pool).await?.into_iter()
        .map(|(hash,size,binary)|(hash,(size,binary))).collect();
    let mut total = 0u64;
    for file in &mut files {
        if file.is_deleted {
            if !q.metadata_only { file.content = Some(String::new()); }
            continue;
        }
        let &(size,binary) = sizes.get(&file.blob_hash)
            .ok_or_else(|| AppError::Internal("Snapshot references a missing file".into()))?;
        file.byte_size=size;
        file.is_binary=binary;
        if binary { file.encoding="base64".into(); }
        total += size as u64;
    }
    if !q.metadata_only {
        if total > crate::blobs::MAX_FILE_BYTES as u64 {
            return Err(AppError::BadRequest("Inline pull exceeds 64 MiB. Use metadata_only=true and download files individually.".into()));
        }
        let blobs: HashMap<String,String> = sqlx::query_as::<_,(String,String,Option<Vec<u8>>)>(
            "SELECT hash,content,binary_data FROM code_blobs WHERE hash=ANY($1)"
        ).bind(&hashes).fetch_all(&state.pool).await?.into_iter()
            .map(|(hash,text,data)|(hash, match data {
                Some(raw) => base64::engine::general_purpose::STANDARD.encode(raw),
                None => text,
            })).collect();
        for file in files.iter_mut().filter(|f|!f.is_deleted) {
            file.content=Some(blobs.get(&file.blob_hash).ok_or_else(||
                AppError::Internal("Snapshot references a missing file".into()))?.clone());
        }
    }

    Ok(Json(PullWorkspaceResponse {
        workspace,
        source_workspace_id,
        snapshot,
        files,
        deleted_paths,
    }))
}

pub async fn sync_workspace_from_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, source_id)): Path<(Uuid, Uuid)>,
) -> AppResult<Json<SyncWorkspaceResponse>> {
    require_auth(&state, &headers).await?;
    if id == source_id {
        return Err(AppError::BadRequest(
            "Target and source workspace must be distinct".into(),
        ));
    }

    let mut last_err: Option<AppError> = None;
    for attempt in 0..4u32 {
        match sync_workspace_from_once(&state, id, source_id).await {
            Ok((updated_target, source, resp)) => {
                state.worker_notify.notify_one();
                record_and_broadcast(
                    &state.pool,
                    &state.ws,
                    "workspace_synced",
                    &updated_target.machine_name,
                    &format!(
                        "Synced {} file(s) into workspace '{}' from '{}'",
                        resp.files_synced, updated_target.name, source.name
                    ),
                    json!({
                        "workspace_id": updated_target.id,
                        "source_workspace_id": source_id,
                        "snapshot_id": resp.snapshot.id,
                        "files_synced": resp.files_synced,
                        "symbols_indexed": resp.symbols_indexed,
                    }),
                )
                .await;
                return Ok(Json(resp));
            }
            Err(err) if is_deadlock_error(&err) && attempt < 3 => {
                tracing::warn!(
                    attempt,
                    workspace_id = %id,
                    source_id = %source_id,
                    "Deadlock (40P01) during workspace sync-from; retrying"
                );
                last_err = Some(err);
                backoff_on_deadlock(attempt).await;
            }
            Err(err) => return Err(err),
        }
    }

    Err(last_err.unwrap_or_else(|| AppError::Internal("Sync failed after retries".into())))
}

async fn sync_workspace_from_once(
    state: &AppState,
    id: Uuid,
    source_id: Uuid,
) -> AppResult<(Workspace, Workspace, SyncWorkspaceResponse)> {
    let mut tx = state.pool.begin().await?;

    let target = sqlx::query_as::<_, Workspace>(
        r#"
        SELECT id, project_id, name, machine_name, local_path, branch, base_commit,
               last_snapshot_id, metadata, created_at, updated_at
        FROM workspaces WHERE id = $1 FOR UPDATE
        "#,
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound("Target workspace not found".into()))?;

    let source = sqlx::query_as::<_, Workspace>(
        r#"
        SELECT id, project_id, name, machine_name, local_path, branch, base_commit,
               last_snapshot_id, metadata, created_at, updated_at
        FROM workspaces WHERE id = $1
        "#,
    )
    .bind(source_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound("Source workspace not found".into()))?;

    if target.project_id != source.project_id {
        return Err(AppError::BadRequest(
            "Source and target workspaces must belong to the same project".into(),
        ));
    }

    let project = sqlx::query_as::<_, Project>(
        "SELECT id, slug, name, description, repo_url, default_branch, metadata, created_at, updated_at FROM projects WHERE id = $1",
    )
    .bind(target.project_id)
    .fetch_one(&mut *tx)
    .await?;

    #[derive(sqlx::FromRow)]
    struct SourceFileRow {
        file_path: String,
        blob_hash: String,
        language: String,
        change_kind: String,
        is_deleted: bool,
        line_count: i32,
        content: Option<String>,
    }
    let source_files = sqlx::query_as::<_, SourceFileRow>(
        r#"
        SELECT wf.file_path, wf.blob_hash, wf.language, wf.change_kind, wf.is_deleted,
               wf.line_count, CASE WHEN NOT cb.is_binary AND cb.byte_size <= 2097152
                THEN cb.content END AS content
        FROM workspace_files wf
        JOIN code_blobs cb ON cb.hash = wf.blob_hash
        WHERE wf.workspace_id = $1
        ORDER BY wf.file_path ASC
        "#,
    )
    .bind(source_id)
    .fetch_all(&mut *tx)
    .await?;

    let existing_target_files = sqlx::query_as::<_, ExistingFileRow>(
        r#"
        SELECT id, file_path, blob_hash, language, change_kind, line_count, is_deleted
        FROM workspace_files WHERE workspace_id = $1
        "#,
    )
    .bind(id)
    .fetch_all(&mut *tx)
    .await?;

    let source_paths: HashSet<String> = source_files.iter().map(|f| f.file_path.clone()).collect();
    let mut deleted_file_ids: Vec<Uuid> = Vec::new();
    let mut omitted_paths: Vec<String> = Vec::new();

    for ef in &existing_target_files {
        if !source_paths.contains(&ef.file_path) && !ef.is_deleted {
            deleted_file_ids.push(ef.id);
            omitted_paths.push(ef.file_path.clone());
        }
    }

    let manifest_vec: Vec<Value> = source_files
        .iter()
        .map(|f| {
            json!({
                "path": f.file_path,
                "blob_hash": f.blob_hash,
                "language": f.language,
                "change_kind": f.change_kind,
                "line_count": f.line_count,
                "is_deleted": f.is_deleted,
            })
        })
        .collect();

    let active_count = source_files.iter().filter(|f| !f.is_deleted).count() as i32;
    let deleted_count =
        source_files.iter().filter(|f| f.is_deleted).count() + omitted_paths.len();

    let snapshot = sqlx::query_as::<_, WorkspaceSnapshot>(
        r#"
        INSERT INTO workspace_snapshots (
            workspace_id, project_id, parent_snapshot_id, machine_name, branch,
            base_commit, message, file_count, changed_count, manifest
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING id, workspace_id, project_id, parent_snapshot_id, machine_name, branch,
                  base_commit, message, file_count, changed_count, manifest, created_at
        "#,
    )
    .bind(id)
    .bind(project.id)
    .bind(target.last_snapshot_id)
    .bind(&target.machine_name)
    .bind(&source.branch)
    .bind(&source.base_commit)
    .bind(format!(
        "Synced from workspace '{}' ({})",
        source.name, source.machine_name
    ))
    .bind(active_count)
    .bind((active_count as usize + deleted_count) as i32)
    .bind(json!(manifest_vec))
    .fetch_one(&mut *tx)
    .await?;

    let updated_target = sqlx::query_as::<_, Workspace>(
        r#"
        UPDATE workspaces
        SET last_snapshot_id = $2,
            branch = $3,
            base_commit = $4,
            updated_at = now()
        WHERE id = $1
        RETURNING id, project_id, name, machine_name, local_path, branch, base_commit,
                  last_snapshot_id, metadata, created_at, updated_at
        "#,
    )
    .bind(id)
    .bind(snapshot.id)
    .bind(&source.branch)
    .bind(&source.base_commit)
    .fetch_one(&mut *tx)
    .await?;

    let mut parsed_for_indexing: Vec<(Uuid, String, ParsedFile)> = Vec::new();
    let mut files_synced = 0usize;

    for sf in source_files {
        let parsed = if sf.is_deleted || sf.content.is_none() {
            ParsedFile {
                language: sf.language.clone(),
                line_count: sf.line_count,
                ..Default::default()
            }
        } else {
            code_parser::parse_source(&sf.file_path, sf.content.as_deref().unwrap_or_default())
        };

        let ast_summary = json!({
            "symbol_count": parsed.symbols.len(),
            "import_count": parsed.imports.len(),
            "line_count": parsed.line_count,
            "imports": parsed.imports,
            "exports": parsed.exports,
            "call_sites": parsed.call_sites,
        });

        let file_id: Uuid = sqlx::query_scalar(
            r#"
            INSERT INTO workspace_files (
                workspace_id, project_id, snapshot_id, file_path, blob_hash,
                language, change_kind, is_deleted, line_count, ast_summary, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
            ON CONFLICT (workspace_id, file_path) DO UPDATE SET
                snapshot_id = EXCLUDED.snapshot_id,
                blob_hash = EXCLUDED.blob_hash,
                language = EXCLUDED.language,
                change_kind = EXCLUDED.change_kind,
                is_deleted = EXCLUDED.is_deleted,
                line_count = EXCLUDED.line_count,
                ast_summary = EXCLUDED.ast_summary,
                updated_at = now()
            RETURNING id
            "#,
        )
        .bind(id)
        .bind(project.id)
        .bind(snapshot.id)
        .bind(&sf.file_path)
        .bind(&sf.blob_hash)
        .bind(&sf.language)
        .bind(&sf.change_kind)
        .bind(sf.is_deleted)
        .bind(sf.line_count)
        .bind(&ast_summary)
        .fetch_one(&mut *tx)
        .await?;

        if sf.is_deleted {
            deleted_file_ids.push(file_id);
        } else {
            files_synced += 1;
            parsed_for_indexing.push((file_id, sf.file_path, parsed));
        }
    }

    if !omitted_paths.is_empty() {
        sqlx::query(
            r#"
            UPDATE workspace_files
            SET is_deleted = true,
                change_kind = 'deleted',
                snapshot_id = $2,
                updated_at = now()
            WHERE workspace_id = $1 AND file_path = ANY($3)
            "#,
        )
        .bind(id)
        .bind(snapshot.id)
        .bind(&omitted_paths)
        .execute(&mut *tx)
        .await?;
    }

    let (symbols_indexed, _, _) = index_parsed_files_tx(
        &mut tx,
        &project,
        &updated_target,
        &parsed_for_indexing,
        &deleted_file_ids,
    )
    .await?;

    tx.commit().await?;

    Ok((
        updated_target,
        source,
        SyncWorkspaceResponse {
            snapshot,
            files_synced,
            files_deleted: deleted_count,
            symbols_indexed,
        },
    ))
}

// =============================================================================
// Snapshots, Files & Code Graph Retrieval Handlers
// =============================================================================

#[derive(Deserialize)]
pub struct SnapshotListQuery {
    #[serde(default)]
    summary: bool,
    before: Option<Uuid>,
}

pub async fn list_workspace_snapshots_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Query(q): Query<SnapshotListQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    // A manifest can list thousands of files. The history picker only needs metadata.
    let mut snapshots = sqlx::query_as::<_, WorkspaceSnapshot>(
        r#"
        SELECT id, workspace_id, project_id, parent_snapshot_id, machine_name, branch,
               base_commit, message, file_count, changed_count, created_at,
               CASE WHEN $2 THEN '[]'::jsonb ELSE manifest END AS manifest
        FROM workspace_snapshots
        WHERE workspace_id = $1
          AND ($3::uuid IS NULL OR (created_at, id) < (
              SELECT created_at, id FROM workspace_snapshots WHERE workspace_id = $1 AND id = $3
          ))
        ORDER BY created_at DESC, id DESC
        LIMIT 51
        "#,
    )
    .bind(id)
    .bind(q.summary)
    .bind(q.before)
    .fetch_all(&state.pool)
    .await?;

    let has_more = snapshots.len() > 50;
    snapshots.truncate(50);
    Ok(Json(json!({ "snapshots": snapshots, "has_more": has_more })))
}

#[derive(Deserialize)]
pub struct CompareSnapshotQuery {
    base_id: Option<Uuid>,
    path: Option<String>,
}

fn snapshot_files(manifest: Value) -> AppResult<BTreeMap<String, String>> {
    let entries: Vec<SnapshotManifestEntry> = serde_json::from_value(manifest)
        .map_err(|_| AppError::Internal("Invalid snapshot manifest".into()))?;
    Ok(entries
        .into_iter()
        .filter(|f| !f.is_deleted)
        .map(|f| (f.path, f.blob_hash))
        .collect())
}

// change_kind describes a push and can persist across later incremental snapshots.
// Compare active paths and their content hashes instead, including implicit sync deletions.
fn snapshot_changes(
    mut before: BTreeMap<String, String>,
    after: BTreeMap<String, String>,
) -> BTreeMap<String, &'static str> {
    let mut changes = BTreeMap::new();
    for (path, hash) in after {
        let kind = match before.remove(&path) {
            Some(old) if old == hash => continue,
            Some(_) => "modified",
            None => "added",
        };
        changes.insert(path, kind);
    }
    changes.extend(before.into_keys().map(|path| (path, "deleted")));
    changes
}

async fn snapshot_content(state: &AppState, hash: Option<&String>) -> AppResult<Value> {
    let Some(hash) = hash else {
        return Ok(Value::Null);
    };
    let (content, is_binary, byte_size): (Option<String>, bool, i32) = sqlx::query_as(
        "SELECT CASE WHEN NOT is_binary AND byte_size <= $2 THEN content END, is_binary, byte_size FROM code_blobs WHERE hash = $1",
    )
    .bind(hash)
    .bind(INLINE_BYTES)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Stored file content is unavailable".into()))?;
    Ok(json!({ "content": content, "is_binary": is_binary,"byte_size":byte_size,"content_omitted":content.is_none() }))
}

pub async fn compare_snapshot_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, snapshot)): Path<(Uuid, Uuid)>,
    Query(q): Query<CompareSnapshotQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let path = q.path.as_deref().map(validate_relative_path).transpose()?;
    let (parent, manifest): (Option<Uuid>, Value) = sqlx::query_as(
        "SELECT parent_snapshot_id, manifest FROM workspace_snapshots WHERE workspace_id = $1 AND id = $2",
    )
    .bind(id)
    .bind(snapshot)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound("Snapshot not found in this workspace".into()))?;
    let base_id = q.base_id.or(parent);
    let before = if let Some(base_id) = base_id {
        let manifest: Value = sqlx::query_scalar(
            "SELECT manifest FROM workspace_snapshots WHERE workspace_id = $1 AND id = $2",
        )
        .bind(id)
        .bind(base_id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Base snapshot not found in this workspace".into()))?;
        snapshot_files(manifest)?
    } else {
        BTreeMap::new()
    };
    let after = snapshot_files(manifest)?;
    if let Some(path) = path {
        // Only fetch a blob referenced by the requested path in these two snapshots.
        if !before.contains_key(&path) && !after.contains_key(&path) {
            return Err(AppError::NotFound("File not found in either snapshot".into()));
        }
        let (old, new) = tokio::try_join!(
            snapshot_content(&state, before.get(&path)),
            snapshot_content(&state, after.get(&path))
        )?;
        return Ok(Json(json!({ "path": path, "before": old, "after": new })));
    }
    let changes = snapshot_changes(before, after)
        .into_iter()
        .map(|(path, kind)| json!({ "path": path, "kind": kind }))
        .collect::<Vec<_>>();
    Ok(Json(json!({ "base_id": base_id, "snapshot_id": snapshot, "changes": changes })))
}

pub async fn list_workspace_files_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let files = sqlx::query_as::<_, WorkspaceFileSummary>(
        r#"
        SELECT id, workspace_id, project_id, snapshot_id, file_path, blob_hash, language,
               change_kind, is_deleted, line_count, ast_summary - 'call_sites' AS ast_summary, graph_node_id, updated_at,
               cb.byte_size, cb.is_binary
        FROM workspace_files JOIN code_blobs cb ON cb.hash=blob_hash
        WHERE workspace_id = $1 AND NOT is_deleted
        ORDER BY file_path ASC
        "#,
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({ "files": files })))
}

pub async fn get_code_file_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<CodeFileQuery>,
) -> AppResult<Json<CodeFileResponse>> {
    require_auth(&state, &headers).await?;
    let clean_path = validate_relative_path(&q.path)?;

    #[derive(sqlx::FromRow)]
    struct FileAndBlobRow {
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
        content: Option<String>,
        is_binary: bool,
        byte_size: i32,
    }

    let row = sqlx::query_as::<_, FileAndBlobRow>(
        r#"
        SELECT wf.id, wf.workspace_id, wf.project_id, wf.snapshot_id, wf.file_path, wf.blob_hash,
               wf.language, wf.change_kind, wf.is_deleted, wf.line_count, wf.ast_summary,
               wf.graph_node_id, wf.updated_at, cb.byte_size, cb.is_binary,
               CASE WHEN NOT cb.is_binary AND cb.byte_size <= $3 THEN cb.content END AS content
        FROM workspace_files wf
        JOIN code_blobs cb ON cb.hash = wf.blob_hash
        WHERE wf.workspace_id = $1 AND wf.file_path = $2 AND NOT wf.is_deleted
        "#,
    )
    .bind(q.workspace_id)
    .bind(&clean_path)
    .bind(INLINE_BYTES)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| AppError::NotFound(format!("Code file '{clean_path}' not found in workspace")))?;

    let symbols = sqlx::query_as::<_, CodeSymbolDto>(
        r#"
        SELECT id, workspace_id, project_id, file_id, file_path, symbol_name, qualified_name,
               symbol_kind, language, signature, start_line, end_line, exported, parent_symbol,
               graph_node_id, metadata, updated_at
        FROM code_symbols
        WHERE file_id = $1
        ORDER BY start_line ASC, symbol_name ASC
        "#,
    )
    .bind(row.id)
    .fetch_all(&state.pool)
    .await?;

    let (outgoing_dependencies, incoming_dependencies) = if let Some(node_id) = row.graph_node_id {
        let outgoing = sqlx::query_as::<_, GraphEdgeDto>(
            r#"
            SELECT id, source_id, target_id, relation, weight, evidence_memory_id, properties, created_at
            FROM graph_edges
            WHERE source_id = $1
            ORDER BY relation ASC, weight DESC
            "#,
        )
        .bind(node_id)
        .fetch_all(&state.pool)
        .await?;

        let incoming = sqlx::query_as::<_, GraphEdgeDto>(
            r#"
            SELECT id, source_id, target_id, relation, weight, evidence_memory_id, properties, created_at
            FROM graph_edges
            WHERE target_id = $1
            ORDER BY relation ASC, weight DESC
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
        byte_size: row.byte_size,
        is_binary: row.is_binary,
        language: row.language,
        change_kind: row.change_kind,
        is_deleted: row.is_deleted,
        line_count: row.line_count,
        ast_summary: row.ast_summary,
        graph_node_id: row.graph_node_id,
        updated_at: row.updated_at,
    };

    Ok(Json(CodeFileResponse {
        file,
        content_omitted: row.content.is_none(),
        content: row.content.unwrap_or_default(),
        is_binary: row.is_binary,
        symbols,
        outgoing_dependencies,
        incoming_dependencies,
    }))
}

pub async fn search_code_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<CodeSearchQuery>,
) -> AppResult<Json<CodeSearchResponse>> {
    require_auth(&state, &headers).await?;
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    let pattern = q
        .q
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("%{}%", escape_like_pattern(s)));
    let lang_filter = q
        .language
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase());
    let kind_filter = q
        .symbol_kind
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase());

    let files = sqlx::query_as::<_, WorkspaceFileSummary>(
        r#"
        SELECT id, workspace_id, project_id, snapshot_id, file_path, blob_hash, language,
               change_kind, is_deleted, line_count, ast_summary - 'call_sites' AS ast_summary, graph_node_id, updated_at,
               cb.byte_size, cb.is_binary
        FROM workspace_files JOIN code_blobs cb ON cb.hash=blob_hash
        WHERE NOT is_deleted
          AND ($1::uuid IS NULL OR project_id = $1)
          AND ($2::uuid IS NULL OR workspace_id = $2)
          AND ($3::text IS NULL OR lower(language) = $3)
          AND ($4::text IS NULL OR file_path ILIKE $4 ESCAPE '\')
        ORDER BY updated_at DESC, file_path ASC
        LIMIT $5
        "#,
    )
    .bind(q.project_id)
    .bind(q.workspace_id)
    .bind(&lang_filter)
    .bind(&pattern)
    .bind(limit)
    .fetch_all(&state.pool)
    .await?;

    let symbols = sqlx::query_as::<_, CodeSymbolDto>(
        r#"
        SELECT id, workspace_id, project_id, file_id, file_path, symbol_name, qualified_name,
               symbol_kind, language, signature, start_line, end_line, exported, parent_symbol,
               graph_node_id, metadata, updated_at
        FROM code_symbols
        WHERE ($1::uuid IS NULL OR project_id = $1)
          AND ($2::uuid IS NULL OR workspace_id = $2)
          AND ($3::text IS NULL OR lower(language) = $3)
          AND ($4::text IS NULL OR lower(symbol_kind) = $4)
          AND ($5::text IS NULL OR symbol_name ILIKE $5 ESCAPE '\' OR qualified_name ILIKE $5 ESCAPE '\' OR signature ILIKE $5 ESCAPE '\' OR file_path ILIKE $5 ESCAPE '\')
        ORDER BY exported DESC, updated_at DESC, start_line ASC
        LIMIT $6
        "#,
    )
    .bind(q.project_id)
    .bind(q.workspace_id)
    .bind(&lang_filter)
    .bind(&kind_filter)
    .bind(&pattern)
    .bind(limit)
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(CodeSearchResponse { files, symbols }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compare_snapshots_uses_active_content_not_push_labels() {
        let before = snapshot_files(json!([
            {"path": "unchanged", "blob_hash": "a"},
            {"path": "edited", "blob_hash": "b"},
            {"path": "removed", "blob_hash": "c"},
            {"path": "omitted", "blob_hash": "d"},
            {"path": "restored", "blob_hash": "e", "is_deleted": true},
        ])).unwrap();
        let after = snapshot_files(json!([
            {"path": "unchanged", "blob_hash": "a", "change_kind": "added"},
            {"path": "edited", "blob_hash": "x"},
            {"path": "removed", "blob_hash": "c", "is_deleted": true},
            {"path": "restored", "blob_hash": "e"},
            {"path": "new", "blob_hash": "a"},
        ])).unwrap();
        assert_eq!(
            snapshot_changes(before, after),
            BTreeMap::from([
                ("edited".into(), "modified"),
                ("removed".into(), "deleted"),
                ("omitted".into(), "deleted"),
                ("restored".into(), "added"),
                ("new".into(), "added"),
            ])
        );
        assert!(snapshot_files(json!(null)).is_err());
    }

    #[test]
    fn test_validate_relative_path_rejects_traversal_and_invalid() {
        assert_eq!(validate_relative_path("src/main.ts").unwrap(), "src/main.ts");
        assert!(validate_relative_path("../etc/passwd").is_err());
        assert!(validate_relative_path("src/../../secret").is_err());
        assert!(validate_relative_path("/etc/passwd").is_err());
        assert!(validate_relative_path("src\\main.ts").is_err());
        assert!(validate_relative_path("src/foo\0bar.ts").is_err());
        assert!(validate_relative_path("").is_err());
        assert!(validate_relative_path("C:foo.txt").is_err());
    }

    #[test]
    fn test_pull_diff_does_not_mark_unchanged_files_deleted() {
        let mut since_map = HashMap::new();
        since_map.insert("src/unchanged.ts".to_string(), ("h1".to_string(), false));
        since_map.insert("src/modified.ts".to_string(), ("h2_old".to_string(), false));
        since_map.insert("src/removed.ts".to_string(), ("h3".to_string(), false));
        since_map.insert("src/deleted_flag.ts".to_string(), ("h4".to_string(), false));

        let raw_items = vec![
            PullFileItem {
                path: "src/unchanged.ts".to_string(),
                content: Some("same".to_string()),
                byte_size: 0, is_binary:false, encoding:"utf8".into(),
                blob_hash: "h1".to_string(),
                language: "typescript".to_string(),
                change_kind: "modified".to_string(),
                is_deleted: false,
                line_count: 1,
            },
            PullFileItem {
                path: "src/modified.ts".to_string(),
                content: Some("new".to_string()),
                byte_size: 0, is_binary:false, encoding:"utf8".into(),
                blob_hash: "h2_new".to_string(),
                language: "typescript".to_string(),
                change_kind: "modified".to_string(),
                is_deleted: false,
                line_count: 1,
            },
            PullFileItem {
                path: "src/added.ts".to_string(),
                content: Some("added".to_string()),
                byte_size: 0, is_binary:false, encoding:"utf8".into(),
                blob_hash: "h5".to_string(),
                language: "typescript".to_string(),
                change_kind: "added".to_string(),
                is_deleted: false,
                line_count: 1,
            },
            PullFileItem {
                path: "src/deleted_flag.ts".to_string(),
                content: Some(String::new()),
                byte_size: 0, is_binary:false, encoding:"utf8".into(),
                blob_hash: "h4".to_string(),
                language: "typescript".to_string(),
                change_kind: "deleted".to_string(),
                is_deleted: true,
                line_count: 1,
            },
        ];

        let (files, deleted_paths) =
            apply_pull_filters_and_diff(raw_items, Some(&since_map), None, false);

        let returned_paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(returned_paths, vec!["src/modified.ts", "src/added.ts"]);
        assert!(
            !deleted_paths.contains(&"src/unchanged.ts".to_string()),
            "Unchanged file must NOT appear in deleted_paths: {deleted_paths:?}"
        );
        assert!(deleted_paths.contains(&"src/removed.ts".to_string()));
        assert!(deleted_paths.contains(&"src/deleted_flag.ts".to_string()));
    }
}
