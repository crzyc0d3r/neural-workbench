use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, Datelike, Duration, Timelike, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{PgPool, Postgres, Transaction};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Component, Path as FsPath, PathBuf};
use std::sync::Arc;
use tokio::process::Command;
use tokio::sync::{watch, RwLock, Semaphore};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::{
    auth::{require_auth, AuthPrincipal},
    core::{escape_like_pattern, store_turn},
    error::{AppError, AppResult},
    models::*,
    ws::record_and_broadcast,
    AppState,
};

const MAX_PARALLEL_NODES: usize = 4;
const DEFAULT_SHELL_TIMEOUT_SECS: u64 = 60;
const DEFAULT_CLI_TIMEOUT_SECS: u64 = 120;
const MAX_OUTPUT_BYTES: usize = 65_536;

// =============================================================================
// DAG Parsing, Edge Merging & Cycle Detection (Kahn's Algorithm)
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DagNodeDef {
    pub key: String,
    pub title: String,
    pub node_type: String,
    pub depends_on: Vec<String>,
    pub config: Value,
}

#[derive(Debug, Clone)]
pub struct ValidatedDag {
    pub nodes: Vec<DagNodeDef>,
    pub topo_order: Vec<String>,
}

pub fn parse_and_validate_graph_spec(spec: &Value) -> AppResult<ValidatedDag> {
    let obj = spec
        .as_object()
        .ok_or_else(|| AppError::BadRequest("graph_spec must be a JSON object".into()))?;

    let raw_nodes = obj
        .get("nodes")
        .and_then(|v| v.as_array())
        .ok_or_else(|| AppError::BadRequest("graph_spec.nodes must be an array".into()))?;

    if raw_nodes.is_empty() {
        return Err(AppError::BadRequest(
            "graph_spec.nodes must contain at least one node".into(),
        ));
    }

    let mut nodes_by_key: HashMap<String, DagNodeDef> = HashMap::with_capacity(raw_nodes.len());
    let mut ordered_keys: Vec<String> = Vec::with_capacity(raw_nodes.len());
    let mut deps_by_key: HashMap<String, BTreeSet<String>> = HashMap::with_capacity(raw_nodes.len());

    for (idx, raw) in raw_nodes.iter().enumerate() {
        let node_obj = raw.as_object().ok_or_else(|| {
            AppError::BadRequest(format!("graph_spec.nodes[{idx}] must be an object"))
        })?;

        let key = node_obj
            .get("key")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest(format!("graph_spec.nodes[{idx}].key is required"))
            })?
            .to_string();

        if nodes_by_key.contains_key(&key) {
            return Err(AppError::BadRequest(format!(
                "Duplicate node key in workflow: '{key}'"
            )));
        }

        let raw_type = node_obj
            .get("node_type")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest(format!("Node '{key}' is missing node_type"))
            })?
            .to_lowercase();

        let node_type = match raw_type.as_str() {
            "graph_query" | "agent_task" | "shell_cmd" | "store_memory" => raw_type,
            "command" => "shell_cmd".to_string(),
            other => {
                return Err(AppError::BadRequest(format!(
                    "Unsupported node_type '{other}' on node '{key}'"
                )));
            }
        };

        let title = node_obj
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&key)
            .to_string();

        let config = node_obj
            .get("config")
            .cloned()
            .unwrap_or_else(|| json!({}));

        let mut dep_set = BTreeSet::new();
        if let Some(deps) = node_obj.get("depends_on") {
            let arr = deps.as_array().ok_or_else(|| {
                AppError::BadRequest(format!("Node '{key}'.depends_on must be an array"))
            })?;
            for d in arr {
                let dep_key = d
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        AppError::BadRequest(format!(
                            "Node '{key}'.depends_on contains an empty or non-string entry"
                        ))
                    })?
                    .to_string();
                if dep_key == key {
                    return Err(AppError::BadRequest(format!(
                        "Self-dependency detected on node '{key}'"
                    )));
                }
                dep_set.insert(dep_key);
            }
        }

        deps_by_key.insert(key.clone(), dep_set);
        ordered_keys.push(key.clone());
        nodes_by_key.insert(
            key.clone(),
            DagNodeDef {
                key,
                title,
                node_type,
                depends_on: Vec::new(),
                config,
            },
        );
    }

    // Merge optional graph_spec.edges: { from, to } means `to` depends on `from`
    if let Some(raw_edges) = obj.get("edges") {
        let edges_arr = raw_edges
            .as_array()
            .ok_or_else(|| AppError::BadRequest("graph_spec.edges must be an array".into()))?;
        for (idx, edge) in edges_arr.iter().enumerate() {
            let edge_obj = edge.as_object().ok_or_else(|| {
                AppError::BadRequest(format!("graph_spec.edges[{idx}] must be an object"))
            })?;
            let from = edge_obj
                .get("from")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(format!("graph_spec.edges[{idx}].from is required"))
                })?;
            let to = edge_obj
                .get("to")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(format!("graph_spec.edges[{idx}].to is required"))
                })?;

            if !nodes_by_key.contains_key(from) {
                return Err(AppError::BadRequest(format!(
                    "Edge references missing source node '{from}'"
                )));
            }
            if !nodes_by_key.contains_key(to) {
                return Err(AppError::BadRequest(format!(
                    "Edge references missing target node '{to}'"
                )));
            }
            if from == to {
                return Err(AppError::BadRequest(format!(
                    "Self-dependency edge detected on node '{from}'"
                )));
            }
            if let Some(set) = deps_by_key.get_mut(to) {
                set.insert(from.to_string());
            }
        }
    }

    // Validate all depends_on targets exist & build adjacency for Kahn's algorithm
    let mut in_degree: HashMap<String, usize> = HashMap::with_capacity(ordered_keys.len());
    let mut outgoing: HashMap<String, Vec<String>> = HashMap::with_capacity(ordered_keys.len());
    for k in &ordered_keys {
        in_degree.insert(k.clone(), 0);
        outgoing.insert(k.clone(), Vec::new());
    }

    for k in &ordered_keys {
        let deps = deps_by_key.get(k).unwrap();
        for dep in deps {
            if !nodes_by_key.contains_key(dep) {
                return Err(AppError::BadRequest(format!(
                    "Node '{k}' depends on missing node '{dep}'"
                )));
            }
            outgoing.get_mut(dep).unwrap().push(k.clone());
            *in_degree.get_mut(k).unwrap() += 1;
        }
    }

    // Kahn's topological sort
    let mut queue: VecDeque<String> = VecDeque::new();
    for k in &ordered_keys {
        if in_degree[k] == 0 {
            queue.push_back(k.clone());
        }
    }

    let mut topo_order = Vec::with_capacity(ordered_keys.len());
    while let Some(curr) = queue.pop_front() {
        topo_order.push(curr.clone());
        if let Some(children) = outgoing.get(&curr) {
            for child in children {
                let deg = in_degree.get_mut(child).unwrap();
                *deg -= 1;
                if *deg == 0 {
                    queue.push_back(child.clone());
                }
            }
        }
    }

    if topo_order.len() != ordered_keys.len() {
        return Err(AppError::BadRequest(
            "Workflow graph contains a dependency cycle".into(),
        ));
    }

    let mut validated_nodes = Vec::with_capacity(ordered_keys.len());
    for k in ordered_keys {
        let mut node = nodes_by_key.remove(&k).unwrap();
        node.depends_on = deps_by_key.remove(&k).unwrap().into_iter().collect();
        validated_nodes.push(node);
    }

    Ok(ValidatedDag {
        nodes: validated_nodes,
        topo_order,
    })
}

fn is_privileged_agent_type(agent_type: &str) -> bool {
    matches!(
        agent_type.trim().to_lowercase().as_str(),
        "shell" | "command" | "codex" | "claude-code" | "gemini-cli"
    )
}

fn dag_requires_admin(dag: &ValidatedDag) -> bool {
    for node in &dag.nodes {
        if node.node_type == "shell_cmd" {
            return true;
        }
        if let Some(cmd) = node
            .config
            .get("command")
            .and_then(|v| v.as_str())
            .map(str::trim)
        {
            if !cmd.is_empty() {
                return true;
            }
        }
        if let Some(at) = node.config.get("agent_type").and_then(|v| v.as_str()) {
            if is_privileged_agent_type(at) {
                return true;
            }
        }
    }
    false
}

fn template_requires_admin(template: &Value) -> bool {
    if let Some(nt) = template.get("node_type").and_then(|v| v.as_str()) {
        if matches!(nt.trim().to_lowercase().as_str(), "shell_cmd" | "command") {
            return true;
        }
    }
    if let Some(cmd) = template
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
    {
        if !cmd.is_empty() {
            return true;
        }
    }
    if let Some(at) = template.get("agent_type").and_then(|v| v.as_str()) {
        if is_privileged_agent_type(at) {
            return true;
        }
    }
    false
}

fn ensure_admin_if(principal: &AuthPrincipal, needs_admin: bool) -> AppResult<()> {
    if needs_admin && !principal.is_admin() {
        return Err(AppError::Forbidden(
            "Admin privileges required for shell_cmd, command, or external CLI execution".into(),
        ));
    }
    Ok(())
}

// =============================================================================
// 5-Field UTC Cron Parser & Next-Fire Calculation
// =============================================================================

#[derive(Debug, Clone)]
struct CronField {
    allowed: Vec<bool>,
    is_wildcard: bool,
}

impl CronField {
    fn parse(raw: &str, min: usize, max: usize, wrap_seven_to_zero: bool) -> AppResult<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(AppError::BadRequest("Empty cron field".into()));
        }
        let is_wildcard = trimmed == "*";
        let mut allowed = vec![false; max + 1];

        for part in trimmed.split(',') {
            let part = part.trim();
            if part.is_empty() {
                return Err(AppError::BadRequest(format!(
                    "Invalid empty segment in cron field '{raw}'"
                )));
            }
            let (range_part, step) = match part.split_once('/') {
                Some((r, s)) => {
                    let step_val: usize = s.trim().parse().map_err(|_| {
                        AppError::BadRequest(format!("Invalid cron step '{s}' in '{raw}'"))
                    })?;
                    if step_val == 0 {
                        return Err(AppError::BadRequest(format!(
                            "Cron step cannot be zero in '{raw}'"
                        )));
                    }
                    (r.trim(), step_val)
                }
                None => (part, 1),
            };

            let (start, end) = if range_part == "*" {
                (min, max)
            } else if let Some((a_str, b_str)) = range_part.split_once('-') {
                let a: usize = a_str.trim().parse().map_err(|_| {
                    AppError::BadRequest(format!("Invalid cron number '{a_str}' in '{raw}'"))
                })?;
                let b: usize = b_str.trim().parse().map_err(|_| {
                    AppError::BadRequest(format!("Invalid cron number '{b_str}' in '{raw}'"))
                })?;
                if a < min || b > max || a > b {
                    return Err(AppError::BadRequest(format!(
                        "Cron range '{range_part}' out of bounds [{min}..={max}]"
                    )));
                }
                (a, b)
            } else {
                let val: usize = range_part.parse().map_err(|_| {
                    AppError::BadRequest(format!("Invalid cron token '{range_part}' in '{raw}'"))
                })?;
                if val < min || val > max {
                    return Err(AppError::BadRequest(format!(
                        "Cron value {val} out of bounds [{min}..={max}]"
                    )));
                }
                if part.contains('/') {
                    (val, max)
                } else {
                    (val, val)
                }
            };

            let mut cur = start;
            while cur <= end {
                if wrap_seven_to_zero && cur == 7 {
                    allowed[0] = true;
                } else {
                    allowed[cur] = true;
                }
                cur = cur.saturating_add(step);
                if cur == 0 {
                    break;
                }
            }
        }

        if !allowed.iter().any(|&v| v) {
            return Err(AppError::BadRequest(format!(
                "Cron field '{raw}' matched no valid values"
            )));
        }

        Ok(Self {
            allowed,
            is_wildcard,
        })
    }

    fn matches(&self, val: usize) -> bool {
        val < self.allowed.len() && self.allowed[val]
    }
}

#[derive(Debug, Clone)]
pub struct CronSchedule {
    minutes: CronField,
    hours: CronField,
    dom: CronField,
    months: CronField,
    dow: CronField,
}

