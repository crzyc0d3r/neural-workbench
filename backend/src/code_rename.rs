//! Plan refactors against one immutable view of the synced workspace. Only the
//! server computes edits. Never accept patches, disk paths or program text from
//! the rename client, and never execute any of the sources being indexed.
use std::{collections::BTreeMap, process::Stdio, sync::Arc, time::Duration};

use axum::{
    extract::{Path, State},
    http::HeaderMap,
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{io::AsyncWriteExt, process::Command, sync::Semaphore, time::timeout};
use uuid::Uuid;

use crate::{
    auth::{require_auth, AuthPrincipal},
    error::{AppError, AppResult},
    models::{PushFileItem, PushWorkspaceRequest},
    workspaces::push_workspace,
    AppState,
};

static WORKERS: Semaphore = Semaphore::const_new(2);
const MAX_FILES: i64 = 4096;
const MAX_BYTES: i64 = 16 * 1024 * 1024;
const MAX_EDITS: usize = 10_000;

#[derive(Deserialize)]
pub struct RenameRequest {
    node_id: Uuid,
    new_name: String,
    #[serde(default)]
    apply: bool,
    expected_snapshot_id: Option<Uuid>,
}

#[derive(Serialize, sqlx::FromRow)]
struct Target {
    name: String,
    path: String,
    line: i32,
    kind: String,
    language: String,
}

#[derive(Deserialize)]
struct Edit {
    start: usize, // UTF-8 byte offset, never a JavaScript string index
    after: String,
}

#[derive(Deserialize)]
struct FileEdits {
    path: String,
    edits: Vec<Edit>,
}

#[derive(Deserialize)]
struct Plan {
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    files: Vec<FileEdits>,
    #[serde(default)]
    warnings: Vec<String>,
}

pub async fn rename_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(req): Json<RenameRequest>,
) -> AppResult<Json<Value>> {
    let principal = require_auth(&state, &headers).await?;
    Ok(Json(rename(&state, &principal, workspace_id, req).await?))
}

fn validate_request(principal: &AuthPrincipal, req: &RenameRequest) -> AppResult<()> {
    if req.apply && !principal.is_admin() {
        return Err(AppError::Forbidden(
            "Applying a rename requires admin access".into(),
        ));
    }
    if req.apply && req.expected_snapshot_id.is_none() {
        return Err(AppError::BadRequest(
            "Apply requires the preview's expected_snapshot_id".into(),
        ));
    }
    // The index uses ASCII identifiers. Each engine also validates its keywords.
    let name = req.new_name.as_bytes();
    if name.is_empty()
        || name.len() > 128
        || name[0].is_ascii_digit()
        || !name
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'_' | b'$'))
    {
        return Err(AppError::BadRequest(
            "Enter an identifier of 1–128 letters, digits, _ or $, starting with a non-digit"
                .into(),
        ));
    }
    Ok(())
}

pub async fn rename(
    state: &AppState,
    principal: &AuthPrincipal,
    workspace_id: Uuid,
    req: RenameRequest,
) -> AppResult<Value> {
    validate_request(principal, &req)?;
    let _permit = WORKERS
        .try_acquire()
        .map_err(|_| AppError::Conflict("Rename analysis is busy. Try again shortly.".into()))?;
    let mut tx = state.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    let snapshot_id = sqlx::query_scalar::<_, Option<Uuid>>(
        "SELECT last_snapshot_id FROM workspaces WHERE id = $1",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound("Workspace not found".into()))?
    .ok_or_else(|| {
        AppError::BadRequest("Push a workspace snapshot before renaming a symbol".into())
    })?;
    if req.expected_snapshot_id.is_some_and(|id| id != snapshot_id) {
        return Err(AppError::Conflict(
            "Workspace changed. Preview the rename again.".into(),
        ));
    }

    let targets = sqlx::query_as::<_, Target>(
        "SELECT c.symbol_name AS name, f.file_path AS path, c.start_line AS line,
                c.symbol_kind AS kind, c.language
         FROM code_symbols c JOIN workspace_files f ON f.id = c.file_id
         WHERE c.workspace_id = $1 AND f.workspace_id = $1 AND NOT f.is_deleted
           AND c.graph_node_id = $2 LIMIT 2",
    )
    .bind(workspace_id)
    .bind(req.node_id)
    .fetch_all(&mut *tx)
    .await?;
    let target = match targets.as_slice() {
        [target] => target,
        [] => {
            return Err(AppError::NotFound(
                "Select a symbol in this workspace".into(),
            ))
        }
        _ => {
            return Err(AppError::BadRequest(
                "This graph node represents more than one declaration".into(),
            ))
        }
    };
    if target.name == req.new_name {
        return Err(AppError::BadRequest(
            "Choose a different symbol name".into(),
        ));
    }
    let (engine, extension) = match target.language.as_str() {
        "typescript" | "javascript" => (
            "typescript",
            r"(\.(tsx?|jsx?|[cm][jt]s)|(^|/)(ts|js)config\.json)$",
        ),
        "python" => ("python-ast", r"\.pyi?$"),
        _ => {
            return Err(AppError::BadRequest(
                "Semantic rename supports indexed TypeScript, JavaScript and Python symbols".into(),
            ))
        }
    };
    // Reject oversized projects rather than silently renaming a partial reference set.
    let (files, bytes): (i64, i64) = sqlx::query_as(
        "SELECT COUNT(*), COALESCE(SUM(b.byte_size),0)::bigint
         FROM workspace_files f JOIN code_blobs b ON b.hash = f.blob_hash
         WHERE f.workspace_id = $1 AND NOT f.is_deleted AND NOT b.is_binary AND f.file_path ~* $2",
    )
    .bind(workspace_id)
    .bind(extension)
    .fetch_one(&mut *tx)
    .await?;
    if files > MAX_FILES || bytes > MAX_BYTES {
        return Err(AppError::BadRequest(
            "Rename analysis is limited to 4,096 source files and 16 MiB per language family"
                .into(),
        ));
    }
    let sources: BTreeMap<String, String> = sqlx::query_as::<_, (String, String)>(
        "SELECT f.file_path, b.content FROM workspace_files f
         JOIN code_blobs b ON b.hash = f.blob_hash
         WHERE f.workspace_id = $1 AND NOT f.is_deleted AND NOT b.is_binary AND f.file_path ~* $2",
    )
    .bind(workspace_id)
    .bind(extension)
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .collect();
    tx.commit().await?;

    let plan = analyze(target, &req.new_name, &sources).await?;
    let edit_count = plan.files.iter().map(|f| f.edits.len()).sum::<usize>();
    if edit_count == 0 || edit_count > MAX_EDITS {
        return Err(AppError::BadRequest(
            "Rename requires between 1 and 10,000 verified edits".into(),
        ));
    }
    let mut preview = Vec::new();
    let mut changes = Vec::new();
    for file in &plan.files {
        let source = sources
            .get(&file.path)
            .ok_or_else(|| AppError::Internal("Unknown rename path".into()))?;
        let (content, edits) = render(source, &target.name, &file.edits)?;
        preview.push(json!({ "path": file.path, "edits": edits }));
        changes.push(PushFileItem {
            path: file.path.clone(),
            content,
            encoding: "utf8".into(),
            change_kind: "modified".into(),
        });
    }
    let new_snapshot_id = if req.apply {
        let pushed = push_workspace(
            state,
            workspace_id,
            PushWorkspaceRequest {
                machine_name: None,
                branch: None,
                base_commit: None,
                parent_snapshot_id: None,
                message: Some(format!("Rename {} to {}", target.name, req.new_name)),
                incremental: true,
                files: changes,
                deleted_paths: Vec::new(),
            },
            Some(snapshot_id),
        )
        .await?;
        Some(pushed.snapshot.id)
    } else {
        None
    };

    Ok(json!({
        "workspace_id": workspace_id, "node_id": req.node_id,
        "old_name": target.name, "new_name": req.new_name, "engine": engine,
        "snapshot_id": snapshot_id, "new_snapshot_id": new_snapshot_id,
        "applied": req.apply, "can_apply": principal.is_admin(), "confidence": "semantic",
        "edit_count": edit_count, "files": preview, "warnings": plan.warnings,
    }))
}

// Assemble the preview and the snapshot from the exact same validated spans.
// Columns are one-based Unicode character offsets, independent of engine encoding.
fn render(source: &str, old_name: &str, edits: &[Edit]) -> AppResult<(String, Vec<Value>)> {
    let mut out = String::with_capacity(source.len());
    let mut preview = Vec::with_capacity(edits.len());
    let mut cursor = 0;
    let (mut line, mut column) = (1, 1);
    for edit in edits {
        let end = edit.start.saturating_add(old_name.len());
        let invalid = || AppError::Internal("Invalid semantic rename span".into());
        let unchanged = source.get(cursor..edit.start).ok_or_else(invalid)?;
        if source.get(edit.start..end) != Some(old_name) || edit.after.contains(['\r', '\n']) {
            return Err(invalid());
        }
        for ch in unchanged.chars() {
            if ch == '\n' {
                line += 1;
                column = 1;
            } else {
                column += 1;
            }
        }
        preview
            .push(json!({"line": line, "column": column, "before": old_name, "after": edit.after}));
        out.push_str(unchanged);
        out.push_str(&edit.after);
        cursor = end;
        column += old_name.chars().count();
    }
    out.push_str(&source[cursor..]);

    // Collect context from the completed patch, so two edits on one line
    // show the same final text. Skip long lines instead of truncating code.
    let mut pending = preview.iter_mut().peekable();
    for (index, (before, after)) in source.lines().zip(out.lines()).enumerate() {
        if pending.peek().is_none() {
            break;
        }
        while pending.peek().is_some_and(|edit| edit["line"] == index + 1) {
            let edit = pending.next().unwrap();
            if before.chars().nth(400).is_none() && after.chars().nth(400).is_none() {
                edit["before_line"] = json!(before);
                edit["after_line"] = json!(after);
            }
        }
    }
    Ok((out, preview))
}