impl CronSchedule {
    pub fn parse(expr: &str) -> AppResult<Self> {
        let fields: Vec<&str> = expr.split_whitespace().collect();
        if fields.len() != 5 {
            return Err(AppError::BadRequest(format!(
                "Cron expression must have 5 whitespace-separated UTC fields (got {}): '{expr}'",
                fields.len()
            )));
        }
        Ok(Self {
            minutes: CronField::parse(fields[0], 0, 59, false)?,
            hours: CronField::parse(fields[1], 0, 23, false)?,
            dom: CronField::parse(fields[2], 1, 31, false)?,
            months: CronField::parse(fields[3], 1, 12, false)?,
            dow: CronField::parse(fields[4], 0, 7, true)?,
        })
    }

    fn day_matches(&self, dt: &DateTime<Utc>) -> bool {
        let month_ok = self.months.matches(dt.month() as usize);
        if !month_ok {
            return false;
        }
        let dom_ok = self.dom.matches(dt.day() as usize);
        let dow_ok = self.dow.matches(dt.weekday().num_days_from_sunday() as usize);
        if !self.dom.is_wildcard && !self.dow.is_wildcard {
            dom_ok || dow_ok
        } else {
            dom_ok && dow_ok
        }
    }

    pub fn next_after(&self, after: DateTime<Utc>) -> AppResult<DateTime<Utc>> {
        // Start from the next whole UTC minute strictly after `after`
        let base = after
            .with_second(0)
            .and_then(|d| d.with_nanosecond(0))
            .unwrap_or(after);
        let mut cur = base + Duration::minutes(1);

        // Search up to 4+ years (1465 days * 1440 mins, skipping non-matching days/hours)
        let limit = base + Duration::days(1465);
        while cur <= limit {
            if !self.day_matches(&cur) {
                let next_day = (cur.date_naive() + chrono::Days::new(1))
                    .and_hms_opt(0, 0, 0)
                    .ok_or_else(|| AppError::Internal("Date overflow in cron".into()))?;
                cur = DateTime::<Utc>::from_naive_utc_and_offset(next_day, Utc);
                continue;
            }
            if !self.hours.matches(cur.hour() as usize) {
                cur = cur
                    .with_minute(0)
                    .and_then(|d| d.with_second(0))
                    .unwrap_or(cur)
                    + Duration::hours(1);
                continue;
            }
            if self.minutes.matches(cur.minute() as usize) {
                return Ok(cur);
            }
            cur += Duration::minutes(1);
        }

        Err(AppError::BadRequest(
            "Cron expression has no matching UTC timestamp within 4 years".into(),
        ))
    }
}

fn compute_next_run_at(
    schedule_kind: &str,
    cron_expr: Option<&str>,
    interval_seconds: Option<i32>,
    run_at: Option<DateTime<Utc>>,
    enabled: bool,
    now: DateTime<Utc>,
) -> AppResult<Option<DateTime<Utc>>> {
    let kind = schedule_kind.trim().to_lowercase();
    match kind.as_str() {
        "interval" => {
            let secs = interval_seconds.ok_or_else(|| {
                AppError::BadRequest("interval_seconds is required for interval schedules".into())
            })?;
            if secs <= 0 {
                return Err(AppError::BadRequest(
                    "interval_seconds must be greater than 0".into(),
                ));
            }
            if !enabled {
                return Ok(None);
            }
            Ok(Some(now + Duration::seconds((secs.max(5)) as i64)))
        }
        "cron" => {
            let expr = cron_expr
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest("cron_expr is required for cron schedules".into())
                })?;
            let parsed = CronSchedule::parse(expr)?;
            if !enabled {
                return Ok(None);
            }
            Ok(Some(parsed.next_after(now)?))
        }
        "once" => {
            if !enabled {
                return Ok(None);
            }
            Ok(Some(run_at.unwrap_or(now)))
        }
        other => Err(AppError::BadRequest(format!(
            "Unsupported schedule_kind '{other}' (expected 'interval', 'cron', or 'once')"
        ))),
    }
}

// =============================================================================
// Working Directory Resolution & Path Traversal Validation
// =============================================================================

struct WorkingDirGuard {
    path: PathBuf,
    cleanup_temp: bool,
}

impl Drop for WorkingDirGuard {
    fn drop(&mut self) {
        if self.cleanup_temp {
            if let Err(e) = std::fs::remove_dir_all(&self.path) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(
                        error = %e,
                        path = %self.path.display(),
                        "Failed to clean up temporary task run directory"
                    );
                }
            }
        }
    }
}

fn validate_safe_rel_path(raw: &str) -> AppResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
    {
        return Err(AppError::BadRequest(format!(
            "Invalid relative file path: '{raw}'"
        )));
    }
    let mut clean = PathBuf::new();
    for comp in FsPath::new(trimmed).components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(AppError::BadRequest(format!(
                    "Path traversal is not allowed: '{raw}'"
                )));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(AppError::BadRequest(format!(
            "Invalid relative file path: '{raw}'"
        )));
    }
    Ok(clean)
}

#[derive(sqlx::FromRow)]
struct MaterializedFileRow {
    file_path: String,
    content: String,
    is_binary: bool,
}

async fn resolve_working_dir(
    pool: &PgPool,
    workspace_id: Option<Uuid>,
    run_id: Uuid,
) -> AppResult<WorkingDirGuard> {
    if let Some(ws_id) = workspace_id {
        let local_path: Option<String> =
            sqlx::query_scalar("SELECT local_path FROM workspaces WHERE id = $1")
                .bind(ws_id)
                .fetch_optional(pool)
                .await?;

        if let Some(ref lp) = local_path {
            let trimmed = lp.trim();
            if !trimmed.is_empty() {
                let direct = PathBuf::from(trimmed);
                if direct.is_dir() {
                    return Ok(WorkingDirGuard {
                        path: direct,
                        cleanup_temp: false,
                    });
                }

                if let Ok(root_raw) = std::env::var("BRAIN_HOST_WORKSPACE_ROOT") {
                    let root_trimmed = root_raw.trim();
                    if !root_trimmed.is_empty() {
                        let rel_candidate = trimmed.trim_start_matches('/');
                        if let Ok(safe_rel) = validate_safe_rel_path(rel_candidate) {
                            let joined = PathBuf::from(root_trimmed).join(safe_rel);
                            if joined.is_dir() {
                                return Ok(WorkingDirGuard {
                                    path: joined,
                                    cleanup_temp: false,
                                });
                            }
                        }
                    }
                }
            }
        }

        // Materialize active workspace_files + code_blobs into /tmp/brain-runs/<run_id>
        let run_dir = PathBuf::from("/tmp/brain-runs").join(run_id.to_string());
        tokio::fs::create_dir_all(&run_dir)
            .await
            .map_err(|e| AppError::Internal(format!("Failed creating run workdir: {e}")))?;
        let guard = WorkingDirGuard {
            path: run_dir.clone(),
            cleanup_temp: true,
        };

        let files = sqlx::query_as::<_, MaterializedFileRow>(
            r#"
            SELECT wf.file_path, cb.content, cb.is_binary
            FROM workspace_files wf
            JOIN code_blobs cb ON cb.hash = wf.blob_hash
            WHERE wf.workspace_id = $1 AND wf.is_deleted = false
            "#,
        )
        .bind(ws_id)
        .fetch_all(pool)
        .await?;

        for f in files {
            let rel = match validate_safe_rel_path(&f.file_path) {
                Ok(r) => r,
                Err(_) => continue,
            };
            let target = run_dir.join(&rel);
            if let Some(parent) = target.parent() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(|e| AppError::Internal(format!("Failed creating dir: {e}")))?;
            }
            if f.is_binary {
                if let Ok(bytes) = base64::Engine::decode(
                    &base64::engine::general_purpose::STANDARD,
                    f.content.trim(),
                ) {
                    tokio::fs::write(&target, bytes)
                        .await
                        .map_err(|e| AppError::Internal(format!("Failed writing file: {e}")))?;
                }
            } else {
                tokio::fs::write(&target, f.content.as_bytes())
                    .await
                    .map_err(|e| AppError::Internal(format!("Failed writing file: {e}")))?;
            }
        }

        return Ok(guard);
    }

    let run_dir = PathBuf::from("/tmp/brain-runs").join(run_id.to_string());
    tokio::fs::create_dir_all(&run_dir)
        .await
        .map_err(|e| AppError::Internal(format!("Failed creating run workdir: {e}")))?;
    Ok(WorkingDirGuard {
        path: run_dir,
        cleanup_temp: true,
    })
}

// =============================================================================
// Cancellation Registry Guard
// =============================================================================

struct CancelRegistryGuard {
    cancels: Arc<RwLock<HashMap<Uuid, watch::Sender<bool>>>>,
    run_id: Uuid,
}

impl Drop for CancelRegistryGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.cancels.try_write() {
            guard.remove(&self.run_id);
        } else {
            let cancels = self.cancels.clone();
            let run_id = self.run_id;
            tokio::spawn(async move {
                cancels.write().await.remove(&run_id);
            });
        }
    }
}

// =============================================================================
// Node Execution Helpers (Graph-First Retrieval, Shell, CLI, Store Memory)
// =============================================================================

#[derive(sqlx::FromRow)]
struct GraphFileRow {
    id: Uuid,
    file_path: String,
    language: String,
    line_count: i32,
    graph_node_id: Option<Uuid>,
    content: String,
}

#[derive(sqlx::FromRow)]
struct GraphSymbolRow {
    id: Uuid,
    file_path: String,
    symbol_name: String,
    qualified_name: String,
    symbol_kind: String,
    language: String,
    signature: String,
    start_line: i32,
    end_line: i32,
    exported: bool,
    graph_node_id: Option<Uuid>,
}

#[derive(sqlx::FromRow)]
struct GraphEdgeBriefRow {
    id: Uuid,
    source_id: Uuid,
    source_name: String,
    source_type: String,
    target_id: Uuid,
    target_name: String,
    target_type: String,
    relation: String,
    weight: f32,
}

#[derive(sqlx::FromRow)]
struct GraphNodeBriefRow {
    id: Uuid,
    name: String,
    node_type: String,
    description: String,
}

fn extract_prompt_keywords(prompt: &str) -> Vec<String> {
    const STOP: &[&str] = &[
        "the", "and", "for", "with", "from", "this", "that", "into", "your", "about", "what",
        "when", "where", "which", "have", "has", "will", "are", "was", "were", "can", "could",
        "should", "would", "review", "analyze", "inspect", "check", "find", "code", "file",
        "files", "workspace", "project", "using", "graph", "only", "please", "summarize",
    ];
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for tok in prompt.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '.' && c != '/') {
        let trimmed = tok.trim_matches(|c: char| c == '.' || c == '/');
        if trimmed.len() < 3 {
            continue;
        }
        let lower = trimmed.to_lowercase();
        if STOP.contains(&lower.as_str()) {
            continue;
        }
        if seen.insert(lower) {
            out.push(trimmed.to_string());
            if out.len() >= 8 {
                break;
            }
        }
    }
    out
}

fn truncate_str(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...(truncated)", &s[..end])
}