async fn analyze(
    target: &Target,
    new_name: &str,
    sources: &BTreeMap<String, String>,
) -> AppResult<Plan> {
    #[derive(Serialize)]
    struct Input<'a> {
        target: &'a Target,
        new_name: &'a str,
        files: &'a BTreeMap<String, String>,
    }
    let payload = serde_json::to_vec(&Input {
        target,
        new_name,
        files: sources,
    })
    .map_err(|e| AppError::Internal(e.to_string()))?;
    let mut cmd = if target.language == "python" {
        let mut cmd = Command::new("python3");
        cmd.args(["-ISB", "-c", include_str!("rename.py")]);
        cmd
    } else {
        let lib = std::env::var_os("BRAIN_TYPESCRIPT_LIB").unwrap_or_else(|| {
            concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../frontend/node_modules/typescript/lib/typescript.js"
            )
            .into()
        });
        let mut cmd = Command::new("node");
        cmd.args(["--max-old-space-size=512", "-e", include_str!("rename.cjs")])
            .arg(lib);
        cmd
    };
    let mut child = cmd
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| {
            AppError::Internal("Rename runtime unavailable. Install Node.js and Python 3.".into())
        })?;
    let output = timeout(Duration::from_secs(20), async move {
        child.stdin.take().unwrap().write_all(&payload).await?;
        child.wait_with_output().await
    })
    .await
    .map_err(|_| AppError::BadRequest("Rename analysis exceeded 20 seconds".into()))?
    .map_err(|_| AppError::Internal("Rename worker failed".into()))?;
    if !output.status.success() {
        return Err(AppError::Internal(
            "Rename worker failed. Verify the runtime and TypeScript installation.".into(),
        ));
    }
    let plan: Plan = serde_json::from_slice(&output.stdout)
        .map_err(|_| AppError::Internal("Invalid rename worker response".into()))?;
    if let Some(error) = plan.error {
        return Err(AppError::BadRequest(error));
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_admin_and_snapshot_on_apply() {
        let mut req = RenameRequest {
            node_id: Uuid::new_v4(),
            new_name: "new_name".into(),
            apply: false,
            expected_snapshot_id: None,
        };
        let reader = AuthPrincipal::ApiKey {
            scopes: vec!["mcp".into()],
        };
        assert!(validate_request(&reader, &req).is_ok());
        req.apply = true;
        assert!(matches!(
            validate_request(&reader, &req),
            Err(AppError::Forbidden(_))
        ));
        assert!(validate_request(&AuthPrincipal::AdminSession, &req).is_err());
        req.expected_snapshot_id = Some(Uuid::new_v4());
        assert!(validate_request(&AuthPrincipal::AdminSession, &req).is_ok());
        for name in ["a b", "f()", "12", "", "a\nb"] {
            req.new_name = name.into();
            assert!(validate_request(&AuthPrincipal::AdminSession, &req).is_err());
        }
    }

    #[test]
    fn edits_validate_spans_and_preserve_exact_text() {
        let source = "🐝 old old\r\nold";
        let edits = [5, 9, 14].map(|start| Edit {
            start,
            after: "renamed".into(),
        });
        let (text, preview) = render(source, "old", &edits).unwrap();
        assert_eq!(text, "🐝 renamed renamed\r\nrenamed");
        assert_eq!(preview[0]["column"], 3);
        assert_eq!(preview[1]["column"], 7);
        assert_eq!(preview[2]["line"], 2);
        assert_eq!(preview[2]["column"], 1);
        for edit in &preview[..2] {
            assert_eq!(edit["before_line"], "🐝 old old");
            assert_eq!(edit["after_line"], "🐝 renamed renamed");
        }
        assert_eq!(preview[2]["before_line"], "old");
        assert_eq!(preview[2]["after_line"], "renamed");
        assert!(render(source, "new", &edits).is_err());
        assert!(render(
            source,
            "old",
            &[Edit {
                start: 1,
                after: "x".into()
            }]
        )
        .is_err());
        assert!(render(
            source,
            "old",
            &[
                Edit {
                    start: 9,
                    after: "x".into()
                },
                Edit {
                    start: 9,
                    after: "y".into()
                }
            ]
        )
        .is_err());
    }

    #[test]
    fn preview_omits_both_context_lines_if_either_exceeds_400_characters() {
        let source = format!("old{}\nold{}", "x".repeat(393), "y".repeat(394));
        let edits = [0, 397].map(|start| Edit {
            start,
            after: "renamed".into(),
        });
        let (_, preview) = render(&source, "old", &edits).unwrap();
        assert_eq!(preview[0]["after_line"].as_str().unwrap().len(), 400);
        assert!(preview[1].get("before_line").is_none());
        assert!(preview[1].get("after_line").is_none());
        assert_eq!(preview[1]["before"], "old");
        assert_eq!(preview[1]["after"], "renamed");
    }
}