fn find_executable_in_path(bin: &str) -> Option<PathBuf> {
    let trimmed = bin.trim();
    if trimmed.is_empty() {
        return None;
    }
    let p = FsPath::new(trimmed);
    if p.components().count() > 1 {
        return if p.is_file() {
            Some(p.to_path_buf())
        } else {
            None
        };
    }
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(trimmed);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

async fn execute_graph_query_node(
    state: &AppState,
    run: &TaskRun,
    config: &Value,
    input_data: &Value,
) -> AppResult<(Value, String, i32, i32)> {
    let ws_id = config
        .get("workspace_id")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .or(run.workspace_id);
    let proj_id = config
        .get("project_id")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .or(run.project_id);

    let query_text = config
        .get("query")
        .or_else(|| config.get("q"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(run.prompt.trim());

    let file_path_filter = config
        .get("file_path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let symbol_name_filter = config
        .get("symbol_name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let hops = config
        .get("hops")
        .and_then(|v| v.as_i64())
        .unwrap_or(1)
        .clamp(1, 3) as i32;
    let limit = config
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(25)
        .clamp(1, 100);

    let keywords = if let Some(sym) = symbol_name_filter {
        vec![sym.to_string()]
    } else if !query_text.is_empty() {
        extract_prompt_keywords(query_text)
    } else {
        vec![]
    };

    let primary_like = keywords
        .first()
        .map(|k| format!("%{}%", escape_like_pattern(k)));
    let file_like = file_path_filter.map(|p| format!("%{}%", escape_like_pattern(p)));

    // 1. Query code symbols from Postgres graph
    let mut symbols = sqlx::query_as::<_, GraphSymbolRow>(
        r#"
        SELECT id, file_path, symbol_name, qualified_name, symbol_kind,
               language, signature, start_line, end_line, exported, graph_node_id
        FROM code_symbols
        WHERE ($1::uuid IS NULL OR workspace_id = $1)
          AND ($2::uuid IS NULL OR project_id = $2)
          AND ($3::text IS NULL OR file_path ILIKE $3 ESCAPE '\')
          AND ($4::text IS NULL OR symbol_name ILIKE $4 ESCAPE '\' OR qualified_name ILIKE $4 ESCAPE '\' OR signature ILIKE $4 ESCAPE '\' OR file_path ILIKE $4 ESCAPE '\')
        ORDER BY exported DESC, file_path ASC, start_line ASC
        LIMIT $5
        "#,
    )
    .bind(ws_id)
    .bind(proj_id)
    .bind(&file_like)
    .bind(&primary_like)
    .bind(limit)
    .fetch_all(&state.pool)
    .await?;

    // If keyword didn't match symbols directly, broaden within workspace/project
    if symbols.is_empty() && primary_like.is_some() {
        symbols = sqlx::query_as::<_, GraphSymbolRow>(
            r#"
            SELECT id, file_path, symbol_name, qualified_name, symbol_kind,
                   language, signature, start_line, end_line, exported, graph_node_id
            FROM code_symbols
            WHERE ($1::uuid IS NULL OR workspace_id = $1)
              AND ($2::uuid IS NULL OR project_id = $2)
              AND ($3::text IS NULL OR file_path ILIKE $3 ESCAPE '\')
            ORDER BY exported DESC, file_path ASC, start_line ASC
            LIMIT $4
            "#,
        )
        .bind(ws_id)
        .bind(proj_id)
        .bind(&file_like)
        .bind(limit)
        .fetch_all(&state.pool)
        .await?;
    }

    // 2. Query workspace_files + code_blobs from Postgres
    let mut files = sqlx::query_as::<_, GraphFileRow>(
        r#"
        SELECT wf.id, wf.file_path, wf.language, wf.line_count, wf.graph_node_id, cb.content
        FROM workspace_files wf
        JOIN code_blobs cb ON cb.hash = wf.blob_hash
        WHERE wf.is_deleted = false
          AND ($1::uuid IS NULL OR wf.workspace_id = $1)
          AND ($2::uuid IS NULL OR wf.project_id = $2)
          AND ($3::text IS NULL OR wf.file_path ILIKE $3 ESCAPE '\')
          AND ($4::text IS NULL OR wf.file_path ILIKE $4 ESCAPE '\' OR cb.content ILIKE $4 ESCAPE '\')
        ORDER BY wf.updated_at DESC
        LIMIT $5
        "#,
    )
    .bind(ws_id)
    .bind(proj_id)
    .bind(&file_like)
    .bind(&primary_like)
    .bind(limit.min(20))
    .fetch_all(&state.pool)
    .await?;

    if files.is_empty() && primary_like.is_some() {
        files = sqlx::query_as::<_, GraphFileRow>(
            r#"
            SELECT wf.id, wf.file_path, wf.language, wf.line_count, wf.graph_node_id, cb.content
            FROM workspace_files wf
            JOIN code_blobs cb ON cb.hash = wf.blob_hash
            WHERE wf.is_deleted = false
              AND ($1::uuid IS NULL OR wf.workspace_id = $1)
              AND ($2::uuid IS NULL OR wf.project_id = $2)
              AND ($3::text IS NULL OR wf.file_path ILIKE $3 ESCAPE '\')
            ORDER BY wf.updated_at DESC
            LIMIT $4
            "#,
        )
        .bind(ws_id)
        .bind(proj_id)
        .bind(&file_like)
        .bind(limit.min(20))
        .fetch_all(&state.pool)
        .await?;
    }

    // 3. Collect seed graph_node_ids and traverse edges up to `hops`
    let mut seed_ids: Vec<Uuid> = Vec::new();
    for f in &files {
        if let Some(gid) = f.graph_node_id {
            seed_ids.push(gid);
        }
    }
    for s in &symbols {
        if let Some(gid) = s.graph_node_id {
            seed_ids.push(gid);
        }
    }
    seed_ids.sort();
    seed_ids.dedup();

    let mut graph_nodes: Vec<GraphNodeBriefRow> = Vec::new();
    let mut graph_edges: Vec<GraphEdgeBriefRow> = Vec::new();

    if !seed_ids.is_empty() {
        let traversed_ids: Vec<Uuid> = sqlx::query_scalar(
            r#"
            WITH RECURSIVE walk AS (
                SELECT unnest($1::uuid[]) AS node_id, 0 AS depth
                UNION
                SELECT CASE WHEN ge.source_id = w.node_id THEN ge.target_id ELSE ge.source_id END,
                       w.depth + 1
                FROM walk w
                JOIN graph_edges ge ON ge.source_id = w.node_id OR ge.target_id = w.node_id
                WHERE w.depth < $2
            )
            SELECT DISTINCT node_id FROM walk LIMIT 80
            "#,
        )
        .bind(&seed_ids)
        .bind(hops)
        .fetch_all(&state.pool)
        .await?;

        if !traversed_ids.is_empty() {
            graph_nodes = sqlx::query_as::<_, GraphNodeBriefRow>(
                "SELECT id, name, node_type, description FROM graph_nodes WHERE id = ANY($1) ORDER BY mention_count DESC LIMIT 80",
            )
            .bind(&traversed_ids)
            .fetch_all(&state.pool)
            .await?;

            graph_edges = sqlx::query_as::<_, GraphEdgeBriefRow>(
                r#"
                SELECT ge.id, ge.source_id, sn.name AS source_name, sn.node_type AS source_type,
                       ge.target_id, tn.name AS target_name, tn.node_type AS target_type,
                       ge.relation, ge.weight
                FROM graph_edges ge
                JOIN graph_nodes sn ON sn.id = ge.source_id
                JOIN graph_nodes tn ON tn.id = ge.target_id
                WHERE ge.source_id = ANY($1) AND ge.target_id = ANY($1)
                ORDER BY ge.weight DESC
                LIMIT 120
                "#,
            )
            .bind(&traversed_ids)
            .fetch_all(&state.pool)
            .await?;
        }
    }

    let graph_hits = (files.len() + symbols.len() + graph_nodes.len() + graph_edges.len()) as i32;
    let summary = format!(
        "Graph query matched {} file(s), {} symbol(s), {} graph node(s), {} edge(s) (0 disk reads)",
        files.len(),
        symbols.len(),
        graph_nodes.len(),
        graph_edges.len()
    );

    let files_json: Vec<Value> = files
        .iter()
        .map(|f| {
            json!({
                "id": f.id,
                "file_path": f.file_path,
                "language": f.language,
                "line_count": f.line_count,
                "graph_node_id": f.graph_node_id,
                "content_preview": truncate_str(&f.content, 2000),
            })
        })
        .collect();

    let symbols_json: Vec<Value> = symbols
        .iter()
        .map(|s| {
            json!({
                "id": s.id,
                "file_path": s.file_path,
                "symbol_name": s.symbol_name,
                "qualified_name": s.qualified_name,
                "symbol_kind": s.symbol_kind,
                "language": s.language,
                "signature": s.signature,
                "start_line": s.start_line,
                "end_line": s.end_line,
                "exported": s.exported,
                "graph_node_id": s.graph_node_id,
            })
        })
        .collect();

    let nodes_json: Vec<Value> = graph_nodes
        .iter()
        .map(|n| {
            json!({
                "id": n.id,
                "name": n.name,
                "node_type": n.node_type,
                "description": n.description,
            })
        })
        .collect();

    let edges_json: Vec<Value> = graph_edges
        .iter()
        .map(|e| {
            json!({
                "id": e.id,
                "source_id": e.source_id,
                "source_name": e.source_name,
                "source_type": e.source_type,
                "target_id": e.target_id,
                "target_name": e.target_name,
                "target_type": e.target_type,
                "relation": e.relation,
                "weight": e.weight,
            })
        })
        .collect();

    let upstream_keys: Vec<String> = input_data
        .get("upstream")
        .and_then(|v| v.as_object())
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();

    let output = json!({
        "summary": summary,
        "query": query_text,
        "graph_hits": graph_hits,
        "disk_reads": 0,
        "upstream_keys": upstream_keys,
        "files": files_json,
        "symbols": symbols_json,
        "graph_nodes": nodes_json,
        "edges": edges_json,
    });

    Ok((output, summary.clone(), graph_hits, 0))
}

async fn execute_agent_task_node(
    state: &AppState,
    run: &TaskRun,
    config: &Value,
    input_data: &Value,
    working_dir_cache: &tokio::sync::Mutex<Option<WorkingDirGuard>>,
) -> AppResult<(Value, String, i32, i32)> {
    let ws_id = config
        .get("workspace_id")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .or(run.workspace_id);
    let proj_id = config
        .get("project_id")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .or(run.project_id);

    let agent_type = config
        .get("agent_type")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&run.agent_type)
        .to_lowercase();

    let prompt = config
        .get("prompt")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(run.prompt.trim())
        .to_string();

    let allow_disk_fallback = config
        .get("allow_disk_fallback")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let fallback_to_builtin = config
        .get("fallback_to_builtin")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let explicit_command = config
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let requested_paths: Vec<String> = config
        .get("file_paths")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    // 1. Graph-First Retrieval from Postgres (workspace_files + code_blobs + code_symbols + graph_edges)
    let mut retrieved_files: Vec<GraphFileRow> = Vec::new();
    let mut seen_file_paths: HashSet<String> = HashSet::new();

    if !requested_paths.is_empty() && (ws_id.is_some() || proj_id.is_some()) {
        let exact_files = sqlx::query_as::<_, GraphFileRow>(
            r#"
            SELECT wf.id, wf.file_path, wf.language, wf.line_count, wf.graph_node_id, cb.content
            FROM workspace_files wf
            JOIN code_blobs cb ON cb.hash = wf.blob_hash
            WHERE wf.is_deleted = false
              AND ($1::uuid IS NULL OR wf.workspace_id = $1)
              AND ($2::uuid IS NULL OR wf.project_id = $2)
              AND wf.file_path = ANY($3)
            ORDER BY wf.file_path ASC
            "#,
        )
        .bind(ws_id)
        .bind(proj_id)
        .bind(&requested_paths)
        .fetch_all(&state.pool)
        .await?;

        for f in exact_files {
            if seen_file_paths.insert(f.file_path.clone()) {
                retrieved_files.push(f);
            }
        }
    }

    // Keyword/workspace retrieval if no explicit paths or to supplement prompt context
    if retrieved_files.is_empty() && (ws_id.is_some() || proj_id.is_some()) {
        let keywords = extract_prompt_keywords(&prompt);
        let first_like = keywords
            .first()
            .map(|k| format!("%{}%", escape_like_pattern(k)));

        let kw_files = sqlx::query_as::<_, GraphFileRow>(
            r#"
            SELECT wf.id, wf.file_path, wf.language, wf.line_count, wf.graph_node_id, cb.content
            FROM workspace_files wf
            JOIN code_blobs cb ON cb.hash = wf.blob_hash
            WHERE wf.is_deleted = false
              AND ($1::uuid IS NULL OR wf.workspace_id = $1)
              AND ($2::uuid IS NULL OR wf.project_id = $2)
              AND ($3::text IS NULL OR wf.file_path ILIKE $3 ESCAPE '\' OR cb.content ILIKE $3 ESCAPE '\')
            ORDER BY wf.updated_at DESC
            LIMIT 12
            "#,
        )
        .bind(ws_id)
        .bind(proj_id)
        .bind(&first_like)
        .fetch_all(&state.pool)
        .await?;

        for f in kw_files {
            if seen_file_paths.insert(f.file_path.clone()) {
                retrieved_files.push(f);
            }
        }

        if retrieved_files.is_empty() && first_like.is_some() {
            let all_ws_files = sqlx::query_as::<_, GraphFileRow>(
                r#"
                SELECT wf.id, wf.file_path, wf.language, wf.line_count, wf.graph_node_id, cb.content
                FROM workspace_files wf
                JOIN code_blobs cb ON cb.hash = wf.blob_hash
                WHERE wf.is_deleted = false
                  AND ($1::uuid IS NULL OR wf.workspace_id = $1)
                  AND ($2::uuid IS NULL OR wf.project_id = $2)
                ORDER BY wf.updated_at DESC
                LIMIT 12
                "#,
            )
            .bind(ws_id)
            .bind(proj_id)
            .fetch_all(&state.pool)
            .await?;

            for f in all_ws_files {
                if seen_file_paths.insert(f.file_path.clone()) {
                    retrieved_files.push(f);
                }
            }
        }
    }

    let file_ids: Vec<Uuid> = retrieved_files.iter().map(|f| f.id).collect();
    let symbols: Vec<GraphSymbolRow> = if !file_ids.is_empty() {
        sqlx::query_as::<_, GraphSymbolRow>(
            r#"
            SELECT id, file_path, symbol_name, qualified_name, symbol_kind,
                   language, signature, start_line, end_line, exported, graph_node_id
            FROM code_symbols
            WHERE file_id = ANY($1)
            ORDER BY file_path ASC, start_line ASC
            LIMIT 100
            "#,
        )
        .bind(&file_ids)
        .fetch_all(&state.pool)
        .await?
    } else if ws_id.is_some() || proj_id.is_some() {
        sqlx::query_as::<_, GraphSymbolRow>(
            r#"
            SELECT id, file_path, symbol_name, qualified_name, symbol_kind,
                   language, signature, start_line, end_line, exported, graph_node_id
            FROM code_symbols
            WHERE ($1::uuid IS NULL OR workspace_id = $1)
              AND ($2::uuid IS NULL OR project_id = $2)
            ORDER BY exported DESC, start_line ASC
            LIMIT 50
            "#,
        )
        .bind(ws_id)
        .bind(proj_id)
        .fetch_all(&state.pool)
        .await?
    } else {
        vec![]
    };

    let mut graph_node_ids: Vec<Uuid> = retrieved_files
        .iter()
        .filter_map(|f| f.graph_node_id)
        .chain(symbols.iter().filter_map(|s| s.graph_node_id))
        .collect();
    graph_node_ids.sort();
    graph_node_ids.dedup();

    let dependencies: Vec<GraphEdgeBriefRow> = if !graph_node_ids.is_empty() {
        sqlx::query_as::<_, GraphEdgeBriefRow>(
            r#"
            SELECT ge.id, ge.source_id, sn.name AS source_name, sn.node_type AS source_type,
                   ge.target_id, tn.name AS target_name, tn.node_type AS target_type,
                   ge.relation, ge.weight
            FROM graph_edges ge
            JOIN graph_nodes sn ON sn.id = ge.source_id
            JOIN graph_nodes tn ON tn.id = ge.target_id
            WHERE ge.source_id = ANY($1) OR ge.target_id = ANY($1)
            ORDER BY ge.weight DESC
            LIMIT 80
            "#,
        )
        .bind(&graph_node_ids)
        .fetch_all(&state.pool)
        .await?
    } else {
        vec![]
    };

    let graph_hits = (retrieved_files.len() + symbols.len()) as i32;
    let mut disk_reads: i32 = 0;

    // 2. Disk Fallback ONLY if allow_disk_fallback == true AND requested file_path missing from graph
    let mut disk_fallback_files: Vec<Value> = Vec::new();
    if allow_disk_fallback && !requested_paths.is_empty() {
        let missing: Vec<String> = requested_paths
            .iter()
            .filter(|p| !seen_file_paths.contains(*p))
            .cloned()
            .collect();

        if !missing.is_empty() {
            let mut guard = working_dir_cache.lock().await;
            if guard.is_none() {
                *guard = Some(resolve_working_dir(&state.pool, ws_id, run.id).await?);
            }
            let base_dir = guard.as_ref().unwrap().path.clone();
            drop(guard);

            for rel_str in missing {
                let rel = validate_safe_rel_path(&rel_str)?;
                let full_path = base_dir.join(&rel);
                if full_path.is_file() {
                    let content = tokio::fs::read_to_string(&full_path)
                        .await
                        .map_err(|e| AppError::Internal(format!("Disk fallback read failed: {e}")))?;
                    disk_reads += 1;
                    disk_fallback_files.push(json!({
                        "file_path": rel_str,
                        "source": "disk_fallback",
                        "content_preview": truncate_str(&content, 4000),
                    }));
                }
            }
        }
    }

    let graph_context_json = json!({
        "workspace_id": ws_id,
        "project_id": proj_id,
        "graph_hits": graph_hits,
        "disk_reads": disk_reads,
        "files": retrieved_files.iter().map(|f| json!({
            "file_path": f.file_path,
            "language": f.language,
            "line_count": f.line_count,
            "content": truncate_str(&f.content, 4000),
        })).collect::<Vec<_>>(),
        "symbols": symbols.iter().map(|s| json!({
            "file_path": s.file_path,
            "symbol_name": s.symbol_name,
            "qualified_name": s.qualified_name,
            "symbol_kind": s.symbol_kind,
            "signature": s.signature,
            "start_line": s.start_line,
            "end_line": s.end_line,
        })).collect::<Vec<_>>(),
        "dependencies": dependencies.iter().map(|d| json!({
            "source": d.source_name,
            "relation": d.relation,
            "target": d.target_name,
        })).collect::<Vec<_>>(),
        "disk_fallback_files": disk_fallback_files,
    });

    // 3. External CLI / Command Execution vs. Pure In-Process `brain_graph_agent`
    let is_external_cli = matches!(agent_type.as_str(), "codex" | "claude-code" | "gemini-cli");
    let wants_shell_cmd = explicit_command.is_some() || matches!(agent_type.as_str(), "shell" | "command");

    if wants_shell_cmd || is_external_cli {
        let mut use_builtin = false;
        let cli_bin_path = if is_external_cli && explicit_command.is_none() {
            match find_executable_in_path(&agent_type) {
                Some(p) => Some(p),
                None => {
                    if fallback_to_builtin {
                        use_builtin = true;
                        None
                    } else {
                        return Err(AppError::Internal(format!(
                            "External CLI '{agent_type}' is not installed in container PATH; use agent_type='brain_graph_agent' or install/mount CLI"
                        )));
                    }
                }
            }
        } else {
            None
        };

        if !use_builtin {
            let mut guard = working_dir_cache.lock().await;
            if guard.is_none() {
                *guard = Some(resolve_working_dir(&state.pool, ws_id, run.id).await?);
            }
            let workdir = guard.as_ref().unwrap().path.clone();
            drop(guard);

            let upstream_json = serde_json::to_string(
                input_data.get("upstream").unwrap_or(&json!({})),
            )
            .unwrap_or_else(|_| "{}".to_string());
            let graph_ctx_str =
                serde_json::to_string(&graph_context_json).unwrap_or_else(|_| "{}".to_string());

            let timeout_secs = config
                .get("timeout_seconds")
                .and_then(|v| v.as_u64())
                .unwrap_or(DEFAULT_CLI_TIMEOUT_SECS)
                .clamp(1, 600);

            let mut cmd = if let Some(ref cmd_str) = explicit_command {
                let mut c = Command::new("sh");
                c.arg("-c").arg(cmd_str);
                c
            } else if let Some(ref bin_path) = cli_bin_path {
                let mut c = Command::new(bin_path);
                if !prompt.is_empty() {
                    c.arg(&prompt);
                }
                c
            } else {
                let mut c = Command::new("sh");
                c.arg("-c").arg(&prompt);
                c
            };

            cmd.current_dir(&workdir)
                .kill_on_drop(true)
                .env("BRAIN_UPSTREAM_JSON", &upstream_json)
                .env("BRAIN_GRAPH_CONTEXT_JSON", &graph_ctx_str)
                .env("BRAIN_RUN_ID", run.id.to_string())
                .env("BRAIN_PROMPT", &prompt);
            if let Some(w) = ws_id {
                cmd.env("BRAIN_WORKSPACE_ID", w.to_string());
            }

            let child_out = tokio::time::timeout(
                std::time::Duration::from_secs(timeout_secs),
                cmd.output(),
            )
            .await
            .map_err(|_| {
                AppError::Internal(format!(
                    "Agent command timed out after {timeout_secs}s"
                ))
            })?
            .map_err(|e| AppError::Internal(format!("Failed spawning agent process: {e}")))?;

            let stdout = truncate_str(&String::from_utf8_lossy(&child_out.stdout), MAX_OUTPUT_BYTES);
            let stderr = truncate_str(&String::from_utf8_lossy(&child_out.stderr), MAX_OUTPUT_BYTES);
            let exit_code = child_out.status.code().unwrap_or(-1);

            if !child_out.status.success() {
                return Err(AppError::Internal(format!(
                    "Agent command exited with status {exit_code}: {}",
                    if stderr.trim().is_empty() { &stdout } else { &stderr }
                )));
            }

            let summary = format!(
                "Executed '{}' (exit 0, graph_hits={}, disk_reads={})",
                explicit_command.as_deref().unwrap_or(&agent_type),
                graph_hits,
                disk_reads
            );
            let output = json!({
                "summary": summary,
                "agent_type": agent_type,
                "exit_code": exit_code,
                "stdout": stdout,
                "stderr": stderr,
                "graph_hits": graph_hits,
                "disk_reads": disk_reads,
                "context_source": if disk_reads > 0 { "graph_with_disk_fallback" } else { "graph_first" },
            });
            let logs = format!("{stdout}\n{stderr}").trim().to_string();
            return Ok((output, logs, graph_hits, disk_reads));
        }
    }

    // Pure in-process `brain_graph_agent` execution (no shell, no disk reads unless fallback used)
    let file_list: Vec<String> = retrieved_files.iter().map(|f| f.file_path.clone()).collect();
    let symbol_names: Vec<String> = symbols
        .iter()
        .take(25)
        .map(|s| format!("{} ({} in {}:{})", s.qualified_name, s.symbol_kind, s.file_path, s.start_line))
        .collect();
    let upstream_keys: Vec<String> = input_data
        .get("upstream")
        .and_then(|v| v.as_object())
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();

    let summary = format!(
        "brain_graph_agent analyzed {} file(s) and {} symbol(s) from Brain graph (graph_hits={}, disk_reads={})",
        retrieved_files.len(),
        symbols.len(),
        graph_hits,
        disk_reads
    );

    let response_text = format!(
        "Prompt: {}\nFiles from graph ({}): {}\nKey symbols ({}): {}\nDependencies: {}\nUpstream inputs: {}",
        prompt,
        file_list.len(),
        if file_list.is_empty() { "none".to_string() } else { file_list.join(", ") },
        symbols.len(),
        if symbol_names.is_empty() { "none".to_string() } else { symbol_names.join("; ") },
        dependencies.len(),
        if upstream_keys.is_empty() { "none".to_string() } else { upstream_keys.join(", ") },
    );

    let output = json!({
        "summary": summary,
        "agent_type": "brain_graph_agent",
        "prompt": prompt,
        "context_source": if disk_reads > 0 { "graph_with_disk_fallback" } else { "graph_only" },
        "graph_hits": graph_hits,
        "disk_reads": disk_reads,
        "files_analyzed": file_list,
        "symbols_count": symbols.len(),
        "dependencies_count": dependencies.len(),
        "upstream_keys": upstream_keys,
        "response": response_text,
        "graph_context": graph_context_json,
    });

    Ok((output, response_text, graph_hits, disk_reads))
}

async fn execute_shell_cmd_node(
    pool: &PgPool,
    run: &TaskRun,
    config: &Value,
    input_data: &Value,
    working_dir_cache: &tokio::sync::Mutex<Option<WorkingDirGuard>>,
) -> AppResult<(Value, String, i32, i32)> {
    let command_str = config
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("shell_cmd node requires non-empty config.command".into())
        })?;

    let ws_id = config
        .get("workspace_id")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .or(run.workspace_id);

    let mut guard = working_dir_cache.lock().await;
    if guard.is_none() {
        *guard = Some(resolve_working_dir(pool, ws_id, run.id).await?);
    }
    let workdir = guard.as_ref().unwrap().path.clone();
    drop(guard);

    let upstream_json =
        serde_json::to_string(input_data.get("upstream").unwrap_or(&json!({})))
            .unwrap_or_else(|_| "{}".to_string());

    let timeout_secs = config
        .get("timeout_seconds")
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_SHELL_TIMEOUT_SECS)
        .clamp(1, 600);

    let mut cmd = Command::new("sh");
    cmd.arg("-c")
        .arg(command_str)
        .current_dir(&workdir)
        .kill_on_drop(true)
        .env("BRAIN_UPSTREAM_JSON", &upstream_json)
        .env("BRAIN_RUN_ID", run.id.to_string())
        .env("BRAIN_PROMPT", &run.prompt);
    if let Some(w) = ws_id {
        cmd.env("BRAIN_WORKSPACE_ID", w.to_string());
    }

    let out = tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), cmd.output())
        .await
        .map_err(|_| AppError::Internal(format!("shell_cmd timed out after {timeout_secs}s")))?
        .map_err(|e| AppError::Internal(format!("Failed spawning shell_cmd: {e}")))?;

    let stdout = truncate_str(&String::from_utf8_lossy(&out.stdout), MAX_OUTPUT_BYTES);
    let stderr = truncate_str(&String::from_utf8_lossy(&out.stderr), MAX_OUTPUT_BYTES);
    let exit_code = out.status.code().unwrap_or(-1);

    if !out.status.success() {
        return Err(AppError::Internal(format!(
            "shell_cmd failed (exit {exit_code}): {}",
            if stderr.trim().is_empty() { &stdout } else { &stderr }
        )));
    }

    let summary = format!("shell_cmd completed (exit 0)");
    let logs = format!("{stdout}\n{stderr}").trim().to_string();
    let output = json!({
        "summary": summary,
        "exit_code": exit_code,
        "stdout": stdout,
        "stderr": stderr,
    });

    Ok((output, logs, 0, 0))
}

async fn execute_store_memory_node(
    state: &AppState,
    run: &TaskRun,
    node_key: &str,
    config: &Value,
    input_data: &Value,
) -> AppResult<(Value, String, i32, i32)> {
    let topic = config
        .get("topic")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("agent-runs")
        .to_string();

    let source_agent = config
        .get("source_agent")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&run.agent_type)
        .to_string();

    let thread_title = config
        .get("thread_title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("Run: {}", run.title));

    let upstream_val = input_data.get("upstream").cloned().unwrap_or_else(|| json!({}));
    let mut parts: Vec<String> = Vec::new();
    if let Some(explicit) = config
        .get("content")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        parts.push(explicit.to_string());
    }
    if !run.prompt.trim().is_empty() {
        parts.push(format!("Task prompt: {}", run.prompt.trim()));
    }
    if let Some(map) = upstream_val.as_object() {
        for (k, v) in map {
            let s = v
                .get("summary")
                .and_then(|x| x.as_str())
                .or_else(|| v.get("response").and_then(|x| x.as_str()))
                .or_else(|| v.get("stdout").and_then(|x| x.as_str()))
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| truncate_str(&v.to_string(), 1000));
            parts.push(format!("[{k}] {s}"));
        }
    }
    let content = if parts.is_empty() {
        format!("Completed task run '{}'", run.title)
    } else {
        parts.join("\n\n")
    };

    let summary = config
        .get("summary")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("Agent run '{}' persisted memory", run.title));

    let res = store_turn(
        state,
        StoreTurnInput {
            source_agent,
            topic,
            user_message: None,
            assistant_message: None,
            content: Some(content),
            role: Some("assistant".to_string()),
            thread_id: None,
            thread_title: Some(thread_title),
            date: None,
            model: None,
            summary: Some(summary.clone()),
            tags: vec!["agent-run".to_string(), node_key.to_string()],
            is_private: false,
            pinned: false,
            handoff: Some(HandoffInput {
                current_goal: Some(run.title.clone()),
                key_decisions: None,
                open_next_steps: None,
                summary: Some(summary.clone()),
            }),
            entities: vec![],
            relations: vec![],
            metadata: Some(json!({
                "run_id": run.id,
                "node_key": node_key,
                "workflow_id": run.workflow_id,
                "schedule_id": run.schedule_id,
            })),
            memory_type: Some("agent_run".to_string()),
            source_connector_id: None,
            external_id: Some(format!("task_run:{}:{}", run.id, node_key)),
            project_id: run.project_id,
            workspace_id: run.workspace_id,
        },
    )
    .await?;

    let output = json!({
        "summary": summary,
        "thread_id": res.thread_id,
        "topic_id": res.topic_id,
        "memory_ids": res.memory_ids,
        "memory_type": "agent_run",
    });

    Ok((output, summary, 0, 0))
}

// =============================================================================
// DAG Execution Engine (`execute_task_run`)
// =============================================================================

#[derive(Debug)]
struct NodeExecOutcome {
    node_key: String,
    result: AppResult<(Value, String, i32, i32)>,
}

fn propagate_skips_fixed_point(
    statuses: &mut HashMap<String, String>,
    deps_by_key: &HashMap<String, Vec<String>>,
) -> Vec<String> {
    let mut newly_skipped = Vec::new();
    loop {
        let mut changed = false;
        let pending_keys: Vec<String> = statuses
            .iter()
            .filter_map(|(k, s)| if s == "pending" { Some(k.clone()) } else { None })
            .collect();

        for key in pending_keys {
            if let Some(deps) = deps_by_key.get(&key) {
                let upstream_bad = deps.iter().any(|d| {
                    matches!(
                        statuses.get(d).map(String::as_str),
                        Some("failed") | Some("skipped")
                    )
                });
                if upstream_bad {
                    statuses.insert(key.clone(), "skipped".to_string());
                    newly_skipped.push(key);
                    changed = true;
                }
            }
        }

        if !changed {
            break;
        }
    }
    newly_skipped
}

pub async fn execute_task_run(state: Arc<AppState>, run_id: Uuid) {
    let (cancel_tx, mut cancel_rx) = watch::channel(false);
    {
        state.task_cancels.write().await.insert(run_id, cancel_tx);
    }
    let _cancel_guard = CancelRegistryGuard {
        cancels: state.task_cancels.clone(),
        run_id,
    };

    let run = match sqlx::query_as::<_, TaskRun>("SELECT * FROM task_runs WHERE id = $1")
        .bind(run_id)
        .fetch_optional(&state.pool)
        .await
    {
        Ok(Some(r)) => r,
        Ok(None) => return,
        Err(e) => {
            tracing::error!(error = %e, %run_id, "Failed loading task_run for execution");
            return;
        }
    };

    if run.status == "cancelled" {
        return;
    }

    let nodes = match sqlx::query_as::<_, TaskRunNode>(
        "SELECT * FROM task_run_nodes WHERE run_id = $1 ORDER BY node_key ASC",
    )
    .bind(run_id)
    .fetch_all(&state.pool)
    .await
    {
        Ok(n) => n,
        Err(e) => {
            tracing::error!(error = %e, %run_id, "Failed loading task_run_nodes");
            let _ = sqlx::query(
                "UPDATE task_runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1",
            )
            .bind(run_id)
            .bind(format!("Failed loading nodes: {e}"))
            .execute(&state.pool)
            .await;
            return;
        }
    };

    let _ = sqlx::query(
        "UPDATE task_runs SET status = 'running', started_at = COALESCE(started_at, now()) WHERE id = $1",
    )
    .bind(run_id)
    .execute(&state.pool)
    .await;

    record_and_broadcast(
        &state.pool,
        &state.ws,
        "task_run_updated",
        &run.agent_type,
        &format!("Task run '{}' started", run.title),
        json!({
            "run_id": run_id,
            "status": "running",
            "run_kind": run.run_kind,
            "workspace_id": run.workspace_id,
            "project_id": run.project_id,
        }),
    )
    .await;

    let semaphore = Arc::new(Semaphore::new(MAX_PARALLEL_NODES));
    let working_dir_cache = Arc::new(tokio::sync::Mutex::new(None::<WorkingDirGuard>));
    let mut join_set: JoinSet<NodeExecOutcome> = JoinSet::new();

    let mut statuses: HashMap<String, String> = HashMap::with_capacity(nodes.len());
    let mut node_map: HashMap<String, TaskRunNode> = HashMap::with_capacity(nodes.len());
    let mut deps_by_key: HashMap<String, Vec<String>> = HashMap::with_capacity(nodes.len());
    let mut outputs_by_key: BTreeMap<String, Value> = BTreeMap::new();
    let mut logs_by_key: BTreeMap<String, String> = BTreeMap::new();

    for n in nodes {
        statuses.insert(n.node_key.clone(), n.status.clone());
        deps_by_key.insert(n.node_key.clone(), n.depends_on.clone());
        node_map.insert(n.node_key.clone(), n);
    }

    let workflow_input = run.output.get("input").cloned().unwrap_or_else(|| json!({}));
    let mut total_graph_hits: i32 = 0;
    let mut total_disk_reads: i32 = 0;
    let mut first_error: Option<String> = None;
    let mut was_cancelled = *cancel_rx.borrow();

    let run_arc = Arc::new(run.clone());

    loop {
        if *cancel_rx.borrow() {
            was_cancelled = true;
            join_set.abort_all();
            while join_set.join_next().await.is_some() {}
            break;
        }

        // 1. Transitively skip any pending node whose upstream failed or was skipped (fixed-point)
        let newly_skipped = propagate_skips_fixed_point(&mut statuses, &deps_by_key);
        for key in &newly_skipped {
            let _ = sqlx::query(
                "UPDATE task_run_nodes SET status = 'skipped', error = 'upstream_failed', finished_at = now() WHERE run_id = $1 AND node_key = $2",
            )
            .bind(run_id)
            .bind(key)
            .execute(&state.pool)
            .await;
        }

        // 2. Spawn all pending nodes whose dependencies are all completed
        let ready_keys: Vec<String> = statuses
            .iter()
            .filter_map(|(k, s)| if s == "pending" { Some(k.clone()) } else { None })
            .filter(|k| {
                node_map[k]
                    .depends_on
                    .iter()
                    .all(|d| statuses.get(d).map(String::as_str) == Some("completed"))
            })
            .collect();

        for key in ready_keys {
            let node = node_map[&key].clone();
            let mut upstream_map = serde_json::Map::new();
            for dep in &node.depends_on {
                if let Some(out) = outputs_by_key.get(dep) {
                    upstream_map.insert(dep.clone(), out.clone());
                }
            }
            let input_data = json!({
                "prompt": run_arc.prompt,
                "input": workflow_input,
                "upstream": Value::Object(upstream_map),
            });

            statuses.insert(key.clone(), "running".to_string());
            let _ = sqlx::query(
                "UPDATE task_run_nodes SET status = 'running', input_data = $3, started_at = now() WHERE run_id = $1 AND node_key = $2",
            )
            .bind(run_id)
            .bind(&key)
            .bind(&input_data)
            .execute(&state.pool)
            .await;

            let state_c = state.clone();
            let run_c = run_arc.clone();
            let sem_c = semaphore.clone();
            let wdir_c = working_dir_cache.clone();

            join_set.spawn(async move {
                let _permit = sem_c.acquire_owned().await.ok();
                let res = match node.node_type.as_str() {
                    "graph_query" => {
                        execute_graph_query_node(&state_c, &run_c, &node.config, &input_data).await
                    }
                    "agent_task" => {
                        execute_agent_task_node(&state_c, &run_c, &node.config, &input_data, &wdir_c)
                            .await
                    }
                    "shell_cmd" => {
                        execute_shell_cmd_node(
                            &state_c.pool,
                            &run_c,
                            &node.config,
                            &input_data,
                            &wdir_c,
                        )
                        .await
                    }
                    "store_memory" => {
                        execute_store_memory_node(
                            &state_c,
                            &run_c,
                            &node.node_key,
                            &node.config,
                            &input_data,
                        )
                        .await
                    }
                    other => Err(AppError::BadRequest(format!(
                        "Unsupported node_type '{other}'"
                    ))),
                };
                NodeExecOutcome {
                    node_key: node.node_key,
                    result: res,
                }
            });
        }

        // Check if any nodes remain pending or running
        let any_active = statuses
            .values()
            .any(|s| s == "pending" || s == "ready" || s == "running");
        if !any_active && join_set.is_empty() {
            break;
        }

        tokio::select! {
            changed = cancel_rx.changed() => {
                if changed.is_ok() && *cancel_rx.borrow() {
                    was_cancelled = true;
                    join_set.abort_all();
                    while join_set.join_next().await.is_some() {}
                    break;
                }
            }
            joined = join_set.join_next() => {
                match joined {
                    Some(Ok(outcome)) => {
                        let key = outcome.node_key;
                        match outcome.result {
                            Ok((out_val, node_logs, gh, dr)) => {
                                statuses.insert(key.clone(), "completed".to_string());
                                total_graph_hits += gh;
                                total_disk_reads += dr;
                                outputs_by_key.insert(key.clone(), out_val.clone());
                                if !node_logs.trim().is_empty() {
                                    logs_by_key.insert(key.clone(), node_logs.clone());
                                }
                                let _ = sqlx::query(
                                    r#"
                                    UPDATE task_run_nodes
                                    SET status = 'completed', output_data = $3, logs = $4,
                                        graph_hits = $5, disk_reads = $6, finished_at = now()
                                    WHERE run_id = $1 AND node_key = $2
                                    "#,
                                )
                                .bind(run_id)
                                .bind(&key)
                                .bind(&out_val)
                                .bind(&node_logs)
                                .bind(gh)
                                .bind(dr)
                                .execute(&state.pool)
                                .await;

                                let _ = sqlx::query(
                                    "UPDATE task_runs SET graph_hits = $2, disk_reads = $3 WHERE id = $1",
                                )
                                .bind(run_id)
                                .bind(total_graph_hits)
                                .bind(total_disk_reads)
                                .execute(&state.pool)
                                .await;

                                record_and_broadcast(
                                    &state.pool,
                                    &state.ws,
                                    "task_run_updated",
                                    &run_arc.agent_type,
                                    &format!("Node '{}' completed in '{}'", key, run_arc.title),
                                    json!({
                                        "run_id": run_id,
                                        "node_key": key,
                                        "node_status": "completed",
                                        "graph_hits": total_graph_hits,
                                        "disk_reads": total_disk_reads,
                                    }),
                                )
                                .await;
                            }
                            Err(err) => {
                                let msg = err.to_string();
                                if first_error.is_none() {
                                    first_error = Some(format!("Node '{key}': {msg}"));
                                }
                                statuses.insert(key.clone(), "failed".to_string());
                                logs_by_key.insert(key.clone(), msg.clone());
                                let _ = sqlx::query(
                                    r#"
                                    UPDATE task_run_nodes
                                    SET status = 'failed', error = $3, logs = $3, finished_at = now()
                                    WHERE run_id = $1 AND node_key = $2
                                    "#,
                                )
                                .bind(run_id)
                                .bind(&key)
                                .bind(&msg)
                                .execute(&state.pool)
                                .await;

                                record_and_broadcast(
                                    &state.pool,
                                    &state.ws,
                                    "task_run_updated",
                                    &run_arc.agent_type,
                                    &format!("Node '{}' failed in '{}'", key, run_arc.title),
                                    json!({
                                        "run_id": run_id,
                                        "node_key": key,
                                        "node_status": "failed",
                                        "error": msg,
                                    }),
                                )
                                .await;
                            }
                        }
                    }
                    Some(Err(join_err)) => {
                        let msg = format!("Node task panicked/cancelled: {join_err}");
                        if first_error.is_none() {
                            first_error = Some(msg);
                        }
                    }
                    None => break,
                }
            }
        }
    }

    // Explicitly drop materialized working dir guard now
    {
        let mut guard = working_dir_cache.lock().await;
        *guard = None;
    }

    // Re-check cancellation watch before finalizing to avoid overwriting concurrent cancel
    if *cancel_rx.borrow() {
        was_cancelled = true;
    }

    let final_status = if was_cancelled {
        let _ = sqlx::query(
            "UPDATE task_run_nodes SET status = 'skipped', error = COALESCE(error, 'cancelled'), finished_at = COALESCE(finished_at, now()) WHERE run_id = $1 AND status IN ('pending', 'ready', 'running')",
        )
        .bind(run_id)
        .execute(&state.pool)
        .await;
        "cancelled"
    } else if statuses.values().any(|s| s == "failed") || first_error.is_some() {
        "failed"
    } else {
        "completed"
    };

    let result_summary = if was_cancelled {
        "Task run cancelled".to_string()
    } else if let Some(ref err) = first_error {
        format!("Failed: {err}")
    } else if let Some((_, last_out)) = outputs_by_key.iter().next_back() {
        last_out
            .get("summary")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| {
                format!(
                    "Completed {} node(s) (graph_hits={}, disk_reads={})",
                    outputs_by_key.len(),
                    total_graph_hits,
                    total_disk_reads
                )
            })
    } else {
        "Completed".to_string()
    };

    let combined_logs = logs_by_key
        .iter()
        .map(|(k, l)| format!("[{k}]\n{l}"))
        .collect::<Vec<_>>()
        .join("\n\n");

    let final_output = json!({
        "summary": result_summary,
        "nodes": outputs_by_key,
    });

    let final_error = if was_cancelled {
        Some("cancelled".to_string())
    } else {
        first_error
    };

    let update_res = sqlx::query(
        r#"
        UPDATE task_runs
        SET status = $2,
            graph_hits = $3,
            disk_reads = $4,
            result_summary = $5,
            logs = $6,
            output = $7,
            error = $8,
            finished_at = now()
        WHERE id = $1 AND status IN ('queued', 'running')
        "#,
    )
    .bind(run_id)
    .bind(final_status)
    .bind(total_graph_hits)
    .bind(total_disk_reads)
    .bind(&result_summary)
    .bind(&combined_logs)
    .bind(&final_output)
    .bind(&final_error)
    .execute(&state.pool)
    .await;

    let rows_updated = update_res.as_ref().map(|r| r.rows_affected()).unwrap_or(0);
    if rows_updated > 0 || was_cancelled {
        record_and_broadcast(
            &state.pool,
            &state.ws,
            "task_run_completed",
            &run_arc.agent_type,
            &format!("Task run '{}' {}: {}", run_arc.title, final_status, result_summary),
            json!({
                "run_id": run_id,
                "status": final_status,
                "graph_hits": total_graph_hits,
                "disk_reads": total_disk_reads,
                "result_summary": result_summary,
                "error": final_error,
            }),
        )
        .await;
    }
}

// =============================================================================
// Run Creation Helpers (Shared by REST Handlers & Scheduler)
// =============================================================================

async fn insert_task_run_from_dag(
    tx: &mut Transaction<'_, Postgres>,
    run_kind: &str,
    workflow_id: Option<Uuid>,
    schedule_id: Option<Uuid>,
    project_id: Option<Uuid>,
    workspace_id: Option<Uuid>,
    agent_type: &str,
    title: &str,
    prompt: &str,
    dag: &ValidatedDag,
    initial_input: Value,
) -> AppResult<TaskRun> {
    let run_output = json!({ "input": initial_input });
    let run = sqlx::query_as::<_, TaskRun>(
        r#"
        INSERT INTO task_runs (
            run_kind, workflow_id, schedule_id, project_id, workspace_id,
            agent_type, title, prompt, status, context_source, output
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued', 'graph_first', $9)
        RETURNING *
        "#,
    )
    .bind(run_kind)
    .bind(workflow_id)
    .bind(schedule_id)
    .bind(project_id)
    .bind(workspace_id)
    .bind(agent_type)
    .bind(title)
    .bind(prompt)
    .bind(&run_output)
    .fetch_one(&mut **tx)
    .await?;

    for node in &dag.nodes {
        sqlx::query(
            r#"
            INSERT INTO task_run_nodes (
                run_id, node_key, node_type, title, depends_on, status, config
            )
            VALUES ($1, $2, $3, $4, $5, 'pending', $6)
            "#,
        )
        .bind(run.id)
        .bind(&node.key)
        .bind(&node.node_type)
        .bind(&node.title)
        .bind(&node.depends_on)
        .bind(&node.config)
        .execute(&mut **tx)
        .await?;
    }

    Ok(run)
}

async fn create_run_for_schedule_tx(
    tx: &mut Transaction<'_, Postgres>,
    sched: &ScheduledTask,
) -> AppResult<TaskRun> {
    if let Some(wf_id) = sched.workflow_id {
        let wf = sqlx::query_as::<_, Workflow>("SELECT * FROM workflows WHERE id = $1")
            .bind(wf_id)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(|| {
                AppError::NotFound(format!("Scheduled workflow {wf_id} no longer exists"))
            })?;
        let dag = parse_and_validate_graph_spec(&wf.graph_spec)?;
        let prompt = sched
            .task_template
            .get("prompt")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let title = sched
            .task_template
            .get("title")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("{} (scheduled)", wf.name));
        let proj = sched.project_id.or(wf.project_id);
        let ws = sched.workspace_id.or(wf.workspace_id);
        insert_task_run_from_dag(
            tx,
            "workflow",
            Some(wf.id),
            Some(sched.id),
            proj,
            ws,
            "workflow",
            &title,
            &prompt,
            &dag,
            sched.task_template.clone(),
        )
        .await
    } else {
        let tmpl = &sched.task_template;
        let agent_type = tmpl
            .get("agent_type")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("brain_graph_agent")
            .to_string();
        let title = tmpl
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&sched.name)
            .to_string();
        let prompt = tmpl
            .get("prompt")
            .and_then(|v| v.as_str())
            .unwrap_or(&sched.description)
            .to_string();
        let node_type = tmpl
            .get("node_type")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("agent_task");

        let spec = json!({
            "nodes": [{
                "key": "agent",
                "title": title,
                "node_type": node_type,
                "depends_on": [],
                "config": tmpl,
            }],
            "edges": []
        });
        let dag = parse_and_validate_graph_spec(&spec)?;
        insert_task_run_from_dag(
            tx,
            "scheduled",
            None,
            Some(sched.id),
            sched.project_id,
            sched.workspace_id,
            &agent_type,
            &title,
            &prompt,
            &dag,
            tmpl.clone(),
        )
        .await
    }
}

// =============================================================================
// Startup Recovery & Background Scheduler Loop
// =============================================================================

pub async fn recover_orphaned_runs(pool: &PgPool) {
    if let Err(e) = sqlx::query(
        r#"
        UPDATE task_runs
        SET status = 'failed',
            error = 'server_restarted',
            finished_at = COALESCE(finished_at, now())
        WHERE status IN ('queued', 'running')
        "#,
    )
    .execute(pool)
    .await
    {
        tracing::warn!(error = %e, "Failed recovering orphaned task_runs on startup");
    }

    if let Err(e) = sqlx::query(
        r#"
        UPDATE task_run_nodes
        SET status = 'failed',
            error = 'server_restarted',
            finished_at = COALESCE(finished_at, now())
        WHERE status IN ('pending', 'ready', 'running')
        "#,
    )
    .execute(pool)
    .await
    {
        tracing::warn!(error = %e, "Failed recovering orphaned task_run_nodes on startup");
    }
}

pub async fn poll_due_schedules_once(state: &Arc<AppState>) -> AppResult<Vec<Uuid>> {
    let mut tx = state.pool.begin().await?;
    let due = sqlx::query_as::<_, ScheduledTask>(
        r#"
        SELECT *
        FROM scheduled_tasks
        WHERE enabled = true
          AND next_run_at IS NOT NULL
          AND next_run_at <= now()
        ORDER BY next_run_at ASC
        LIMIT 10
        FOR UPDATE SKIP LOCKED
        "#,
    )
    .fetch_all(&mut *tx)
    .await?;

    if due.is_empty() {
        tx.rollback().await?;
        return Ok(vec![]);
    }

    let now = Utc::now();
    let mut dispatched_ids = Vec::with_capacity(due.len());

    for sched in due {
        let run = match create_run_for_schedule_tx(&mut tx, &sched).await {
            Ok(r) => r,
            Err(e) => {
                tracing::error!(error = %e, schedule_id = %sched.id, "Failed creating scheduled run");
                let _ = sqlx::query(
                    "UPDATE scheduled_tasks SET enabled = false, next_run_at = NULL, updated_at = now() WHERE id = $1",
                )
                .bind(sched.id)
                .execute(&mut *tx)
                .await;
                continue;
            }
        };

        let (next_run_at, next_enabled) = match sched.schedule_kind.as_str() {
            "once" => (None, false),
            _ => match compute_next_run_at(
                &sched.schedule_kind,
                sched.cron_expr.as_deref(),
                sched.interval_seconds,
                sched.run_at,
                true,
                now,
            ) {
                Ok(n) => (n, true),
                Err(e) => {
                    tracing::warn!(error = %e, schedule_id = %sched.id, "Disabling schedule with invalid cadence");
                    (None, false)
                }
            },
        };

        sqlx::query(
            r#"
            UPDATE scheduled_tasks
            SET last_run_at = $2,
                next_run_at = $3,
                enabled = $4,
                last_run_id = $5,
                run_count = run_count + 1,
                updated_at = now()
            WHERE id = $1
            "#,
        )
        .bind(sched.id)
        .bind(now)
        .bind(next_run_at)
        .bind(next_enabled)
        .bind(run.id)
        .execute(&mut *tx)
        .await?;

        dispatched_ids.push(run.id);
    }

    tx.commit().await?;

    for run_id in &dispatched_ids {
        let st = state.clone();
        let rid = *run_id;
        tokio::spawn(async move {
            execute_task_run(st, rid).await;
        });
    }

    Ok(dispatched_ids)
}

pub fn spawn_scheduler(state: Arc<AppState>) {
    tokio::spawn(async move {
        recover_orphaned_runs(&state.pool).await;
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(10));
        // Consume initial immediate tick after a brief startup beat or run immediately
        loop {
            ticker.tick().await;
            if let Err(e) = poll_due_schedules_once(&state).await {
                tracing::warn!(error = %e, "Scheduler poll error");
            }
        }
    });
}

// =============================================================================
// REST Handlers
// =============================================================================

#[derive(Debug, Deserialize, Default)]
pub struct WorkflowListQuery {
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
}

pub async fn list_workflows_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<WorkflowListQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let workflows = sqlx::query_as::<_, Workflow>(
        r#"
        SELECT *
        FROM workflows
        WHERE ($1::uuid IS NULL OR project_id = $1)
          AND ($2::uuid IS NULL OR workspace_id = $2)
        ORDER BY updated_at DESC
        "#,
    )
    .bind(q.project_id)
    .bind(q.workspace_id)
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({ "workflows": workflows })))
}

pub async fn create_workflow_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateWorkflowRequest>,
) -> AppResult<(StatusCode, Json<Workflow>)> {
    let principal = require_auth(&state, &headers).await?;
    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("Workflow name is required".into()));
    }

    let dag = parse_and_validate_graph_spec(&req.graph_spec)?;
    ensure_admin_if(&principal, dag_requires_admin(&dag))?;

    let description = req.description.unwrap_or_default();
    let is_active = req.is_active.unwrap_or(true);

    let workflow = sqlx::query_as::<_, Workflow>(
        r#"
        INSERT INTO workflows (project_id, workspace_id, name, description, graph_spec, is_active)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING *
        "#,
    )
    .bind(req.project_id)
    .bind(req.workspace_id)
    .bind(name)
    .bind(&description)
    .bind(&req.graph_spec)
    .bind(is_active)
    .fetch_one(&state.pool)
    .await?;

    Ok((StatusCode::CREATED, Json(workflow)))
}

pub async fn get_workflow_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Workflow>> {
    require_auth(&state, &headers).await?;
    let workflow = sqlx::query_as::<_, Workflow>("SELECT * FROM workflows WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Workflow not found".into()))?;

    Ok(Json(workflow))
}

pub async fn delete_workflow_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let res = sqlx::query("DELETE FROM workflows WHERE id = $1")
        .bind(id)
        .execute(&state.pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound("Workflow not found".into()));
    }
    Ok(Json(json!({ "deleted": true, "id": id })))
}

pub async fn run_workflow_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    body: Option<Json<RunWorkflowRequest>>,
) -> AppResult<(StatusCode, Json<TaskRun>)> {
    let principal = require_auth(&state, &headers).await?;
    let req = body.map(|Json(b)| b).unwrap_or_default();

    let workflow = sqlx::query_as::<_, Workflow>("SELECT * FROM workflows WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Workflow not found".into()))?;

    let dag = parse_and_validate_graph_spec(&workflow.graph_spec)?;
    ensure_admin_if(&principal, dag_requires_admin(&dag))?;

    let project_id = req.project_id.or(workflow.project_id);
    let workspace_id = req.workspace_id.or(workflow.workspace_id);
    let prompt = req.prompt.unwrap_or_default();
    let initial_input = req.input.unwrap_or_else(|| json!({}));

    let mut tx = state.pool.begin().await?;
    let run = insert_task_run_from_dag(
        &mut tx,
        "workflow",
        Some(workflow.id),
        None,
        project_id,
        workspace_id,
        "workflow",
        &workflow.name,
        &prompt,
        &dag,
        initial_input,
    )
    .await?;
    tx.commit().await?;

    let st = state.clone();
    let run_id = run.id;
    tokio::spawn(async move {
        execute_task_run(st, run_id).await;
    });

    Ok((StatusCode::CREATED, Json(run)))
}

pub async fn run_agent_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<RunAgentRequest>,
) -> AppResult<(StatusCode, Json<TaskRun>)> {
    let principal = require_auth(&state, &headers).await?;

    let agent_type = req
        .agent_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("brain_graph_agent")
        .to_string();

    let has_command = req
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();

    ensure_admin_if(
        &principal,
        has_command || is_privileged_agent_type(&agent_type),
    )?;

    if req.prompt.trim().is_empty() && !has_command {
        return Err(AppError::BadRequest(
            "Agent prompt or command is required".into(),
        ));
    }

    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&agent_type)
        .to_string();

    let node_config = json!({
        "agent_type": agent_type,
        "prompt": req.prompt,
        "file_paths": req.file_paths,
        "allow_disk_fallback": req.allow_disk_fallback,
        "command": req.command,
        "workspace_id": req.workspace_id,
        "project_id": req.project_id,
    });

    let spec = json!({
        "nodes": [{
            "key": "agent",
            "title": title,
            "node_type": "agent_task",
            "depends_on": [],
            "config": node_config,
        }],
        "edges": []
    });
    let dag = parse_and_validate_graph_spec(&spec)?;

    let mut tx = state.pool.begin().await?;
    let run = insert_task_run_from_dag(
        &mut tx,
        "agent",
        None,
        None,
        req.project_id,
        req.workspace_id,
        &agent_type,
        &title,
        &req.prompt,
        &dag,
        json!({}),
    )
    .await?;
    tx.commit().await?;

    let st = state.clone();
    let run_id = run.id;
    tokio::spawn(async move {
        execute_task_run(st, run_id).await;
    });

    Ok((StatusCode::CREATED, Json(run)))
}

#[derive(Debug, Deserialize, Default)]
pub struct ListRunsQuery {
    pub workspace_id: Option<Uuid>,
    pub status: Option<String>,
    pub limit: Option<i64>,
}

pub async fn list_runs_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<ListRunsQuery>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    let status_filter = q
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);

    let runs = sqlx::query_as::<_, TaskRun>(
        r#"
        SELECT *
        FROM task_runs
        WHERE ($1::uuid IS NULL OR workspace_id = $1)
          AND ($2::text IS NULL OR status = $2)
        ORDER BY created_at DESC
        LIMIT $3
        "#,
    )
    .bind(q.workspace_id)
    .bind(&status_filter)
    .bind(limit)
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({ "runs": runs })))
}

pub async fn get_run_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let run = sqlx::query_as::<_, TaskRun>("SELECT * FROM task_runs WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Task run not found".into()))?;

    let nodes = sqlx::query_as::<_, TaskRunNode>(
        "SELECT * FROM task_run_nodes WHERE run_id = $1 ORDER BY node_key ASC",
    )
    .bind(id)
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({ "run": run, "nodes": nodes })))
}

pub async fn cancel_run_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let existing = sqlx::query_as::<_, TaskRun>("SELECT * FROM task_runs WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Task run not found".into()))?;

    let has_active_handle = {
        let map = state.task_cancels.read().await;
        if let Some(tx) = map.get(&id) {
            let _ = tx.send(true);
            true
        } else {
            false
        }
    };

    if matches!(existing.status.as_str(), "queued" | "running") {
        let _ = sqlx::query(
            r#"
            UPDATE task_runs
            SET status = 'cancelled',
                error = COALESCE(error, 'cancelled'),
                finished_at = COALESCE(finished_at, now())
            WHERE id = $1 AND status IN ('queued', 'running')
            "#,
        )
        .bind(id)
        .execute(&state.pool)
        .await?;

        let _ = sqlx::query(
            r#"
            UPDATE task_run_nodes
            SET status = 'skipped',
                error = COALESCE(error, 'cancelled'),
                finished_at = COALESCE(finished_at, now())
            WHERE run_id = $1 AND status IN ('pending', 'ready', 'running')
            "#,
        )
        .bind(id)
        .execute(&state.pool)
        .await?;

        if !has_active_handle {
            record_and_broadcast(
                &state.pool,
                &state.ws,
                "task_run_completed",
                &existing.agent_type,
                &format!("Task run '{}' cancelled", existing.title),
                json!({
                    "run_id": id,
                    "status": "cancelled",
                }),
            )
            .await;
        }
    }

    Ok(Json(json!({
        "cancelled": true,
        "id": id,
        "status": if matches!(existing.status.as_str(), "queued" | "running" | "cancelled") {
            "cancelled"
        } else {
            existing.status.as_str()
        }
    })))
}

pub async fn list_schedules_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let schedules = sqlx::query_as::<_, ScheduledTask>(
        "SELECT * FROM scheduled_tasks ORDER BY created_at DESC",
    )
    .fetch_all(&state.pool)
    .await?;

    Ok(Json(json!({ "schedules": schedules })))
}

async fn schedule_requires_admin(
    pool: &PgPool,
    workflow_id: Option<Uuid>,
    task_template: &Value,
) -> AppResult<bool> {
    if template_requires_admin(task_template) {
        return Ok(true);
    }
    if let Some(wf_id) = workflow_id {
        if let Some(wf) = sqlx::query_as::<_, Workflow>("SELECT * FROM workflows WHERE id = $1")
            .bind(wf_id)
            .fetch_optional(pool)
            .await?
        {
            let dag = parse_and_validate_graph_spec(&wf.graph_spec)?;
            if dag_requires_admin(&dag) {
                return Ok(true);
            }
        } else {
            return Err(AppError::NotFound("Referenced workflow not found".into()));
        }
    }
    Ok(false)
}

pub async fn create_schedule_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<CreateScheduleRequest>,
) -> AppResult<(StatusCode, Json<ScheduledTask>)> {
    let principal = require_auth(&state, &headers).await?;
    let name = req.name.trim();
    if name.is_empty() {
        return Err(AppError::BadRequest("Schedule name is required".into()));
    }

    let task_template = req.task_template.unwrap_or_else(|| json!({}));
    let needs_admin =
        schedule_requires_admin(&state.pool, req.workflow_id, &task_template).await?;
    ensure_admin_if(&principal, needs_admin)?;

    let now = Utc::now();
    let next_run_at = compute_next_run_at(
        &req.schedule_kind,
        req.cron_expr.as_deref(),
        req.interval_seconds,
        req.run_at,
        req.enabled,
        now,
    )?;

    let schedule = sqlx::query_as::<_, ScheduledTask>(
        r#"
        INSERT INTO scheduled_tasks (
            name, description, project_id, workspace_id, workflow_id,
            schedule_kind, cron_expr, interval_seconds, run_at,
            task_template, enabled, next_run_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING *
        "#,
    )
    .bind(name)
    .bind(req.description.unwrap_or_default())
    .bind(req.project_id)
    .bind(req.workspace_id)
    .bind(req.workflow_id)
    .bind(req.schedule_kind.trim().to_lowercase())
    .bind(req.cron_expr.map(|s| s.trim().to_string()))
    .bind(req.interval_seconds)
    .bind(req.run_at)
    .bind(&task_template)
    .bind(req.enabled)
    .bind(next_run_at)
    .fetch_one(&state.pool)
    .await?;

    Ok((StatusCode::CREATED, Json(schedule)))
}

pub async fn patch_schedule_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<UpdateScheduleRequest>,
) -> AppResult<Json<ScheduledTask>> {
    let principal = require_auth(&state, &headers).await?;
    let existing =
        sqlx::query_as::<_, ScheduledTask>("SELECT * FROM scheduled_tasks WHERE id = $1")
            .bind(id)
            .fetch_optional(&state.pool)
            .await?
            .ok_or_else(|| AppError::NotFound("Schedule not found".into()))?;

    let name = req
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&existing.name)
        .to_string();
    let description = req.description.unwrap_or(existing.description);
    let project_id = req.project_id.or(existing.project_id);
    let workspace_id = req.workspace_id.or(existing.workspace_id);
    let workflow_id = req.workflow_id.or(existing.workflow_id);
    let schedule_kind = req
        .schedule_kind
        .as_deref()
        .map(|s| s.trim().to_lowercase())
        .unwrap_or(existing.schedule_kind);
    let cron_expr = req
        .cron_expr
        .map(|s| s.trim().to_string())
        .or(existing.cron_expr);
    let interval_seconds = req.interval_seconds.or(existing.interval_seconds);
    let run_at = req.run_at.or(existing.run_at);
    let task_template = req.task_template.unwrap_or(existing.task_template);
    let enabled = req.enabled.unwrap_or(existing.enabled);

    let needs_admin = schedule_requires_admin(&state.pool, workflow_id, &task_template).await?;
    ensure_admin_if(&principal, needs_admin)?;

    let now = Utc::now();
    let next_run_at = compute_next_run_at(
        &schedule_kind,
        cron_expr.as_deref(),
        interval_seconds,
        run_at,
        enabled,
        now,
    )?;

    let updated = sqlx::query_as::<_, ScheduledTask>(
        r#"
        UPDATE scheduled_tasks
        SET name = $2,
            description = $3,
            project_id = $4,
            workspace_id = $5,
            workflow_id = $6,
            schedule_kind = $7,
            cron_expr = $8,
            interval_seconds = $9,
            run_at = $10,
            task_template = $11,
            enabled = $12,
            next_run_at = $13,
            updated_at = now()
        WHERE id = $1
        RETURNING *
        "#,
    )
    .bind(id)
    .bind(&name)
    .bind(&description)
    .bind(project_id)
    .bind(workspace_id)
    .bind(workflow_id)
    .bind(&schedule_kind)
    .bind(&cron_expr)
    .bind(interval_seconds)
    .bind(run_at)
    .bind(&task_template)
    .bind(enabled)
    .bind(next_run_at)
    .fetch_one(&state.pool)
    .await?;

    Ok(Json(updated))
}

pub async fn delete_schedule_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let res = sqlx::query("DELETE FROM scheduled_tasks WHERE id = $1")
        .bind(id)
        .execute(&state.pool)
        .await?;
    if res.rows_affected() == 0 {
        return Err(AppError::NotFound("Schedule not found".into()));
    }
    Ok(Json(json!({ "deleted": true, "id": id })))
}

pub async fn trigger_schedule_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> AppResult<(StatusCode, Json<Value>)> {
    let principal = require_auth(&state, &headers).await?;
    let sched = sqlx::query_as::<_, ScheduledTask>("SELECT * FROM scheduled_tasks WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Schedule not found".into()))?;

    let needs_admin =
        schedule_requires_admin(&state.pool, sched.workflow_id, &sched.task_template).await?;
    ensure_admin_if(&principal, needs_admin)?;

    let mut tx = state.pool.begin().await?;
    let run = create_run_for_schedule_tx(&mut tx, &sched).await?;
    let now = Utc::now();

    let updated_sched = sqlx::query_as::<_, ScheduledTask>(
        r#"
        UPDATE scheduled_tasks
        SET last_run_at = $2,
            last_run_id = $3,
            run_count = run_count + 1,
            updated_at = now()
        WHERE id = $1
        RETURNING *
        "#,
    )
    .bind(id)
    .bind(now)
    .bind(run.id)
    .fetch_one(&mut *tx)
    .await?;

    tx.commit().await?;

    let st = state.clone();
    let run_id = run.id;
    tokio::spawn(async move {
        execute_task_run(st, run_id).await;
    });

    Ok((
        StatusCode::CREATED,
        Json(json!({
            "schedule": updated_sched,
            "run": run
        })),
    ))
}

// =============================================================================
// Unit Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn test_dag_topological_sort_and_edge_merging() {
        let spec = json!({
            "nodes": [
                { "key": "a", "title": "Query", "node_type": "graph_query", "depends_on": [] },
                { "key": "b", "title": "Agent 1", "node_type": "agent_task", "depends_on": ["a"] },
                { "key": "c", "title": "Agent 2", "node_type": "agent_task" },
                { "key": "d", "title": "Store", "node_type": "store_memory", "depends_on": ["b"] }
            ],
            "edges": [
                { "from": "a", "to": "c" },
                { "from": "c", "to": "d" },
                { "from": "a", "to": "b" }
            ]
        });

        let dag = parse_and_validate_graph_spec(&spec).expect("valid DAG");
        assert_eq!(dag.topo_order.len(), 4);
        assert_eq!(dag.topo_order[0], "a");
        assert_eq!(dag.topo_order[3], "d");

        let d_node = dag.nodes.iter().find(|n| n.key == "d").unwrap();
        assert_eq!(d_node.depends_on, vec!["b".to_string(), "c".to_string()]);
        let b_node = dag.nodes.iter().find(|n| n.key == "b").unwrap();
        assert_eq!(b_node.depends_on, vec!["a".to_string()]);
        let c_node = dag.nodes.iter().find(|n| n.key == "c").unwrap();
        assert_eq!(c_node.depends_on, vec!["a".to_string()]);
    }

    #[test]
    fn test_dag_rejects_cycles_and_invalid_refs() {
        let cycle_spec = json!({
            "nodes": [
                { "key": "a", "node_type": "graph_query", "depends_on": ["b"] },
                { "key": "b", "node_type": "agent_task", "depends_on": ["a"] }
            ]
        });
        assert!(parse_and_validate_graph_spec(&cycle_spec).is_err());

        let edge_cycle = json!({
            "nodes": [
                { "key": "a", "node_type": "graph_query" },
                { "key": "b", "node_type": "agent_task" },
                { "key": "c", "node_type": "store_memory" }
            ],
            "edges": [
                { "from": "a", "to": "b" },
                { "from": "b", "to": "c" },
                { "from": "c", "to": "a" }
            ]
        });
        assert!(parse_and_validate_graph_spec(&edge_cycle).is_err());

        let self_dep = json!({
            "nodes": [
                { "key": "a", "node_type": "graph_query", "depends_on": ["a"] }
            ]
        });
        assert!(parse_and_validate_graph_spec(&self_dep).is_err());

        let dup_key = json!({
            "nodes": [
                { "key": "a", "node_type": "graph_query" },
                { "key": "a", "node_type": "agent_task" }
            ]
        });
        assert!(parse_and_validate_graph_spec(&dup_key).is_err());

        let missing_dep = json!({
            "nodes": [
                { "key": "a", "node_type": "graph_query", "depends_on": ["missing"] }
            ]
        });
        assert!(parse_and_validate_graph_spec(&missing_dep).is_err());
    }

    #[test]
    fn test_cron_parser_and_next_fire() {
        // Every 15 minutes
        let c1 = CronSchedule::parse("*/15 * * * *").unwrap();
        let t1 = Utc.with_ymd_and_hms(2026, 6, 1, 10, 14, 30).unwrap();
        assert_eq!(
            c1.next_after(t1).unwrap(),
            Utc.with_ymd_and_hms(2026, 6, 1, 10, 15, 0).unwrap()
        );
        let t1_exact = Utc.with_ymd_and_hms(2026, 6, 1, 10, 15, 0).unwrap();
        assert_eq!(
            c1.next_after(t1_exact).unwrap(),
            Utc.with_ymd_and_hms(2026, 6, 1, 10, 30, 0).unwrap()
        );

        // Weekdays (Mon-Fri = 1-5) at 09:30 UTC; 2026-06-06 is Saturday -> next is Monday 2026-06-08
        let c2 = CronSchedule::parse("30 9 * * 1-5").unwrap();
        let sat = Utc.with_ymd_and_hms(2026, 6, 6, 8, 0, 0).unwrap();
        assert_eq!(
            c2.next_after(sat).unwrap(),
            Utc.with_ymd_and_hms(2026, 6, 8, 9, 30, 0).unwrap()
        );

        // Sunday with dow=7 on 2026-06-07
        let c3 = CronSchedule::parse("0 12 * * 7").unwrap();
        let sun_morning = Utc.with_ymd_and_hms(2026, 6, 7, 11, 59, 0).unwrap();
        assert_eq!(
            c3.next_after(sun_morning).unwrap(),
            Utc.with_ymd_and_hms(2026, 6, 7, 12, 0, 0).unwrap()
        );

        // Invalid expressions & unreachable dates
        assert!(CronSchedule::parse("* * * *").is_err());
        assert!(CronSchedule::parse("60 * * * *").is_err());
        assert!(CronSchedule::parse("*/0 * * * *").is_err());
        assert!(CronSchedule::parse("0 0 31 2 *")
            .unwrap()
            .next_after(sun_morning)
            .is_err()); // Feb 31 never happens
    }

    #[test]
    fn test_admin_requirement_detection() {
        let safe_dag = parse_and_validate_graph_spec(&json!({
            "nodes": [
                { "key": "q", "node_type": "graph_query" },
                { "key": "a", "node_type": "agent_task", "depends_on": ["q"], "config": { "agent_type": "brain_graph_agent" } },
                { "key": "m", "node_type": "store_memory", "depends_on": ["a"] }
            ]
        }))
        .unwrap();
        assert!(!dag_requires_admin(&safe_dag));

        let shell_dag = parse_and_validate_graph_spec(&json!({
            "nodes": [
                { "key": "s", "node_type": "shell_cmd", "config": { "command": "echo hi" } }
            ]
        }))
        .unwrap();
        assert!(dag_requires_admin(&shell_dag));

        let cli_dag = parse_and_validate_graph_spec(&json!({
            "nodes": [
                { "key": "a", "node_type": "agent_task", "config": { "agent_type": "codex" } }
            ]
        }))
        .unwrap();
        assert!(dag_requires_admin(&cli_dag));

        assert!(template_requires_admin(&json!({ "command": "ls" })));
        assert!(template_requires_admin(&json!({ "agent_type": "claude-code" })));
        assert!(!template_requires_admin(&json!({ "agent_type": "brain_graph_agent" })));
    }

    #[test]
    fn test_validate_safe_rel_path() {
        assert!(validate_safe_rel_path("src/main.rs").is_ok());
        assert!(validate_safe_rel_path("./src/lib.rs").is_ok());
        assert!(validate_safe_rel_path("../secret").is_err());
        assert!(validate_safe_rel_path("src/../../etc/passwd").is_err());
        assert!(validate_safe_rel_path("/etc/passwd").is_err());
        assert!(validate_safe_rel_path("").is_err());
    }

    #[test]
    fn test_transitive_skip_propagation_fixed_point() {
        // Chain: a -> b -> c -> d, plus independent e
        let mut statuses = HashMap::from([
            ("a".to_string(), "failed".to_string()),
            ("b".to_string(), "pending".to_string()),
            ("c".to_string(), "pending".to_string()),
            ("d".to_string(), "pending".to_string()),
            ("e".to_string(), "pending".to_string()),
        ]);
        let deps = HashMap::from([
            ("a".to_string(), vec![]),
            ("b".to_string(), vec!["a".to_string()]),
            ("c".to_string(), vec!["b".to_string()]),
            ("d".to_string(), vec!["c".to_string()]),
            ("e".to_string(), vec![]),
        ]);

        let skipped = propagate_skips_fixed_point(&mut statuses, &deps);
        assert_eq!(skipped.len(), 3);
        assert_eq!(statuses["a"], "failed");
        assert_eq!(statuses["b"], "skipped");
        assert_eq!(statuses["c"], "skipped");
        assert_eq!(statuses["d"], "skipped");
        assert_eq!(statuses["e"], "pending");
    }
}
