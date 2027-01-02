use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    Json,
};
use chrono::{DateTime, Datelike, Duration, Timelike, Utc};
use futures_util::StreamExt;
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
    workflow_providers::{
        ensure_sql_access, execute_workflow_sql_query, invoke_cli_agent, invoke_llm,
        CliAgentCallInput, LlmCallInput, LlmCallOutput,
    },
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
    pub edge_branches: Vec<BranchEdge>,
}

fn parse_edge_branch(edge_obj: &serde_json::Map<String, Value>) -> Option<String> {
    for field in ["condition_branch", "source_handle", "branch"] {
        if let Some(raw) = edge_obj.get(field).and_then(|v| v.as_str()) {
            let norm = raw.trim().to_lowercase();
            match norm.as_str() {
                "true" | "yes" | "1" | "out_true" | "branch_true" => {
                    return Some("true".to_string())
                }
                "false" | "no" | "0" | "out_false" | "branch_false" => {
                    return Some("false".to_string())
                }
                _ => {}
            }
        }
    }
    None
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

        let node_type = normalize_node_type(&raw_type).ok_or_else(|| {
            AppError::BadRequest(format!(
                "Unsupported node_type '{raw_type}' on node '{key}'"
            ))
        })?;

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
    let mut edge_branches: Vec<BranchEdge> = Vec::new();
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
                .or_else(|| edge_obj.get("source"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(format!("graph_spec.edges[{idx}].from is required"))
                })?;
            let to = edge_obj
                .get("to")
                .or_else(|| edge_obj.get("target"))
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
            if let Some(branch) = parse_edge_branch(edge_obj) {
                let candidate = BranchEdge {
                    from: from.to_string(),
                    to: to.to_string(),
                    branch,
                };
                if !edge_branches.contains(&candidate) {
                    edge_branches.push(candidate);
                }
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
        edge_branches,
    })
}

fn is_privileged_agent_type(agent_type: &str) -> bool {
    matches!(
        agent_type.trim().to_lowercase().as_str(),
        "shell"
            | "command"
            | "codex"
            | "claude"
            | "claude-code"
            | "claude_code"
            | "gemini"
            | "gemini-cli"
            | "gemini_cli"
            | "aider"
            | "agy"
            | "antigravity-cli"
            | "antigravity_cli"
            | "cursor"
            | "cursor-cli"
            | "cursor_cli"
            | "cursor-agent"
            | "cursor_agent"
            | "opencode"
            | "opencode-cli"
            | "opencode_cli"
            | "grok"
            | "grok-cli"
            | "grok_cli"
            | "copilot"
            | "copilot-cli"
            | "copilot_cli"
            | "custom"
            | "custom_cli"
            | "custom-cli"
    )
}

fn node_requires_admin(node_type: &str, config: &Value) -> bool {
    match node_type {
        "shell_cmd" | "cli_agent" => return true,
        "db_query" => {
            let connection_id = cfg_uuid(config, "connection_id");
            let db_kind = cfg_str(config, "db_kind");
            let inline_dsn = cfg_str(config, "inline_dsn");
            let read_only = cfg_bool(config, "read_only", true);
            let sql = cfg_str_any(config, &["sql", "query"]).unwrap_or_default();
            let non_admin = AuthPrincipal::OAuthAccess {
                client_id: "check".into(),
                scopes: vec!["mcp".into()],
            };
            if ensure_sql_access(
                &non_admin,
                connection_id,
                db_kind.as_deref(),
                inline_dsn.as_deref(),
                &sql,
                read_only,
            )
            .is_err()
            {
                return true;
            }
        }
        _ => {}
    }

    if let Some(cmd) = config
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
    {
        if !cmd.is_empty() {
            return true;
        }
    }
    if let Some(em) = config.get("execution_mode").and_then(|v| v.as_str()) {
        if em.trim().eq_ignore_ascii_case("cli") {
            return true;
        }
    }
    if let Some(at) = config.get("agent_type").and_then(|v| v.as_str()) {
        if is_privileged_agent_type(at) {
            return true;
        }
    }
    false
}

fn dag_requires_admin(dag: &ValidatedDag) -> bool {
    dag.nodes
        .iter()
        .any(|node| node_requires_admin(&node.node_type, &node.config))
}

fn template_requires_admin(template: &Value) -> bool {
    if let Some(nt) = template.get("node_type").and_then(|v| v.as_str()) {
        if let Some(norm) = normalize_node_type(nt) {
            if node_requires_admin(&norm, template) {
                return true;
            }
        } else if matches!(nt.trim().to_lowercase().as_str(), "shell_cmd" | "command" | "cli_agent")
        {
            return true;
        }
    }
    node_requires_admin("agent_task", template)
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
    content: Vec<u8>,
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

        // Keep peak memory bounded even when a workspace contains many assets.
        let mut files = sqlx::query_as::<_, MaterializedFileRow>(
            r#"
            SELECT wf.file_path, COALESCE(cb.binary_data,
              CASE WHEN cb.is_binary THEN decode(btrim(cb.content),'base64')
                   ELSE convert_to(cb.content,'UTF8') END) AS content
            FROM workspace_files wf
            JOIN code_blobs cb ON cb.hash = wf.blob_hash
            WHERE wf.workspace_id = $1 AND wf.is_deleted = false
            "#,
        )
        .bind(ws_id)
        .fetch(pool);

        while let Some(result) = files.next().await {
            let f = result?;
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
            tokio::fs::write(&target, &f.content)
                .await
                .map_err(|e| AppError::Internal(format!("Failed writing file: {e}")))?;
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

#[allow(dead_code)]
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
        SELECT wf.id, wf.file_path, wf.language, wf.line_count, wf.graph_node_id, left(cb.content,65536) AS content
        FROM workspace_files wf
        JOIN code_blobs cb ON cb.hash = wf.blob_hash
        WHERE wf.is_deleted = false AND NOT cb.is_binary AND cb.byte_size <= 2097152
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
            SELECT wf.id, wf.file_path, wf.language, wf.line_count, wf.graph_node_id, left(cb.content,65536) AS content
            FROM workspace_files wf
            JOIN code_blobs cb ON cb.hash = wf.blob_hash
            WHERE wf.is_deleted = false AND NOT cb.is_binary AND cb.byte_size <= 2097152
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
        "output": summary,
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

// =============================================================================
// Agent Steps: Graph Context Retrieval, Legacy Commands, Crew LLM & CLI Agents
// =============================================================================

struct GraphContextBundle {
    files: Vec<GraphFileRow>,
    symbols: Vec<GraphSymbolRow>,
    dependencies: Vec<GraphEdgeBriefRow>,
    graph_hits: i32,
    disk_reads: i32,
    json: Value,
}

async fn gather_graph_context(
    state: &AppState,
    run: &TaskRun,
    config: &Value,
    prompt: &str,
    working_dir_cache: &tokio::sync::Mutex<Option<WorkingDirGuard>>,
) -> AppResult<GraphContextBundle> {
    let ws_id = cfg_uuid(config, "workspace_id").or(run.workspace_id);
    let proj_id = cfg_uuid(config, "project_id").or(run.project_id);
    let allow_disk_fallback = cfg_bool(config, "allow_disk_fallback", false);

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
            SELECT wf.id, wf.file_path, wf.language, wf.line_count, wf.graph_node_id, left(cb.content,65536) AS content
            FROM workspace_files wf
            JOIN code_blobs cb ON cb.hash = wf.blob_hash
            WHERE wf.is_deleted = false AND NOT cb.is_binary AND cb.byte_size <= 2097152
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
        let keywords = extract_prompt_keywords(prompt);
        let first_like = keywords
            .first()
            .map(|k| format!("%{}%", escape_like_pattern(k)));

        let kw_files = sqlx::query_as::<_, GraphFileRow>(
            r#"
            SELECT wf.id, wf.file_path, wf.language, wf.line_count, wf.graph_node_id, left(cb.content,65536) AS content
            FROM workspace_files wf
            JOIN code_blobs cb ON cb.hash = wf.blob_hash
            WHERE wf.is_deleted = false AND NOT cb.is_binary AND cb.byte_size <= 2097152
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
                SELECT wf.id, wf.file_path, wf.language, wf.line_count, wf.graph_node_id, left(cb.content,65536) AS content
                FROM workspace_files wf
                JOIN code_blobs cb ON cb.hash = wf.blob_hash
                WHERE wf.is_deleted = false AND NOT cb.is_binary AND cb.byte_size <= 2097152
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

    Ok(GraphContextBundle {
        files: retrieved_files,
        symbols,
        dependencies,
        graph_hits,
        disk_reads,
        json: graph_context_json,
    })
}

fn render_graph_block(b: &GraphContextBundle) -> String {
    let mut s = String::new();
    if b.files.is_empty() && b.symbols.is_empty() && b.dependencies.is_empty() {
        return "No matching files or symbols were found in the Brain code graph.".to_string();
    }
    if !b.files.is_empty() {
        s.push_str(&format!("Files ({}):\n", b.files.len()));
        for f in b.files.iter().take(8) {
            s.push_str(&format!(
                "#### {} ({} lines, {})\n```{}\n{}\n```\n",
                f.file_path,
                f.line_count,
                f.language,
                f.language,
                truncate_str(&f.content, 1500)
            ));
        }
    }
    if !b.symbols.is_empty() {
        s.push_str(&format!("\nSymbols ({}):\n", b.symbols.len()));
        for sym in b.symbols.iter().take(40) {
            s.push_str(&format!(
                "- {} ({}) {}:{} {}\n",
                sym.qualified_name, sym.symbol_kind, sym.file_path, sym.start_line, sym.signature
            ));
        }
    }
    if !b.dependencies.is_empty() {
        s.push_str(&format!("\nDependencies ({}):\n", b.dependencies.len()));
        for d in b.dependencies.iter().take(40) {
            s.push_str(&format!(
                "- {} -[{}]-> {}\n",
                d.source_name, d.relation, d.target_name
            ));
        }
    }
    s.trim_end().to_string()
}

#[allow(clippy::too_many_arguments)]
async fn run_legacy_command_agent(
    state: &AppState,
    run: &TaskRun,
    config: &Value,
    input_data: &Value,
    working_dir_cache: &tokio::sync::Mutex<Option<WorkingDirGuard>>,
    bundle: &GraphContextBundle,
    agent_type: &str,
    prompt: &str,
    explicit_command: Option<&str>,
) -> NodeResult {
    let ws_id = cfg_uuid(config, "workspace_id").or(run.workspace_id);
    let mut guard = working_dir_cache.lock().await;
    if guard.is_none() {
        *guard = Some(resolve_working_dir(&state.pool, ws_id, run.id).await?);
    }
    let workdir = guard.as_ref().unwrap().path.clone();
    drop(guard);

    let upstream_json = serde_json::to_string(input_data.get("upstream").unwrap_or(&json!({})))
        .unwrap_or_else(|_| "{}".to_string());
    let graph_ctx_str = serde_json::to_string(&bundle.json).unwrap_or_else(|_| "{}".to_string());

    let timeout_secs = cfg_u64(config, "timeout_seconds")
        .unwrap_or(DEFAULT_CLI_TIMEOUT_SECS)
        .clamp(1, 600);

    let mut cmd = Command::new("sh");
    cmd.arg("-c").arg(explicit_command.unwrap_or(prompt));
    cmd.current_dir(&workdir)
        .kill_on_drop(true)
        .env("BRAIN_UPSTREAM_JSON", &upstream_json)
        .env("BRAIN_GRAPH_CONTEXT_JSON", &graph_ctx_str)
        .env("BRAIN_RUN_ID", run.id.to_string())
        .env("BRAIN_PROMPT", prompt);
    if let Some(w) = ws_id {
        cmd.env("BRAIN_WORKSPACE_ID", w.to_string());
    }

    let child_out = tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), cmd.output())
        .await
        .map_err(|_| AppError::Internal(format!("Agent command timed out after {timeout_secs}s")))?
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
        explicit_command.unwrap_or(agent_type),
        bundle.graph_hits,
        bundle.disk_reads
    );
    let output = json!({
        "output": stdout.trim(),
        "summary": summary,
        "agent_type": agent_type,
        "exit_code": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "graph_hits": bundle.graph_hits,
        "disk_reads": bundle.disk_reads,
        "context_source": if bundle.disk_reads > 0 { "graph_with_disk_fallback" } else { "graph_first" },
    });
    let logs = format!("{stdout}\n{stderr}").trim().to_string();
    Ok((output, logs, bundle.graph_hits, bundle.disk_reads))
}

fn deterministic_graph_agent_output(
    bundle: &GraphContextBundle,
    prompt: &str,
    input_data: &Value,
    llm_error: Option<String>,
) -> (Value, String) {
    let file_list: Vec<String> = bundle.files.iter().map(|f| f.file_path.clone()).collect();
    let symbol_names: Vec<String> = bundle
        .symbols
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
        bundle.files.len(),
        bundle.symbols.len(),
        bundle.graph_hits,
        bundle.disk_reads
    );

    let response_text = format!(
        "Prompt: {}\nFiles from graph ({}): {}\nKey symbols ({}): {}\nDependencies: {}\nUpstream inputs: {}",
        prompt,
        file_list.len(),
        if file_list.is_empty() { "none".to_string() } else { file_list.join(", ") },
        bundle.symbols.len(),
        if symbol_names.is_empty() { "none".to_string() } else { symbol_names.join("; ") },
        bundle.dependencies.len(),
        if upstream_keys.is_empty() { "none".to_string() } else { upstream_keys.join(", ") },
    );

    let mut output = json!({
        "output": response_text,
        "summary": summary,
        "agent_type": "brain_graph_agent",
        "prompt": prompt,
        "context_source": if bundle.disk_reads > 0 { "graph_with_disk_fallback" } else { "graph_only" },
        "graph_hits": bundle.graph_hits,
        "disk_reads": bundle.disk_reads,
        "files_analyzed": file_list,
        "symbols_count": bundle.symbols.len(),
        "dependencies_count": bundle.dependencies.len(),
        "upstream_keys": upstream_keys,
        "response": response_text,
        "graph_context": bundle.json,
        "provider": "builtin",
        "model": "deterministic-graph-analysis",
    });
    if let Some(err) = llm_error {
        output["llm_fallback"] = json!(true);
        output["llm_error"] = json!(err);
    }
    (output, response_text)
}

fn map_agent_type_to_cli(agent_type: &str) -> Option<&'static str> {
    match agent_type.trim().to_lowercase().as_str() {
        "codex" | "codex-cli" | "codex_cli" => Some("codex"),
        "claude" | "claude-code" | "claude_code" => Some("claude"),
        "gemini" | "gemini-cli" | "gemini_cli" => Some("gemini"),
        "aider" => Some("aider"),
        "agy" | "antigravity-cli" | "antigravity_cli" => Some("agy"),
        "cursor-agent" | "cursor_agent" | "cursor-cli" | "cursor_cli" => Some("cursor-agent"),
        "opencode" | "opencode-cli" | "opencode_cli" => Some("opencode"),
        "grok" | "grok-cli" | "grok_cli" => Some("grok"),
        "copilot" | "copilot-cli" | "copilot_cli" => Some("copilot"),
        "custom" | "custom_cli" | "custom-cli" => Some("custom"),
        _ => None,
    }
}

fn agent_type_uses_workflow_default(agent_type: &str) -> bool {
    matches!(
        agent_type.trim().to_lowercase().as_str(),
        "" | "default" | "crew" | "workflow-agent" | "workflow_agent" | "ai_agent" | "workflow" | "llm" | "auto"
    )
}

fn step_has_explicit_provider(config: &Value) -> bool {
    cfg_uuid(config, "provider_id").is_some()
        || cfg_str(config, "provider_kind").is_some()
        || cfg_str(config, "model").is_some()
        || cfg_str(config, "base_url").is_some()
}

fn compose_system_prompt(
    role: &str,
    system_prompt: &str,
    expected_output: &str,
    json_schema: Option<&Value>,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if !role.trim().is_empty() {
        parts.push(format!("You are {}.", role.trim().trim_end_matches('.')));
    }
    if !system_prompt.trim().is_empty() {
        parts.push(system_prompt.trim().to_string());
    }
    if parts.is_empty() {
        parts.push(
            "You are a precise, helpful AI agent executing one step of a Brain multi-agent workflow."
                .to_string(),
        );
    }
    let expected = match expected_output {
        "json" => {
            let mut e = "Expected output: respond ONLY with one valid JSON value (no prose, no Markdown fences).".to_string();
            if let Some(schema) = json_schema.filter(|v| !v.is_null()) {
                let schema_txt = match schema {
                    Value::String(s) => s.clone(),
                    other => serde_json::to_string_pretty(other).unwrap_or_default(),
                };
                if !schema_txt.trim().is_empty() {
                    e.push_str(&format!("\nThe JSON must conform to this schema:\n{schema_txt}"));
                }
            }
            e
        }
        "text" => "Expected output: concise plain text.".to_string(),
        _ => "Expected output: well-structured Markdown.".to_string(),
    };
    parts.push(expected);
    parts.join("\n\n")
}

fn compose_user_prompt(
    goal: &str,
    task: &str,
    upstream_block: Option<&str>,
    graph_block: Option<&str>,
) -> String {
    let mut s = String::new();
    if !goal.trim().is_empty() {
        s.push_str(&format!("## Goal\n{}\n\n", goal.trim()));
    }
    s.push_str(&format!(
        "## Task\n{}\n\n",
        if task.trim().is_empty() { "Complete the goal above." } else { task.trim() }
    ));
    if let Some(up) = upstream_block.filter(|u| !u.trim().is_empty()) {
        s.push_str(&format!("## Upstream Step Outputs\n{}\n\n", up.trim()));
    }
    if let Some(g) = graph_block.filter(|g| !g.trim().is_empty()) {
        s.push_str(&format!("## Brain Knowledge Graph Context\n{}\n\n", g.trim()));
    }
    s.trim_end().to_string()
}

fn upstream_map_of(input_data: &Value) -> serde_json::Map<String, Value> {
    input_data
        .get("upstream")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default()
}

fn render_upstream_block(upstream: &serde_json::Map<String, Value>, per_step_max: usize) -> String {
    let mut s = String::new();
    for (k, v) in upstream {
        let text = truncate_str(primary_text(v).trim(), per_step_max);
        s.push_str(&format!("### Step `{k}`\n{text}\n\n"));
    }
    s.trim_end().to_string()
}

fn build_llm_input(
    config: &Value,
    defaults: &WorkflowDefaults,
    system_prompt: String,
    user_prompt: String,
    json_mode: bool,
    timeout_secs: u64,
) -> LlmCallInput {
    let step_provider_id = cfg_uuid(config, "provider_id");
    let provider_kind = cfg_str(config, "provider_kind");
    let use_defaults = step_provider_id.is_none() && provider_kind.is_none();
    let model = cfg_str(config, "model").or_else(|| {
        if use_defaults && !defaults.model.trim().is_empty() {
            Some(defaults.model.trim().to_string())
        } else {
            None
        }
    });
    LlmCallInput {
        provider_id: step_provider_id.or(if use_defaults { defaults.provider_id } else { None }),
        provider_kind,
        model,
        base_url: cfg_str(config, "base_url"),
        api_key: cfg_str(config, "api_key"),
        system_prompt,
        user_prompt,
        json_mode,
        temperature: cfg_f64(config, "temperature"),
        max_tokens: cfg_u64(config, "max_tokens").map(|v| v.min(u32::MAX as u64) as u32),
        timeout_secs,
    }
}

async fn call_llm_bounded(state: &AppState, input: LlmCallInput) -> AppResult<LlmCallOutput> {
    let secs = input.timeout_secs.max(1) + 5;
    match tokio::time::timeout(std::time::Duration::from_secs(secs), invoke_llm(state, input)).await {
        Ok(r) => r,
        Err(_) => Err(AppError::BadGateway(format!("LLM call timed out after {secs}s"))),
    }
}

fn llm_step_output(out: &LlmCallOutput, expected_output: &str, extra: Value) -> Value {
    let text = out.text.trim().to_string();
    let parsed = out.parsed_json.clone().or_else(|| {
        if expected_output == "json" {
            extract_json_from_text(&text)
        } else {
            None
        }
    });
    let summary = {
        let s = one_line(&text, 200);
        if s.is_empty() { "LLM returned an empty response".to_string() } else { s }
    };
    let mut v = json!({
        "output": text,
        "response": text,
        "text": text,
        "summary": summary,
        "json": parsed,
        "provider": out.provider_used,
        "model": out.model_used,
        "usage": {
            "input_tokens": out.input_tokens,
            "output_tokens": out.output_tokens,
        },
    });
    if let (Some(dst), Value::Object(src)) = (v.as_object_mut(), extra) {
        for (k, val) in src {
            dst.entry(k).or_insert(val);
        }
    }
    v
}

#[allow(clippy::too_many_arguments)]
async fn run_cli_agent_call(
    ctx: &NodeRunCtx<'_>,
    config: &Value,
    input_data: &Value,
    cli_name: &str,
    system_prompt: String,
    goal: String,
    task: String,
    bundle: Option<&GraphContextBundle>,
    model_from_defaults: bool,
) -> NodeResult {
    let ws_id = cfg_uuid(config, "workspace_id").or(ctx.run.workspace_id);
    let mut guard = ctx.wdir.lock().await;
    if guard.is_none() {
        *guard = Some(resolve_working_dir(&ctx.state.pool, ws_id, ctx.run.id).await?);
    }
    let workdir = guard.as_ref().unwrap().path.clone();
    drop(guard);

    let upstream = upstream_map_of(input_data);
    let upstream_json =
        serde_json::to_string(&Value::Object(upstream.clone())).unwrap_or_else(|_| "{}".to_string());

    let mut task_prompt = task.clone();
    if cfg_bool(config, "auto_inject_upstream", true) && !upstream.is_empty() {
        task_prompt.push_str("\n\n## Upstream Step Outputs\n");
        task_prompt.push_str(&render_upstream_block(&upstream, 6000));
    }
    if let Some(b) = bundle {
        task_prompt.push_str("\n\n## Brain Knowledge Graph Context\n");
        task_prompt.push_str(&render_graph_block(b));
    }

    let model = cfg_str(config, "model").or_else(|| {
        if model_from_defaults && !ctx.defaults.model.trim().is_empty() {
            Some(ctx.defaults.model.trim().to_string())
        } else {
            None
        }
    });

    let mut envs: Vec<(String, String)> = vec![
        ("BRAIN_UPSTREAM_JSON".to_string(), upstream_json),
        ("BRAIN_RUN_ID".to_string(), ctx.run.id.to_string()),
        ("BRAIN_PROMPT".to_string(), ctx.run.prompt.clone()),
        ("BRAIN_STEP_KEY".to_string(), ctx.node_key.to_string()),
    ];
    if let Some(w) = ws_id {
        envs.push(("BRAIN_WORKSPACE_ID".to_string(), w.to_string()));
    }
    if let Some(b) = bundle {
        envs.push((
            "BRAIN_GRAPH_CONTEXT_JSON".to_string(),
            serde_json::to_string(&b.json).unwrap_or_else(|_| "{}".to_string()),
        ));
    }

    let timeout_secs = cfg_u64(config, "timeout_seconds").unwrap_or(300).clamp(1, 3600);
    let out = invoke_cli_agent(
        ctx.state,
        CliAgentCallInput {
            cli_name: cli_name.to_string(),
            custom_command: cfg_str(config, "custom_command"),
            custom_args: cfg_string_list(config, "custom_args"),
            model,
            system_prompt,
            goal: goal.clone(),
            task_prompt,
            workdir,
            envs,
            timeout_secs,
        },
    )
    .await?;

    let stdout = truncate_str(&out.stdout, MAX_OUTPUT_BYTES);
    let stderr = truncate_str(&out.stderr, MAX_OUTPUT_BYTES);
    if out.exit_code != 0 {
        return Err(AppError::Internal(format!(
            "CLI agent '{}' exited with status {}: {}",
            out.cli_used,
            out.exit_code,
            truncate_str(if stderr.trim().is_empty() { &stdout } else { &stderr }, 4000)
        )));
    }

    let expected_output = cfg_str(config, "expected_output")
        .unwrap_or_else(|| "markdown".to_string())
        .to_lowercase();
    let parsed = if expected_output == "json" {
        extract_json_from_text(&stdout)
    } else {
        None
    };
    let first = one_line(&stdout, 160);
    let (gh, dr) = bundle.map(|b| (b.graph_hits, b.disk_reads)).unwrap_or((0, 0));
    let output = json!({
        "output": stdout.trim(),
        "response": stdout.trim(),
        "summary": format!("{} agent completed (exit 0){}", out.cli_used, if first.is_empty() { String::new() } else { format!(": {first}") }),
        "stdout": stdout,
        "stderr": stderr,
        "exit_code": out.exit_code,
        "cli_used": out.cli_used,
        "binary_path": out.binary_path,
        "json": parsed,
        "goal": goal,
        "graph_hits": gh,
        "disk_reads": dr,
        "execution_mode": "cli",
    });
    let logs = format!("{stdout}\n{stderr}").trim().to_string();
    Ok((output, logs, gh, dr))
}

/// `agent_task` (legacy + role-driven) and `crew_agent` / `ai_agent` executor.
async fn execute_agent_node(
    ctx: &NodeRunCtx<'_>,
    node_type: &str,
    config: &Value,
    input_data: &Value,
) -> NodeResult {
    let is_crew = node_type == "crew_agent";
    let agent_type = cfg_str(config, "agent_type")
        .unwrap_or_else(|| {
            if is_crew {
                "workflow-agent".to_string()
            } else {
                ctx.run.agent_type.clone()
            }
        })
        .to_lowercase();
    let execution_mode = cfg_str(config, "execution_mode")
        .unwrap_or_default()
        .to_lowercase();
    let explicit_command = cfg_str(config, "command");
    let task_text = cfg_str_any(config, &["task", "prompt"])
        .unwrap_or_else(|| ctx.run.prompt.trim().to_string());
    let goal = cfg_str(config, "goal").unwrap_or_default();
    let role = cfg_str(config, "role").unwrap_or_default();
    let system_prompt_raw = cfg_str(config, "system_prompt").unwrap_or_default();
    let expected_output = cfg_str(config, "expected_output")
        .unwrap_or_else(|| "markdown".to_string())
        .to_lowercase();
    let include_graph = cfg_bool(config, "include_brain_graph", !is_crew);
    let fallback_to_builtin = cfg_bool(config, "fallback_to_builtin", false);
    let auto_inject = cfg_bool(config, "auto_inject_upstream", true);

    // 1. Legacy explicit shell command / `shell` agent type (admin-gated at workflow save/run)
    if explicit_command.is_some() || matches!(agent_type.as_str(), "shell" | "command") {
        let bundle = gather_graph_context(ctx.state, ctx.run, config, &task_text, ctx.wdir).await?;
        return run_legacy_command_agent(
            ctx.state,
            ctx.run,
            config,
            input_data,
            ctx.wdir,
            &bundle,
            &agent_type,
            &task_text,
            explicit_command.as_deref(),
        )
        .await;
    }

    let provider_explicit = step_has_explicit_provider(config);
    let mut model_from_defaults = false;
    let cli_name: Option<String> = if execution_mode == "cli" {
        Some(
            cfg_str_any(config, &["cli_name", "agent_cli"])
                .or_else(|| map_agent_type_to_cli(&agent_type).map(str::to_string))
                .or_else(|| {
                    let d = ctx.defaults.agent_cli.trim();
                    if d.is_empty() { None } else { Some(d.to_string()) }
                })
                .unwrap_or_else(|| "claude".to_string()),
        )
    } else if matches!(execution_mode.as_str(), "llm" | "builtin" | "graph") {
        None
    } else if let Some(c) = map_agent_type_to_cli(&agent_type) {
        Some(c.to_string())
    } else if !ctx.defaults.agent_cli.trim().is_empty()
        && !provider_explicit
        && agent_type_uses_workflow_default(&agent_type)
    {
        model_from_defaults = true;
        Some(ctx.defaults.agent_cli.trim().to_string())
    } else {
        None
    };

    let bundle = if include_graph || agent_type == "brain_graph_agent" || matches!(execution_mode.as_str(), "builtin" | "graph") {
        Some(gather_graph_context(ctx.state, ctx.run, config, &task_text, ctx.wdir).await?)
    } else {
        None
    };
    let system_prompt = compose_system_prompt(
        &role,
        &system_prompt_raw,
        &expected_output,
        config.get("json_schema"),
    );

    // 2. External CLI agent delegation
    if let Some(cli) = cli_name {
        let res = run_cli_agent_call(
            ctx,
            config,
            input_data,
            &cli,
            system_prompt.clone(),
            goal.clone(),
            task_text.clone(),
            if include_graph { bundle.as_ref() } else { None },
            model_from_defaults,
        )
        .await;
        match res {
            Ok(v) => return Ok(v),
            Err(e) if fallback_to_builtin => {
                let b = match bundle {
                    Some(b) => b,
                    None => gather_graph_context(ctx.state, ctx.run, config, &task_text, ctx.wdir).await?,
                };
                let (out, logs) = deterministic_graph_agent_output(&b, &task_text, input_data, Some(e.to_string()));
                return Ok((out, logs, b.graph_hits, b.disk_reads));
            }
            Err(e) => return Err(e),
        }
    }

    // 3. Explicit builtin (deterministic, zero-LLM) Brain graph analysis
    if matches!(execution_mode.as_str(), "builtin" | "graph") {
        let b = bundle.expect("bundle computed for builtin mode");
        let (out, logs) = deterministic_graph_agent_output(&b, &task_text, input_data, None);
        return Ok((out, logs, b.graph_hits, b.disk_reads));
    }

    // 4. Crew LLM call via configured provider / workflow defaults / env / local models
    let upstream = upstream_map_of(input_data);
    let upstream_block = if auto_inject && !upstream.is_empty() {
        Some(render_upstream_block(&upstream, 6000))
    } else {
        None
    };
    let graph_block = if include_graph {
        bundle.as_ref().map(render_graph_block)
    } else {
        None
    };
    let user_prompt = compose_user_prompt(
        &goal,
        &task_text,
        upstream_block.as_deref(),
        graph_block.as_deref(),
    );

    let implicit_provider = !provider_explicit
        && ctx.defaults.provider_id.is_none()
        && ctx.defaults.model.trim().is_empty();
    let is_graph_agent = agent_type == "brain_graph_agent";
    let graceful_fallback = (is_graph_agent && implicit_provider) || fallback_to_builtin;
    let timeout_secs = cfg_u64(config, "timeout_seconds")
        .unwrap_or(if is_graph_agent && implicit_provider { 12 } else { 180 })
        .clamp(1, 1800);

    let llm_in = build_llm_input(
        config,
        ctx.defaults,
        system_prompt.clone(),
        user_prompt.clone(),
        expected_output == "json",
        timeout_secs,
    );

    let (gh, dr) = bundle.as_ref().map(|b| (b.graph_hits, b.disk_reads)).unwrap_or((0, 0));
    match call_llm_bounded(ctx.state, llm_in).await {
        Ok(out) => {
            let extra = json!({
                "agent_type": agent_type,
                "role": role,
                "goal": goal,
                "task": task_text,
                "expected_output": expected_output,
                "execution_mode": "llm",
                "graph_hits": gh,
                "disk_reads": dr,
                "context_source": if include_graph { "graph_first+llm" } else { "llm" },
                "upstream_keys": upstream.keys().cloned().collect::<Vec<_>>(),
            });
            let v = llm_step_output(&out, &expected_output, extra);
            let logs = format!(
                "LLM {}/{} (in={:?}, out={:?} tokens)\n{}",
                out.provider_used,
                out.model_used,
                out.input_tokens,
                out.output_tokens,
                truncate_str(out.text.trim(), 4000)
            );
            Ok((v, logs, gh, dr))
        }
        Err(e) if graceful_fallback => {
            let b = match bundle {
                Some(b) => b,
                None => gather_graph_context(ctx.state, ctx.run, config, &task_text, ctx.wdir).await?,
            };
            let (out, logs) = deterministic_graph_agent_output(&b, &task_text, input_data, Some(e.to_string()));
            Ok((out, format!("[llm unavailable: {e}] falling back to deterministic graph analysis\n{logs}"), b.graph_hits, b.disk_reads))
        }
        Err(e) => Err(AppError::BadGateway(format!("LLM call failed: {e}"))),
    }
}

async fn execute_cli_agent_node(ctx: &NodeRunCtx<'_>, config: &Value, input_data: &Value) -> NodeResult {
    let mut model_from_defaults = false;
    let cli_name = cfg_str_any(config, &["cli_name", "agent_cli", "cli"])
        .or_else(|| {
            let d = ctx.defaults.agent_cli.trim();
            if d.is_empty() {
                None
            } else {
                model_from_defaults = true;
                Some(d.to_string())
            }
        })
        .unwrap_or_else(|| "claude".to_string())
        .to_lowercase();
    let role = cfg_str(config, "role").unwrap_or_default();
    let system_prompt_raw = cfg_str(config, "system_prompt").unwrap_or_default();
    let goal = cfg_str(config, "goal").unwrap_or_default();
    let task = cfg_str_any(config, &["task", "prompt"]).unwrap_or_else(|| ctx.run.prompt.trim().to_string());
    let expected_output = cfg_str(config, "expected_output")
        .unwrap_or_else(|| "markdown".to_string())
        .to_lowercase();
    let system_prompt = compose_system_prompt(&role, &system_prompt_raw, &expected_output, config.get("json_schema"));
    let bundle = if cfg_bool(config, "include_brain_graph", false) {
        Some(gather_graph_context(ctx.state, ctx.run, config, &task, ctx.wdir).await?)
    } else {
        None
    };
    run_cli_agent_call(
        ctx,
        config,
        input_data,
        &cli_name,
        system_prompt,
        goal,
        task,
        bundle.as_ref(),
        model_from_defaults,
    )
    .await
}

async fn execute_crew_synthesizer_node(ctx: &NodeRunCtx<'_>, config: &Value, input_data: &Value) -> NodeResult {
    let mut candidates = upstream_map_of(input_data);
    if candidates.is_empty() {
        candidates = ctx.steps.clone();
    }
    let role = cfg_str(config, "role").unwrap_or_else(|| "a Lead Synthesizer and critical reviewer".to_string());
    let system_raw = cfg_str(config, "system_prompt").unwrap_or_else(|| {
        "You compare, critique and merge the outputs of multiple specialist agents into one superior answer. Call out agreements, disagreements, errors and gaps, then deliver a single final recommendation.".to_string()
    });
    let goal = cfg_str(config, "goal").unwrap_or_default();
    let rubric = cfg_str_any(config, &["rubric", "task", "prompt"]).unwrap_or_else(|| {
        "Compare the candidate outputs, critique their strengths and weaknesses, and produce one merged best answer.".to_string()
    });
    let expected_output = cfg_str(config, "expected_output")
        .unwrap_or_else(|| "markdown".to_string())
        .to_lowercase();

    let mut brief = String::new();
    for (k, v) in &candidates {
        let role_label = v
            .get("role")
            .and_then(|r| r.as_str())
            .filter(|r| !r.trim().is_empty())
            .map(|r| format!(" — {r}"))
            .unwrap_or_default();
        let model_label = v
            .get("model")
            .and_then(|r| r.as_str())
            .filter(|r| !r.trim().is_empty())
            .map(|r| format!(" ({r})"))
            .unwrap_or_default();
        brief.push_str(&format!(
            "### Candidate `{k}`{role_label}{model_label}\n{}\n\n",
            truncate_str(primary_text(v).trim(), 8000)
        ));
    }
    let candidate_keys: Vec<String> = candidates.keys().cloned().collect();

    let system_prompt = compose_system_prompt(&role, &system_raw, &expected_output, config.get("json_schema"));
    let mut user_prompt = String::new();
    if !goal.is_empty() {
        user_prompt.push_str(&format!("## Goal\n{goal}\n\n"));
    }
    user_prompt.push_str(&format!("## Rubric / Task\n{rubric}\n\n"));
    user_prompt.push_str(&format!(
        "## Candidate Outputs ({})\n{}",
        candidates.len(),
        if brief.trim().is_empty() { "(no upstream outputs were provided)".to_string() } else { brief.trim_end().to_string() }
    ));

    let timeout_secs = cfg_u64(config, "timeout_seconds").unwrap_or(180).clamp(1, 1800);
    let llm_in = build_llm_input(config, ctx.defaults, system_prompt, user_prompt, expected_output == "json", timeout_secs);
    match call_llm_bounded(ctx.state, llm_in).await {
        Ok(out) => {
            let extra = json!({
                "role": role,
                "goal": goal,
                "candidates": candidate_keys,
                "candidate_count": candidates.len(),
                "execution_mode": "llm",
            });
            let v = llm_step_output(&out, &expected_output, extra);
            let logs = format!(
                "Synthesized {} candidate(s) via {}/{}",
                candidates.len(),
                out.provider_used,
                out.model_used
            );
            Ok((v, logs, 0, 0))
        }
        Err(e) if cfg_bool(config, "fallback_to_builtin", false) => {
            let text = format!(
                "# Synthesis (offline fallback)\n\nLLM unavailable ({e}); concatenated {} candidate output(s):\n\n{}",
                candidates.len(),
                brief.trim_end()
            );
            let v = json!({
                "output": text,
                "summary": format!("Offline synthesis of {} candidate(s)", candidates.len()),
                "candidates": candidate_keys,
                "llm_fallback": true,
                "llm_error": e.to_string(),
            });
            Ok((v, text, 0, 0))
        }
        Err(e) => Err(AppError::BadGateway(format!("Agent synthesizer LLM call failed: {e}"))),
    }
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

    let timeout_secs = cfg_u64(config, "timeout_seconds")
        .unwrap_or(DEFAULT_SHELL_TIMEOUT_SECS)
        .clamp(1, 600);

    let interpreter = cfg_str(config, "interpreter")
        .unwrap_or_else(|| "sh".to_string())
        .to_lowercase();

    let mut cmd = match interpreter.as_str() {
        "python3" | "python" => {
            let mut c = Command::new("python3");
            c.arg("-c").arg(command_str);
            c
        }
        "node" | "nodejs" => {
            let mut c = Command::new("node");
            c.arg("-e").arg(command_str);
            c
        }
        "bash" => {
            let mut c = Command::new("bash");
            c.arg("-c").arg(command_str);
            c
        }
        _ => {
            let mut c = Command::new("sh");
            c.arg("-c").arg(command_str);
            c
        }
    };
    cmd.current_dir(&workdir)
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

    let summary = format!("shell_cmd ({interpreter}) completed (exit 0)");
    let logs = format!("{stdout}\n{stderr}").trim().to_string();
    let output = json!({
        "output": stdout.trim(),
        "summary": summary,
        "interpreter": interpreter,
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

    let mut tags = cfg_string_list(config, "tags");
    if tags.is_empty() {
        tags = vec!["agent-run".to_string(), node_key.to_string()];
    }

    let res = store_turn(
        state,
        StoreTurnInput {
            attachments: vec![],
            source_agent,
            topic,
            user_message: None,
            assistant_message: None,
            content: Some(content.clone()),
            role: Some("assistant".to_string()),
            thread_id: None,
            thread_title: Some(thread_title),
            date: None,
            model: None,
            summary: Some(summary.clone()),
            tags,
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
        "output": summary,
        "summary": summary,
        "thread_id": res.thread_id,
        "topic_id": res.topic_id,
        "memory_ids": res.memory_ids,
        "memory_type": "agent_run",
    });

    Ok((output, summary, 0, 0))
}

// =============================================================================
// Step Config Helpers, {{...}} Interpolation Engine & Output Normalization
// =============================================================================

type NodeResult = AppResult<(Value, String, i32, i32)>;

pub const WORKFLOW_NODE_TYPES: &[&str] = &[
    "crew_agent",
    "agent_task",
    "cli_agent",
    "crew_synthesizer",
    "db_query",
    "graph_query",
    "store_memory",
    "connector_fetch",
    "web_search",
    "web_fetch",
    "http_request",
    "mcp_tool",
    "shell_cmd",
    "condition_router",
    "parallel_map",
    "transform_json",
];

pub fn normalize_node_type(raw: &str) -> Option<String> {
    let t = raw.trim().to_lowercase().replace('-', "_");
    let mapped = match t.as_str() {
        "ai_agent" => "crew_agent",
        "command" | "shell" => "shell_cmd",
        "condition" | "router" | "if_else" => "condition_router",
        "synthesizer" | "agent_synthesizer" => "crew_synthesizer",
        "sql" => "db_query",
        "http" => "http_request",
        "mcp" => "mcp_tool",
        "map" => "parallel_map",
        "transform" => "transform_json",
        other => other,
    };
    if WORKFLOW_NODE_TYPES.contains(&mapped) {
        Some(mapped.to_string())
    } else {
        None
    }
}

#[derive(Debug, Clone, Default)]
pub struct WorkflowDefaults {
    pub provider_id: Option<Uuid>,
    pub model: String,
    pub agent_cli: String,
}

struct NodeRunCtx<'a> {
    state: &'a AppState,
    run: &'a TaskRun,
    node_key: &'a str,
    defaults: &'a WorkflowDefaults,
    steps: &'a serde_json::Map<String, Value>,
    wdir: &'a tokio::sync::Mutex<Option<WorkingDirGuard>>,
}

fn cfg_str(c: &Value, k: &str) -> Option<String> {
    match c.get(k)? {
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        }
        Value::Null => None,
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        other => Some(other.to_string()),
    }
}

fn cfg_str_any(c: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| cfg_str(c, k))
}

fn cfg_bool(c: &Value, k: &str, default: bool) -> bool {
    match c.get(k) {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => match s.trim().to_lowercase().as_str() {
            "true" | "1" | "yes" | "on" => true,
            "false" | "0" | "no" | "off" => false,
            _ => default,
        },
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0).unwrap_or(default),
        _ => default,
    }
}

fn cfg_u64(c: &Value, k: &str) -> Option<u64> {
    match c.get(k)? {
        Value::Number(n) => n
            .as_u64()
            .or_else(|| n.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64)),
        Value::String(s) => s.trim().parse::<f64>().ok().filter(|f| *f >= 0.0).map(|f| f as u64),
        _ => None,
    }
}

fn cfg_f64(c: &Value, k: &str) -> Option<f64> {
    match c.get(k)? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

fn cfg_uuid(c: &Value, k: &str) -> Option<Uuid> {
    c.get(k)?.as_str().and_then(|s| Uuid::parse_str(s.trim()).ok())
}

fn cfg_string_list(c: &Value, k: &str) -> Vec<String> {
    match c.get(k) {
        Some(Value::Array(a)) => a
            .iter()
            .map(value_to_plain_string)
            .filter(|s| !s.is_empty())
            .collect(),
        Some(Value::String(s)) => s.split_whitespace().map(str::to_string).collect(),
        _ => Vec::new(),
    }
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn value_to_plain_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => serde_json::to_string_pretty(other).unwrap_or_default(),
    }
}

/// Primary human-readable string of a step output: output / response / text / stdout / summary / JSON.
fn primary_text(v: &Value) -> String {
    match v {
        Value::Object(m) => {
            for k in ["output", "response", "text", "stdout", "summary"] {
                if let Some(Value::String(s)) = m.get(k) {
                    if !s.trim().is_empty() {
                        return s.clone();
                    }
                }
            }
            serde_json::to_string_pretty(v).unwrap_or_default()
        }
        other => value_to_plain_string(other),
    }
}

fn one_line(s: &str, max_chars: usize) -> String {
    let line = s
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with("```"))
        .unwrap_or("");
    let line = line.trim_start_matches('#').trim();
    if line.chars().count() <= max_chars {
        line.to_string()
    } else {
        format!("{}…", line.chars().take(max_chars).collect::<String>())
    }
}

/// Extract a JSON value from raw text, ```json fences, or the first {...} / [...] span.
fn extract_json_from_text(text: &str) -> Option<Value> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    if let Ok(v) = serde_json::from_str::<Value>(t) {
        if v.is_object() || v.is_array() {
            return Some(v);
        }
    }
    let mut search = t;
    while let Some(start) = search.find("```") {
        let after = &search[start + 3..];
        let body_start = after.find('\n').map(|i| i + 1).unwrap_or(0);
        let body = &after[body_start..];
        if let Some(end) = body.find("```") {
            if let Ok(v) = serde_json::from_str::<Value>(body[..end].trim()) {
                return Some(v);
            }
            search = &body[end + 3..];
        } else {
            break;
        }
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

fn split_path(path: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut chars = path.trim().chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '.' => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            '[' => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
                let mut inner = String::new();
                for n in chars.by_ref() {
                    if n == ']' {
                        break;
                    }
                    inner.push(n);
                }
                let t = inner.trim().trim_matches(|c| c == '"' || c == '\'').to_string();
                if !t.is_empty() {
                    out.push(t);
                }
            }
            _ => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn lookup_path(root: &Value, segs: &[String]) -> Option<Value> {
    let mut cur = root.clone();
    for seg in segs {
        cur = match cur {
            Value::Object(mut m) => m.remove(seg.as_str())?,
            Value::Array(a) => {
                if seg == "length" || seg == "count" {
                    Value::from(a.len())
                } else {
                    let idx: i64 = seg.parse().ok()?;
                    let i = if idx < 0 { a.len() as i64 + idx } else { idx };
                    if i < 0 {
                        return None;
                    }
                    a.into_iter().nth(i as usize)?
                }
            }
            Value::String(s) => {
                if seg == "length" {
                    Value::from(s.chars().count())
                } else {
                    let parsed = extract_json_from_text(&s)?;
                    lookup_path(&parsed, std::slice::from_ref(seg))?
                }
            }
            _ => return None,
        };
    }
    Some(cur)
}

struct InterpCtx<'a> {
    prompt: &'a str,
    input: &'a Value,
    steps: &'a serde_json::Map<String, Value>,
    previous: Option<&'a str>,
    extras: Option<&'a serde_json::Map<String, Value>>,
}

impl<'a> InterpCtx<'a> {
    fn resolve_step(&self, key: &str, rest: &[String]) -> Option<Value> {
        let out = self.steps.get(key)?;
        if rest.is_empty() {
            return Some(Value::String(primary_text(out)));
        }
        if rest.len() == 1 && rest[0] == "output" {
            return match out.get("output") {
                Some(v) if !v.is_null() => Some(v.clone()),
                _ => Some(Value::String(primary_text(out))),
            };
        }
        if let Some(v) = lookup_path(out, rest) {
            return Some(v);
        }
        if let Some(j) = out.get("json").filter(|j| !j.is_null()) {
            if let Some(v) = lookup_path(j, rest) {
                return Some(v);
            }
        }
        None
    }

    fn resolve(&self, expr: &str) -> Option<Value> {
        let segs = split_path(expr);
        let (root, rest) = segs.split_first()?;
        if let Some(ex) = self.extras {
            if let Some(v) = ex.get(root.as_str()) {
                return lookup_path(v, rest);
            }
        }
        match root.as_str() {
            "prompt" if rest.is_empty() => Some(Value::String(self.prompt.to_string())),
            "input" => lookup_path(self.input, rest),
            "upstream" | "steps" => {
                let (k, r) = match rest.split_first() {
                    Some(x) => x,
                    None => return Some(Value::Object(self.steps.clone())),
                };
                self.resolve_step(k, r)
            }
            "previous" | "prev" if !self.steps.contains_key(root.as_str()) => {
                let k = self.previous?;
                self.resolve_step(k, rest)
            }
            "now" if rest.is_empty() && !self.steps.contains_key("now") => {
                Some(Value::String(Utc::now().to_rfc3339()))
            }
            _ => self.resolve_step(root, rest),
        }
    }
}

fn placeholder_kept_verbatim(expr: &str, ctx: &InterpCtx<'_>) -> bool {
    if ctx.extras.is_some() {
        return false;
    }
    let segs = split_path(expr);
    matches!(segs.first().map(String::as_str), Some("item") | Some("index"))
}

fn interpolate_str(s: &str, ctx: &InterpCtx<'_>, unresolved: &mut Vec<String>) -> Value {
    if !s.contains("{{") {
        return Value::String(s.to_string());
    }
    let t = s.trim();
    if t.starts_with("{{") && t.ends_with("}}") && t.matches("{{").count() == 1 {
        let inner = &t[2..t.len() - 2];
        if let Some(v) = ctx.resolve(inner) {
            return v;
        }
        if placeholder_kept_verbatim(inner, ctx) {
            return Value::String(s.to_string());
        }
        unresolved.push(inner.trim().to_string());
        return Value::String(String::new());
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        match after.find("}}") {
            Some(end) => {
                let inner = &after[..end];
                match ctx.resolve(inner) {
                    Some(v) => out.push_str(&value_to_plain_string(&v)),
                    None => {
                        if placeholder_kept_verbatim(inner, ctx) {
                            out.push_str(&rest[start..start + 2 + end + 2]);
                        } else {
                            unresolved.push(inner.trim().to_string());
                        }
                    }
                }
                rest = &after[end + 2..];
            }
            None => {
                out.push_str(&rest[start..]);
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    Value::String(out)
}

fn interpolate_value(v: &Value, ctx: &InterpCtx<'_>, unresolved: &mut Vec<String>) -> Value {
    match v {
        Value::String(s) => interpolate_str(s, ctx, unresolved),
        Value::Array(a) => Value::Array(a.iter().map(|x| interpolate_value(x, ctx, unresolved)).collect()),
        Value::Object(m) => Value::Object(
            m.iter()
                .map(|(k, x)| (k.clone(), interpolate_value(x, ctx, unresolved)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Ensure every step output has a top-level string `output` and a one-line `summary`.
fn finalize_output(out: Value, logs: &str) -> Value {
    let mut map = match out {
        Value::Object(m) => m,
        other => {
            let mut m = serde_json::Map::new();
            m.insert("json".into(), other);
            m
        }
    };
    let output_ok = matches!(map.get("output"), Some(Value::String(s)) if !s.trim().is_empty());
    if !output_ok {
        let existing = map
            .get("output")
            .cloned()
            .filter(|v| !v.is_null() && v.as_str().map(|s| !s.trim().is_empty()).unwrap_or(true));
        let text = if let Some(v) = existing {
            if !map.contains_key("json") || map.get("json").map(Value::is_null).unwrap_or(false) {
                map.insert("json".into(), v.clone());
            }
            value_to_plain_string(&v)
        } else {
            ["response", "text", "stdout", "summary"]
                .iter()
                .find_map(|k| {
                    map.get(*k)
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
                .or_else(|| {
                    ["json", "rows", "results", "items"].iter().find_map(|k| {
                        map.get(*k)
                            .filter(|v| !v.is_null())
                            .map(|v| serde_json::to_string_pretty(v).unwrap_or_default())
                    })
                })
                .unwrap_or_else(|| logs.trim().to_string())
        };
        map.insert("output".into(), Value::String(text));
    }
    let summary_ok = matches!(map.get("summary"), Some(Value::String(s)) if !s.trim().is_empty());
    if !summary_ok {
        let out_text = map.get("output").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let s = one_line(&out_text, 200);
        map.insert(
            "summary".into(),
            Value::String(if s.is_empty() { "Step completed".into() } else { s }),
        );
    }
    Value::Object(map)
}

fn redact_secrets(v: &Value) -> Value {
    match v {
        Value::Object(m) => Value::Object(
            m.iter()
                .map(|(k, x)| {
                    let lk = k.to_lowercase();
                    let secret = matches!(
                        lk.as_str(),
                        "api_key" | "apikey" | "token" | "bearer_token" | "password" | "secret" | "authorization" | "x-api-key" | "x-subscription-token"
                    ) || lk.ends_with("_secret")
                        || lk.ends_with("_password");
                    if secret && x.as_str().map(|s| !s.is_empty()).unwrap_or(false) {
                        (k.clone(), Value::String("***".into()))
                    } else if lk == "inline_dsn" {
                        (k.clone(), Value::String(redact_dsn(&value_to_plain_string(x))))
                    } else {
                        (k.clone(), redact_secrets(x))
                    }
                })
                .collect(),
        ),
        Value::Array(a) => Value::Array(a.iter().map(redact_secrets).collect()),
        other => other.clone(),
    }
}

fn redact_dsn(dsn: &str) -> String {
    match url::Url::parse(dsn) {
        Ok(mut u) if u.password().is_some() => {
            let _ = u.set_password(Some("***"));
            u.to_string()
        }
        _ => dsn.to_string(),
    }
}

// =============================================================================
// Minimal Backtracking Regex (condition_router `regex` operator; no extra crates)
// =============================================================================

mod mini_regex {
    use std::cell::Cell;

    const STEP_LIMIT: usize = 2_000_000;
    pub const MAX_TEXT_CHARS: usize = 20_000;

    #[derive(Debug, Clone)]
    enum ClassItem {
        Ch(char),
        Range(char, char),
        Digit(bool),
        Word(bool),
        Space(bool),
    }

    #[derive(Debug, Clone)]
    enum Node {
        Lit(char),
        Any,
        Class(Vec<ClassItem>, bool),
        Start,
        End,
        WordB(bool),
        Group(Vec<Vec<Node>>),
        Repeat(Box<Node>, usize, Option<usize>),
    }

    enum Esc {
        Item(ClassItem),
        Boundary(bool),
        Lit(char),
    }

    struct Parser {
        c: Vec<char>,
        i: usize,
    }

    impl Parser {
        fn peek(&self) -> Option<char> {
            self.c.get(self.i).copied()
        }

        fn parse_alts(&mut self, depth: usize) -> Result<Vec<Vec<Node>>, String> {
            let mut alts: Vec<Vec<Node>> = vec![Vec::new()];
            while let Some(ch) = self.peek() {
                match ch {
                    '|' => {
                        self.i += 1;
                        alts.push(Vec::new());
                    }
                    ')' => {
                        if depth == 0 {
                            return Err("unbalanced ')'".into());
                        }
                        return Ok(alts);
                    }
                    _ => {
                        let atom = self.parse_atom(depth)?;
                        let node = self.parse_quant(atom)?;
                        alts.last_mut().unwrap().push(node);
                    }
                }
            }
            if depth > 0 {
                return Err("missing ')'".into());
            }
            Ok(alts)
        }

        fn parse_escape(&mut self) -> Result<Esc, String> {
            let ch = self.peek().ok_or("trailing backslash")?;
            self.i += 1;
            Ok(match ch {
                'd' => Esc::Item(ClassItem::Digit(false)),
                'D' => Esc::Item(ClassItem::Digit(true)),
                'w' => Esc::Item(ClassItem::Word(false)),
                'W' => Esc::Item(ClassItem::Word(true)),
                's' => Esc::Item(ClassItem::Space(false)),
                'S' => Esc::Item(ClassItem::Space(true)),
                'b' => Esc::Boundary(false),
                'B' => Esc::Boundary(true),
                'n' => Esc::Lit('\n'),
                't' => Esc::Lit('\t'),
                'r' => Esc::Lit('\r'),
                c => Esc::Lit(c),
            })
        }

        fn parse_atom(&mut self, depth: usize) -> Result<Node, String> {
            let ch = self.peek().ok_or("unexpected end of pattern")?;
            self.i += 1;
            Ok(match ch {
                '.' => Node::Any,
                '^' => Node::Start,
                '$' => Node::End,
                '(' => {
                    if self.peek() == Some('?') {
                        self.i += 1;
                        if self.peek() == Some(':') {
                            self.i += 1;
                        } else {
                            return Err("only (?:...) non-capturing groups are supported".into());
                        }
                    }
                    let alts = self.parse_alts(depth + 1)?;
                    if self.peek() != Some(')') {
                        return Err("missing ')'".into());
                    }
                    self.i += 1;
                    Node::Group(alts)
                }
                '[' => self.parse_class()?,
                '\\' => match self.parse_escape()? {
                    Esc::Item(it) => Node::Class(vec![it], false),
                    Esc::Boundary(neg) => Node::WordB(neg),
                    Esc::Lit(c) => Node::Lit(c),
                },
                '*' | '+' | '?' => return Err(format!("nothing to repeat before '{ch}'")),
                c => Node::Lit(c),
            })
        }

        fn parse_class(&mut self) -> Result<Node, String> {
            let mut neg = false;
            if self.peek() == Some('^') {
                neg = true;
                self.i += 1;
            }
            let mut items = Vec::new();
            let mut first = true;
            loop {
                let ch = self.peek().ok_or("missing ']'")?;
                if ch == ']' && !first {
                    self.i += 1;
                    break;
                }
                first = false;
                self.i += 1;
                let start = if ch == '\\' {
                    match self.parse_escape()? {
                        Esc::Item(it) => {
                            items.push(it);
                            continue;
                        }
                        Esc::Lit(c) => c,
                        Esc::Boundary(_) => '\u{8}',
                    }
                } else {
                    ch
                };
                if self.peek() == Some('-') && self.c.get(self.i + 1).map_or(false, |c| *c != ']') {
                    self.i += 1;
                    let mut end = self.peek().ok_or("bad class range")?;
                    self.i += 1;
                    if end == '\\' {
                        match self.parse_escape()? {
                            Esc::Lit(c) => end = c,
                            _ => return Err("bad class range".into()),
                        }
                    }
                    items.push(ClassItem::Range(start, end));
                } else {
                    items.push(ClassItem::Ch(start));
                }
            }
            Ok(Node::Class(items, neg))
        }

        fn read_num(&mut self) -> String {
            let mut s = String::new();
            while let Some(c) = self.peek().filter(|c| c.is_ascii_digit()) {
                s.push(c);
                self.i += 1;
            }
            s
        }

        fn parse_quant(&mut self, atom: Node) -> Result<Node, String> {
            let mut node = atom;
            loop {
                let (min, max) = match self.peek() {
                    Some('*') => {
                        self.i += 1;
                        (0, None)
                    }
                    Some('+') => {
                        self.i += 1;
                        (1, None)
                    }
                    Some('?') => {
                        self.i += 1;
                        (0, Some(1))
                    }
                    Some('{') => {
                        let save = self.i;
                        self.i += 1;
                        let n = self.read_num();
                        if n.is_empty() {
                            self.i = save;
                            return Ok(node);
                        }
                        let min: usize = n.parse().map_err(|_| "bad repeat count")?;
                        let max = if self.peek() == Some(',') {
                            self.i += 1;
                            let m = self.read_num();
                            if m.is_empty() {
                                None
                            } else {
                                Some(m.parse::<usize>().map_err(|_| "bad repeat count")?)
                            }
                        } else {
                            Some(min)
                        };
                        if self.peek() != Some('}') {
                            self.i = save;
                            return Ok(node);
                        }
                        self.i += 1;
                        (min, max)
                    }
                    _ => return Ok(node),
                };
                if self.peek() == Some('?') {
                    self.i += 1; // lazy quantifier: irrelevant for is_match
                }
                if matches!(node, Node::Start | Node::End | Node::WordB(_)) {
                    return Err("cannot repeat an anchor".into());
                }
                node = Node::Repeat(Box::new(node), min, max.map(|m| m.max(min)));
            }
        }
    }

    pub struct Regex {
        alts: Vec<Vec<Node>>,
        ci: bool,
    }

    pub fn compile(pattern: &str) -> Result<Regex, String> {
        let (ci, body) = match pattern.strip_prefix("(?i)") {
            Some(rest) => (true, rest),
            None => (false, pattern),
        };
        let mut p = Parser { c: body.chars().collect(), i: 0 };
        let alts = p.parse_alts(0)?;
        Ok(Regex { alts, ci })
    }

    struct Matcher<'a> {
        t: &'a [char],
        ci: bool,
        steps: Cell<usize>,
    }

    impl<'a> Matcher<'a> {
        fn eq(&self, a: char, b: char) -> bool {
            if self.ci {
                a == b || a.to_lowercase().eq(b.to_lowercase())
            } else {
                a == b
            }
        }

        fn class_item(&self, it: &ClassItem, c: char) -> bool {
            match it {
                ClassItem::Ch(x) => self.eq(*x, c),
                ClassItem::Range(a, b) => {
                    if *a <= c && c <= *b {
                        return true;
                    }
                    if self.ci {
                        let lc = c.to_lowercase().next().unwrap_or(c);
                        let uc = c.to_uppercase().next().unwrap_or(c);
                        return (*a <= lc && lc <= *b) || (*a <= uc && uc <= *b);
                    }
                    false
                }
                ClassItem::Digit(neg) => c.is_ascii_digit() != *neg,
                ClassItem::Word(neg) => (c.is_alphanumeric() || c == '_') != *neg,
                ClassItem::Space(neg) => c.is_whitespace() != *neg,
            }
        }

        fn is_word(&self, i: usize) -> bool {
            self.t.get(i).map_or(false, |c| c.is_alphanumeric() || *c == '_')
        }

        fn single(&self, n: &Node, i: usize) -> Option<usize> {
            let len = self.t.len();
            match n {
                Node::Lit(c) => (i < len && self.eq(*c, self.t[i])).then_some(i + 1),
                Node::Any => (i < len && self.t[i] != '\n').then_some(i + 1),
                Node::Class(items, neg) => {
                    if i >= len {
                        return None;
                    }
                    let c = self.t[i];
                    let hit = items.iter().any(|it| self.class_item(it, c));
                    (hit != *neg).then_some(i + 1)
                }
                Node::Start => (i == 0).then_some(i),
                Node::End => (i == len).then_some(i),
                Node::WordB(neg) => {
                    let b = (i > 0 && self.is_word(i - 1)) != self.is_word(i);
                    (b != *neg).then_some(i)
                }
                _ => None,
            }
        }

        fn seq(&self, nodes: &[Node], i: usize, k: &mut dyn FnMut(usize) -> bool) -> bool {
            let s = self.steps.get() + 1;
            self.steps.set(s);
            if s > STEP_LIMIT {
                return false;
            }
            let (first, rest) = match nodes.split_first() {
                Some(x) => x,
                None => return k(i),
            };
            match first {
                Node::Group(alts) => {
                    for alt in alts {
                        if self.seq(alt, i, &mut |j| self.seq(rest, j, &mut *k)) {
                            return true;
                        }
                    }
                    false
                }
                Node::Repeat(inner, min, max) => self.rep(inner, *min, *max, 0, rest, i, k),
                other => match self.single(other, i) {
                    Some(j) => self.seq(rest, j, k),
                    None => false,
                },
            }
        }

        #[allow(clippy::too_many_arguments)]
        fn rep(
            &self,
            inner: &Node,
            min: usize,
            max: Option<usize>,
            count: usize,
            rest: &[Node],
            i: usize,
            k: &mut dyn FnMut(usize) -> bool,
        ) -> bool {
            if max.map_or(true, |m| count < m) {
                let one = std::slice::from_ref(inner);
                let matched = self.seq(one, i, &mut |j| {
                    if j == i && count >= min {
                        false
                    } else {
                        self.rep(inner, min, max, count + 1, rest, j, &mut *k)
                    }
                });
                if matched {
                    return true;
                }
            }
            count >= min && self.seq(rest, i, k)
        }
    }

    impl Regex {
        pub fn is_match(&self, text: &str) -> bool {
            let t: Vec<char> = text.chars().take(MAX_TEXT_CHARS).collect();
            let m = Matcher {
                t: &t,
                ci: self.ci,
                steps: Cell::new(0),
            };
            let seq = [Node::Group(self.alts.clone())];
            for start in 0..=t.len() {
                if m.seq(&seq, start, &mut |_| true) {
                    return true;
                }
                if m.steps.get() > STEP_LIMIT {
                    return false;
                }
            }
            false
        }
    }
}

/// Run the mini regex on a dedicated large-stack thread (deep backtracking safety).
async fn regex_is_match(pattern: &str, text: &str, case_insensitive: bool) -> AppResult<bool> {
    let pat = if case_insensitive && !pattern.starts_with("(?i)") {
        format!("(?i){pattern}")
    } else {
        pattern.to_string()
    };
    let re = mini_regex::compile(&pat)
        .map_err(|e| AppError::BadRequest(format!("Invalid regex '{pattern}': {e}")))?;
    let text = text.chars().take(mini_regex::MAX_TEXT_CHARS).collect::<String>();
    tokio::task::spawn_blocking(move || {
        std::thread::Builder::new()
            .stack_size(256 * 1024 * 1024)
            .spawn(move || re.is_match(&text))
            .map_err(|e| format!("spawn failed: {e}"))?
            .join()
            .map_err(|_| "regex thread panicked".to_string())
    })
    .await
    .map_err(|e| AppError::Internal(format!("regex task failed: {e}")))?
    .map_err(AppError::Internal)
}

// =============================================================================
// HTTP Safety, HTML Extraction & Shared HTTP Helpers
// =============================================================================

const BROWSER_USER_AGENT: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const WORKFLOW_USER_AGENT: &str = "Brain-Workflow/1.0 (+https://github.com/brain)";
const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;

fn is_blocked_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            v4.is_link_local() || v4.octets() == [169, 254, 169, 254] || v4.octets() == [100, 100, 100, 200]
        }
        std::net::IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_ip(std::net::IpAddr::V4(mapped));
            }
            (v6.segments()[0] & 0xffc0) == 0xfe80
                || v6.segments() == [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254]
        }
    }
}

fn is_blocked_host_name(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_lowercase();
    h == "metadata.google.internal"
        || h == "metadata"
        || h == "instance-data"
        || h.ends_with(".metadata.google.internal")
}

fn url_host_blocked(u: &url::Url) -> bool {
    match u.host() {
        Some(url::Host::Ipv4(ip)) => is_blocked_ip(std::net::IpAddr::V4(ip)),
        Some(url::Host::Ipv6(ip)) => is_blocked_ip(std::net::IpAddr::V6(ip)),
        Some(url::Host::Domain(d)) => is_blocked_host_name(d),
        None => true,
    }
}

async fn ensure_safe_fetch_url(raw: &str) -> AppResult<url::Url> {
    let parsed = url::Url::parse(raw.trim())
        .map_err(|e| AppError::BadRequest(format!("Invalid URL '{raw}': {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::BadRequest(format!(
            "Only http(s) URLs are allowed (got '{}')",
            parsed.scheme()
        )));
    }
    if url_host_blocked(&parsed) {
        return Err(AppError::Forbidden(
            "Requests to cloud metadata / link-local addresses are blocked".into(),
        ));
    }
    if let Some(url::Host::Domain(d)) = parsed.host() {
        let port = parsed.port_or_known_default().unwrap_or(80);
        if let Ok(addrs) = tokio::net::lookup_host((d, port)).await {
            for a in addrs {
                if is_blocked_ip(a.ip()) {
                    return Err(AppError::Forbidden(format!(
                        "Host '{d}' resolves to a blocked metadata / link-local address"
                    )));
                }
            }
        }
    }
    Ok(parsed)
}

fn safe_http_client(timeout_secs: u64, user_agent: &str) -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs.max(1)))
        .connect_timeout(std::time::Duration::from_secs(timeout_secs.clamp(1, 15)))
        .user_agent(user_agent)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if url_host_blocked(attempt.url()) {
                attempt.error("redirect to blocked metadata / link-local host")
            } else if attempt.previous().len() >= 8 {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client build failed: {e}")))
}

async fn read_body_capped(mut resp: reqwest::Response, max_bytes: usize) -> (String, bool) {
    let mut buf: Vec<u8> = Vec::new();
    let mut truncated = false;
    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                if buf.len() + chunk.len() > max_bytes {
                    let take = max_bytes.saturating_sub(buf.len());
                    buf.extend_from_slice(&chunk[..take]);
                    truncated = true;
                    break;
                }
                buf.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(e) => {
                if buf.is_empty() {
                    return (format!("<failed reading body: {e}>"), false);
                }
                break;
            }
        }
    }
    (String::from_utf8_lossy(&buf).to_string(), truncated)
}

fn decode_html_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(pos) = rest.find('&') {
        out.push_str(&rest[..pos]);
        let after = &rest[pos..];
        let semi = after[..after.len().min(12)].find(';');
        if let Some(end) = semi {
            let ent = &after[1..end];
            let decoded: Option<String> = match ent {
                "amp" => Some("&".into()),
                "lt" => Some("<".into()),
                "gt" => Some(">".into()),
                "quot" => Some("\"".into()),
                "apos" => Some("'".into()),
                "nbsp" => Some(" ".into()),
                "ndash" => Some("–".into()),
                "mdash" => Some("—".into()),
                "hellip" => Some("…".into()),
                "rsquo" | "lsquo" => Some("'".into()),
                "rdquo" | "ldquo" => Some("\"".into()),
                "copy" => Some("©".into()),
                _ if ent.starts_with("#x") || ent.starts_with("#X") => u32::from_str_radix(&ent[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string()),
                _ if ent.starts_with('#') => ent[1..].parse::<u32>().ok().and_then(char::from_u32).map(|c| c.to_string()),
                _ => None,
            };
            if let Some(d) = decoded {
                out.push_str(&d);
                rest = &after[end + 1..];
                continue;
            }
        }
        out.push('&');
        rest = &after[1..];
    }
    out.push_str(rest);
    out
}

fn remove_html_blocks(html: &str, tag: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let open = format!("<{tag}");
    let close = format!("</{tag}");
    let mut out = String::with_capacity(html.len());
    let mut pos = 0;
    while let Some(rel) = lower[pos..].find(&open) {
        let start = pos + rel;
        // ensure tag boundary (e.g. <script> vs <scripts>)
        let next_ch = lower.as_bytes().get(start + open.len()).copied().unwrap_or(b'>');
        if !(next_ch == b'>' || next_ch == b' ' || next_ch == b'\t' || next_ch == b'\n' || next_ch == b'\r' || next_ch == b'/') {
            out.push_str(&html[pos..start + open.len()]);
            pos = start + open.len();
            continue;
        }
        out.push_str(&html[pos..start]);
        match lower[start..].find(&close) {
            Some(crel) => {
                let cstart = start + crel;
                let cend = lower[cstart..].find('>').map(|i| cstart + i + 1).unwrap_or(lower.len());
                pos = cend;
            }
            None => {
                pos = lower.len();
            }
        }
    }
    out.push_str(&html[pos.min(html.len())..]);
    out
}

fn extract_html_title(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    if let Some(s) = lower.find("<title") {
        if let Some(gt) = lower[s..].find('>') {
            let body_start = s + gt + 1;
            if let Some(e) = lower[body_start..].find("</title") {
                let raw = &html[body_start..body_start + e];
                return decode_html_entities(raw.trim())
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
            }
        }
    }
    String::new()
}

fn strip_tags_inline(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    decode_html_entities(&out)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Convert an HTML document into clean readable text (scripts/styles removed, block tags -> newlines).
fn html_to_text(html: &str) -> String {
    let mut s = html.to_string();
    // strip comments
    while let Some(start) = s.find("<!--") {
        match s[start..].find("-->") {
            Some(end) => s.replace_range(start..start + end + 3, " "),
            None => {
                s.truncate(start);
                break;
            }
        }
    }
    for tag in ["script", "style", "noscript", "svg", "template", "iframe", "head"] {
        s = remove_html_blocks(&s, tag);
    }
    const BLOCK_TAGS: &[&str] = &[
        "p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article",
        "header", "footer", "ul", "ol", "table", "blockquote", "pre", "hr", "dt", "dd", "main",
        "nav", "aside", "figure", "figcaption", "td", "th",
    ];
    let mut out = String::with_capacity(s.len() / 2);
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '<' {
            let mut tag = String::new();
            for n in chars.by_ref() {
                if n == '>' {
                    break;
                }
                tag.push(n);
            }
            let name: String = tag
                .trim_start_matches('/')
                .chars()
                .take_while(|ch| ch.is_ascii_alphanumeric())
                .collect::<String>()
                .to_ascii_lowercase();
            if BLOCK_TAGS.contains(&name.as_str()) {
                out.push('\n');
                if name == "li" && !tag.starts_with('/') {
                    out.push_str("• ");
                }
            } else {
                out.push(' ');
            }
        } else {
            out.push(c);
        }
    }
    let decoded = decode_html_entities(&out);
    let mut lines: Vec<String> = Vec::new();
    let mut blank = 0;
    for line in decoded.lines() {
        let collapsed = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if collapsed.is_empty() || collapsed == "•" {
            blank += 1;
            if blank == 1 && !lines.is_empty() {
                lines.push(String::new());
            }
        } else {
            blank = 0;
            lines.push(collapsed);
        }
    }
    lines.join("\n").trim().to_string()
}

fn truncate_chars(s: &str, max_chars: usize) -> (String, bool) {
    if s.chars().count() <= max_chars {
        (s.to_string(), false)
    } else {
        (s.chars().take(max_chars).collect(), true)
    }
}

struct HttpCallResult {
    status: u16,
    final_url: String,
    headers: Value,
    content_type: String,
    text: String,
    truncated: bool,
    json: Option<Value>,
}

#[allow(clippy::too_many_arguments)]
async fn perform_http_call(
    method: &str,
    url: &str,
    headers: Option<&Value>,
    body: Option<&Value>,
    query: Option<&Value>,
    timeout_secs: u64,
    user_agent: &str,
    max_bytes: usize,
) -> AppResult<HttpCallResult> {
    let mut parsed = ensure_safe_fetch_url(url).await?;
    if let Some(Value::Object(q)) = query {
        let mut qp = parsed.query_pairs_mut();
        for (k, v) in q {
            qp.append_pair(k, &value_to_plain_string(v));
        }
    }
    let m = reqwest::Method::from_bytes(method.trim().to_uppercase().as_bytes())
        .map_err(|_| AppError::BadRequest(format!("Invalid HTTP method '{method}'")))?;
    let client = safe_http_client(timeout_secs, user_agent)?;
    let mut rb = client.request(m, parsed.as_str());
    let mut has_ct = false;
    if let Some(Value::Object(h)) = headers {
        for (k, v) in h {
            if k.eq_ignore_ascii_case("content-type") {
                has_ct = true;
            }
            rb = rb.header(k.as_str(), value_to_plain_string(v));
        }
    }
    match body {
        None | Some(Value::Null) => {}
        Some(Value::String(s)) => {
            if !s.trim().is_empty() {
                let ts = s.trim_start();
                if !has_ct && (ts.starts_with('{') || ts.starts_with('[')) {
                    rb = rb.header("content-type", "application/json");
                }
                rb = rb.body(s.clone());
            }
        }
        Some(other) => {
            rb = rb.json(other);
        }
    }
    let resp = rb
        .send()
        .await
        .map_err(|e| AppError::BadGateway(format!("HTTP request to {} failed: {e}", parsed)))?;
    let status = resp.status().as_u16();
    let final_url = resp.url().to_string();
    let headers_json: serde_json::Map<String, Value> = resp
        .headers()
        .iter()
        .map(|(k, v)| (k.to_string(), Value::String(v.to_str().unwrap_or("").to_string())))
        .collect();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let (text, truncated) = read_body_capped(resp, max_bytes).await;
    let json = serde_json::from_str::<Value>(text.trim()).ok();
    Ok(HttpCallResult {
        status,
        final_url,
        headers: Value::Object(headers_json),
        content_type,
        text,
        truncated,
        json,
    })
}

// =============================================================================
// Data Steps: db_query, connector_fetch
// =============================================================================

fn render_rows_markdown(columns: &[String], rows: &[Value], max_rows: usize) -> String {
    if rows.is_empty() {
        return "_Query returned 0 rows._".to_string();
    }
    let cols: Vec<String> = if columns.is_empty() {
        rows.first()
            .and_then(|r| r.as_object())
            .map(|o| o.keys().cloned().collect())
            .unwrap_or_else(|| vec!["value".to_string()])
    } else {
        columns.to_vec()
    };
    let esc = |s: String| -> String {
        let one = s.replace('\n', " ").replace('|', "\\|");
        truncate_chars(&one, 80).0
    };
    let mut md = format!("| {} |\n|{}|\n", cols.join(" | "), cols.iter().map(|_| "---").collect::<Vec<_>>().join("|"));
    for r in rows.iter().take(max_rows) {
        let cells: Vec<String> = cols
            .iter()
            .map(|c| match r {
                Value::Object(o) => esc(o.get(c).map(value_to_plain_string).unwrap_or_default()),
                other => esc(value_to_plain_string(other)),
            })
            .collect();
        md.push_str(&format!("| {} |\n", cells.join(" | ")));
    }
    if rows.len() > max_rows {
        md.push_str(&format!("\n_…{} more row(s)_\n", rows.len() - max_rows));
    }
    md
}

async fn execute_db_query_node(ctx: &NodeRunCtx<'_>, config: &Value) -> NodeResult {
    let sql = cfg_str_any(config, &["sql", "query"])
        .ok_or_else(|| AppError::BadRequest("db_query step requires config.sql".into()))?;
    let connection_id = cfg_uuid(config, "connection_id");
    let inline_dsn = cfg_str(config, "inline_dsn");
    let db_kind = cfg_str(config, "db_kind").or_else(|| {
        if connection_id.is_none() && inline_dsn.is_none() {
            Some("brain_postgres".to_string())
        } else {
            None
        }
    });
    let read_only = cfg_bool(config, "read_only", true);
    let max_rows = cfg_u64(config, "max_rows").unwrap_or(100).clamp(1, 10_000) as usize;

    let res = execute_workflow_sql_query(
        ctx.state,
        connection_id,
        db_kind.as_deref(),
        inline_dsn.as_deref(),
        &sql,
        read_only,
        max_rows,
    )
    .await?;

    let rows: Vec<Value> = res
        .get("rows")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let columns: Vec<String> = res
        .get("columns")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .map(|c| match c {
                    Value::Object(o) => o
                        .get("name")
                        .map(value_to_plain_string)
                        .unwrap_or_else(|| c.to_string()),
                    other => value_to_plain_string(other),
                })
                .collect()
        })
        .unwrap_or_default();
    let row_count = res
        .get("row_count")
        .and_then(|v| v.as_u64())
        .unwrap_or(rows.len() as u64);
    let truncated = res.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false);
    let summary = format!(
        "Query returned {row_count} row(s){}{}",
        if columns.is_empty() { String::new() } else { format!(" × {} column(s)", columns.len()) },
        if truncated { format!(" (truncated to {max_rows})") } else { String::new() }
    );
    let md = render_rows_markdown(&columns, &rows, 25);

    let mut out = json!({
        "output": md,
        "summary": summary,
        "columns": columns,
        "rows": rows,
        "row_count": row_count,
        "truncated": truncated,
        "sql": sql,
        "db_kind": db_kind,
        "read_only": read_only,
    });
    if let (Some(dst), Value::Object(src)) = (out.as_object_mut(), res) {
        for (k, v) in src {
            dst.entry(k).or_insert(v);
        }
    }
    Ok((out, summary, 0, 0))
}

#[derive(sqlx::FromRow)]
struct ConnectorMemoryRow {
    id: Uuid,
    memory_type: String,
    source_connector_id: Option<Uuid>,
    external_id: Option<String>,
    summary: String,
    content: String,
    source_agent: String,
    tags: Vec<String>,
    metadata: Value,
    created_at: DateTime<Utc>,
    thread_title: Option<String>,
    topic_name: Option<String>,
}

async fn execute_connector_fetch_node(ctx: &NodeRunCtx<'_>, config: &Value) -> NodeResult {
    let memory_type = cfg_str(config, "memory_type")
        .map(|s| s.to_lowercase())
        .filter(|s| !matches!(s.as_str(), "all" | "synced" | "any" | "*"));
    let connector_id = cfg_uuid(config, "connector_id");
    let topic = cfg_str(config, "topic");
    let query_like = cfg_str_any(config, &["query", "q"]).map(|q| format!("%{}%", escape_like_pattern(&q)));
    let since = cfg_f64(config, "since_hours")
        .filter(|h| *h > 0.0)
        .map(|h| Utc::now() - Duration::seconds((h * 3600.0) as i64));
    let limit = cfg_u64(config, "limit").unwrap_or(20).clamp(1, 200) as i64;
    let content_chars = cfg_u64(config, "content_chars").unwrap_or(2000).clamp(100, 20_000) as usize;

    let rows = sqlx::query_as::<_, ConnectorMemoryRow>(
        r#"
        SELECT m.id, m.memory_type, m.source_connector_id, m.external_id, m.summary, m.content,
               m.source_agent, m.tags, m.metadata, m.created_at,
               th.title AS thread_title, tp.name AS topic_name
        FROM memories m
        LEFT JOIN threads th ON th.id = m.thread_id
        LEFT JOIN topics tp ON tp.id = m.topic_id
        WHERE m.is_private = false
          AND (($1::text IS NULL AND m.memory_type IN ('email', 'plaud', 'mcp')) OR m.memory_type = $1)
          AND ($2::uuid IS NULL OR m.source_connector_id = $2)
          AND ($3::text IS NULL OR tp.slug = $3 OR tp.name ILIKE $3)
          AND ($4::text IS NULL OR m.content ILIKE $4 ESCAPE '\' OR m.summary ILIKE $4 ESCAPE '\' OR th.title ILIKE $4 ESCAPE '\')
          AND ($5::timestamptz IS NULL OR m.created_at >= $5)
        ORDER BY m.created_at DESC
        LIMIT $6
        "#,
    )
    .bind(&memory_type)
    .bind(connector_id)
    .bind(&topic)
    .bind(&query_like)
    .bind(since)
    .bind(limit)
    .fetch_all(&ctx.state.pool)
    .await?;

    let mut md = String::new();
    let items: Vec<Value> = rows
        .iter()
        .map(|r| {
            let title = r
                .thread_title
                .clone()
                .filter(|t| !t.trim().is_empty())
                .unwrap_or_else(|| one_line(&r.summary, 100));
            md.push_str(&format!(
                "- **[{}]** {} — {} ({})\n",
                r.memory_type,
                title,
                one_line(if r.summary.trim().is_empty() { &r.content } else { &r.summary }, 220),
                r.created_at.format("%Y-%m-%d %H:%M UTC")
            ));
            json!({
                "id": r.id,
                "memory_type": r.memory_type,
                "connector_id": r.source_connector_id,
                "external_id": r.external_id,
                "title": title,
                "topic": r.topic_name,
                "summary": r.summary,
                "content": truncate_chars(&r.content, content_chars).0,
                "source_agent": r.source_agent,
                "tags": r.tags,
                "metadata": r.metadata,
                "created_at": r.created_at,
            })
        })
        .collect();

    let label = memory_type.clone().unwrap_or_else(|| "synced (email/plaud/mcp)".to_string());
    let summary = format!("Fetched {} {} record(s) from Brain memory", items.len(), label);
    let output = if items.is_empty() {
        format!("_No {label} records matched._")
    } else {
        md
    };
    Ok((
        json!({
            "output": output,
            "summary": summary,
            "count": items.len(),
            "items": items,
            "memory_type": memory_type,
        }),
        summary,
        0,
        0,
    ))
}

// =============================================================================
// Web Steps: web_search (Tavily / Brave / SearXNG / zero-key DuckDuckGo), web_fetch, http_request
// =============================================================================

type SearchOutcome = Result<(Vec<Value>, Option<String>), String>;

async fn search_tavily(client: &reqwest::Client, key: &str, query: &str, max: usize, depth: &str) -> SearchOutcome {
    let body = json!({
        "api_key": key,
        "query": query,
        "max_results": max,
        "search_depth": depth,
        "include_answer": true,
    });
    let resp = client
        .post("https://api.tavily.com/search")
        .bearer_auth(key)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let v: Value = resp.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {status}: {}", truncate_str(&v.to_string(), 300)));
    }
    let results = v
        .get("results")
        .and_then(|r| r.as_array())
        .map(|arr| {
            arr.iter()
                .take(max)
                .map(|r| {
                    json!({
                        "title": r.get("title").and_then(|x| x.as_str()).unwrap_or(""),
                        "url": r.get("url").and_then(|x| x.as_str()).unwrap_or(""),
                        "snippet": r.get("content").and_then(|x| x.as_str()).unwrap_or(""),
                        "score": r.get("score"),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let answer = v.get("answer").and_then(|a| a.as_str()).map(str::to_string).filter(|a| !a.is_empty());
    Ok((results, answer))
}

async fn search_brave(client: &reqwest::Client, key: &str, query: &str, max: usize) -> SearchOutcome {
    let count = max.to_string();
    let u = url::Url::parse_with_params(
        "https://api.search.brave.com/res/v1/web/search",
        &[("q", query), ("count", count.as_str())],
    )
    .map_err(|e| e.to_string())?;
    let resp = client
        .get(u.as_str())
        .header("X-Subscription-Token", key)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let v: Value = resp.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {status}: {}", truncate_str(&v.to_string(), 300)));
    }
    let results = v
        .pointer("/web/results")
        .and_then(|r| r.as_array())
        .map(|arr| {
            arr.iter()
                .take(max)
                .map(|r| {
                    json!({
                        "title": strip_tags_inline(r.get("title").and_then(|x| x.as_str()).unwrap_or("")),
                        "url": r.get("url").and_then(|x| x.as_str()).unwrap_or(""),
                        "snippet": strip_tags_inline(r.get("description").and_then(|x| x.as_str()).unwrap_or("")),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok((results, None))
}

async fn search_searxng(client: &reqwest::Client, base: &str, query: &str, max: usize) -> SearchOutcome {
    let base = base.trim().trim_end_matches('/');
    let base = base.strip_suffix("/search").unwrap_or(base);
    let u = url::Url::parse_with_params(&format!("{base}/search"), &[("q", query), ("format", "json")])
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(u.as_str())
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {status}: {}", truncate_str(&text, 300)));
    }
    let v: Value = serde_json::from_str(&text)
        .map_err(|e| format!("invalid JSON (is format=json enabled on the SearXNG instance?): {e}"))?;
    let results = v
        .get("results")
        .and_then(|r| r.as_array())
        .map(|arr| {
            arr.iter()
                .take(max)
                .map(|r| {
                    json!({
                        "title": r.get("title").and_then(|x| x.as_str()).unwrap_or(""),
                        "url": r.get("url").and_then(|x| x.as_str()).unwrap_or(""),
                        "snippet": r.get("content").and_then(|x| x.as_str()).unwrap_or(""),
                        "engine": r.get("engine"),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let answer = v
        .get("answers")
        .and_then(|a| a.as_array())
        .and_then(|a| a.first())
        .map(value_to_plain_string)
        .filter(|a| !a.is_empty());
    Ok((results, answer))
}

fn decode_duckduckgo_href(href: &str) -> String {
    let href = decode_html_entities(href.trim());
    let abs = if href.starts_with("//") {
        format!("https:{href}")
    } else if href.starts_with('/') {
        format!("https://duckduckgo.com{href}")
    } else {
        href.clone()
    };
    if let Ok(u) = url::Url::parse(&abs) {
        if u.host_str().map(|h| h.ends_with("duckduckgo.com")).unwrap_or(false) {
            if let Some((_, target)) = u.query_pairs().find(|(k, _)| k == "uddg") {
                return target.to_string();
            }
        }
    }
    abs
}

fn extract_attr(tag: &str, attr: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = format!("{attr}=");
    let mut search_from = 0;
    while let Some(rel) = lower[search_from..].find(&needle) {
        let idx = search_from + rel;
        let boundary_ok = idx == 0 || lower.as_bytes()[idx - 1].is_ascii_whitespace();
        let vstart = idx + needle.len();
        if boundary_ok {
            let rest = &tag[vstart..];
            let quote = rest.chars().next()?;
            if quote == '"' || quote == '\'' {
                let inner = &rest[1..];
                let end = inner.find(quote)?;
                return Some(inner[..end].to_string());
            }
            let end = rest.find(|c: char| c.is_whitespace() || c == '>').unwrap_or(rest.len());
            return Some(rest[..end].to_string());
        }
        search_from = vstart;
    }
    None
}

/// Parse DuckDuckGo's HTML endpoint result list into `{ title, url, snippet }`.
fn parse_duckduckgo_html(html: &str, max: usize) -> Vec<Value> {
    const A_MARK: &str = "class=\"result__a\"";
    const SNIPPET_MARK: &str = "class=\"result__snippet\"";
    let mut results = Vec::new();
    let mut seen = HashSet::new();
    let mut pos = 0;
    while results.len() < max {
        let Some(rel) = html[pos..].find(A_MARK) else { break };
        let mark = pos + rel;
        let tag_start = html[..mark].rfind('<').unwrap_or(mark);
        let Some(gt_rel) = html[mark..].find('>') else { break };
        let tag_end = mark + gt_rel;
        let tag = &html[tag_start..tag_end];
        let Some(close_rel) = html[tag_end + 1..].find("</a>") else { break };
        let title_html = &html[tag_end + 1..tag_end + 1 + close_rel];
        pos = tag_end + 1 + close_rel + 4;

        let next_a = html[pos..].find(A_MARK).map(|i| pos + i).unwrap_or(html.len());
        let snippet = html[pos..next_a].find(SNIPPET_MARK).and_then(|srel| {
            let s_mark = pos + srel;
            let s_gt = html[s_mark..].find('>')? + s_mark + 1;
            let end_candidates = ["</a>", "</div>", "</td>"];
            let s_end = end_candidates
                .iter()
                .filter_map(|e| html[s_gt..next_a.max(s_gt)].find(e))
                .min()
                .map(|i| s_gt + i)
                .unwrap_or(next_a.max(s_gt));
            Some(strip_tags_inline(&html[s_gt..s_end]))
        });

        let Some(href) = extract_attr(tag, "href") else { continue };
        let url = decode_duckduckgo_href(&href);
        if url.contains("duckduckgo.com/y.js") || url.contains("ad_provider") || url.is_empty() {
            continue;
        }
        if !seen.insert(url.clone()) {
            continue;
        }
        results.push(json!({
            "title": strip_tags_inline(title_html),
            "url": url,
            "snippet": snippet.unwrap_or_default(),
        }));
    }
    results
}

async fn search_duckduckgo(timeout_secs: u64, query: &str, max: usize) -> SearchOutcome {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .user_agent(BROWSER_USER_AGENT)
        .build()
        .map_err(|e| e.to_string())?;
    let u = url::Url::parse_with_params("https://html.duckduckgo.com/html/", &[("q", query)])
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(u.as_str())
        .header("Accept", "text/html,application/xhtml+xml")
        .header("Accept-Language", "en-US,en;q=0.9")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let html = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }
    let results = parse_duckduckgo_html(&html, max);
    if results.is_empty() {
        let lower = html.to_ascii_lowercase();
        if lower.contains("anomaly") || lower.contains("captcha") || lower.contains("challenge") {
            return Err(
                "DuckDuckGo returned a bot-check page instead of results; configure a Tavily / Brave API key or a SearXNG URL"
                    .into(),
            );
        }
    }
    Ok((results, None))
}

async fn execute_web_search_node(ctx: &NodeRunCtx<'_>, config: &Value) -> NodeResult {
    let query = cfg_str_any(config, &["query", "q"])
        .or_else(|| {
            let p = ctx.run.prompt.trim();
            if p.is_empty() { None } else { Some(p.to_string()) }
        })
        .ok_or_else(|| AppError::BadRequest("web_search step requires config.query".into()))?;
    let max_results = cfg_u64(config, "max_results").unwrap_or(6).clamp(1, 20) as usize;
    let provider = cfg_str(config, "provider").unwrap_or_else(|| "auto".into()).to_lowercase();
    let explicit_key = cfg_str(config, "api_key");
    let timeout_secs = cfg_u64(config, "timeout_seconds").unwrap_or(20).clamp(3, 120);
    let depth = cfg_str(config, "search_depth").unwrap_or_else(|| "basic".into());

    let key_for = |p: &str, env: &str| -> Option<String> {
        if provider == p {
            explicit_key.clone().or_else(|| env_nonempty(env))
        } else {
            env_nonempty(env)
        }
    };
    let tavily_key = key_for("tavily", "TAVILY_API_KEY");
    let brave_key = key_for("brave", "BRAVE_API_KEY").or_else(|| env_nonempty("BRAVE_SEARCH_API_KEY"));
    let searxng_url = cfg_str(config, "searxng_url").or_else(|| env_nonempty("SEARXNG_URL"));

    let order: Vec<&str> = match provider.as_str() {
        "tavily" => vec!["tavily"],
        "brave" => vec!["brave"],
        "searxng" => vec!["searxng"],
        "duckduckgo" | "ddg" => vec!["duckduckgo"],
        _ => {
            let mut v = Vec::new();
            if tavily_key.is_some() {
                v.push("tavily");
            }
            if brave_key.is_some() {
                v.push("brave");
            }
            if searxng_url.is_some() {
                v.push("searxng");
            }
            v.push("duckduckgo");
            v
        }
    };

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .user_agent(WORKFLOW_USER_AGENT)
        .build()
        .map_err(|e| AppError::Internal(format!("HTTP client build failed: {e}")))?;

    let mut errors: Vec<String> = Vec::new();
    for p in order {
        let res: SearchOutcome = match p {
            "tavily" => match tavily_key.as_deref() {
                Some(k) => search_tavily(&client, k, &query, max_results, &depth).await,
                None => Err("missing api_key / TAVILY_API_KEY".into()),
            },
            "brave" => match brave_key.as_deref() {
                Some(k) => search_brave(&client, k, &query, max_results).await,
                None => Err("missing api_key / BRAVE_API_KEY".into()),
            },
            "searxng" => match searxng_url.as_deref() {
                Some(u) => match ensure_safe_fetch_url(u).await {
                    Ok(_) => search_searxng(&client, u, &query, max_results).await,
                    Err(e) => Err(e.to_string()),
                },
                None => Err("missing searxng_url / SEARXNG_URL".into()),
            },
            _ => search_duckduckgo(timeout_secs, &query, max_results).await,
        };
        match res {
            Ok((results, answer)) => {
                let mut md = String::new();
                if let Some(a) = &answer {
                    md.push_str(&format!("**Answer:** {a}\n\n"));
                }
                for (i, r) in results.iter().enumerate() {
                    md.push_str(&format!(
                        "{}. [{}]({})\n   {}\n",
                        i + 1,
                        r.get("title").and_then(|x| x.as_str()).unwrap_or("(untitled)"),
                        r.get("url").and_then(|x| x.as_str()).unwrap_or(""),
                        r.get("snippet").and_then(|x| x.as_str()).unwrap_or("")
                    ));
                }
                if results.is_empty() {
                    md.push_str("_No results._");
                }
                let summary = format!("{} result(s) for \"{}\" via {p}", results.len(), one_line(&query, 80));
                let logs = if errors.is_empty() {
                    summary.clone()
                } else {
                    format!("{summary} (fallbacks: {})", errors.join(" | "))
                };
                return Ok((
                    json!({
                        "output": md.trim_end(),
                        "summary": summary,
                        "query": query,
                        "provider_used": p,
                        "answer": answer,
                        "count": results.len(),
                        "results": results,
                    }),
                    logs,
                    0,
                    0,
                ));
            }
            Err(e) => errors.push(format!("{p}: {e}")),
        }
    }
    Err(AppError::BadGateway(format!(
        "All web search providers failed: {}",
        errors.join(" | ")
    )))
}

async fn execute_web_fetch_node(config: &Value) -> NodeResult {
    let url = cfg_str(config, "url").ok_or_else(|| AppError::BadRequest("web_fetch step requires config.url".into()))?;
    let max_chars = cfg_u64(config, "max_chars").unwrap_or(16_000).clamp(200, 500_000) as usize;
    let timeout_secs = cfg_u64(config, "timeout_seconds").unwrap_or(25).clamp(1, 120);
    let res = perform_http_call(
        "GET",
        &url,
        config.get("headers"),
        None,
        None,
        timeout_secs,
        BROWSER_USER_AGENT,
        MAX_HTTP_BODY_BYTES,
    )
    .await?;
    if res.status >= 400 && cfg_bool(config, "fail_on_error", true) {
        return Err(AppError::BadGateway(format!(
            "web_fetch {} returned HTTP {}",
            res.final_url, res.status
        )));
    }
    let ct = res.content_type.to_lowercase();
    let looks_html = ct.contains("html") || (ct.is_empty() && res.text.trim_start().starts_with('<'));
    let (title, text) = if looks_html {
        (extract_html_title(&res.text), html_to_text(&res.text))
    } else if let Some(j) = &res.json {
        (String::new(), serde_json::to_string_pretty(j).unwrap_or_default())
    } else {
        (String::new(), res.text.clone())
    };
    let (text, cut) = truncate_chars(&text, max_chars);
    let summary = format!(
        "Fetched {} (HTTP {}, {} chars{})",
        res.final_url,
        res.status,
        text.chars().count(),
        if cut || res.truncated { ", truncated" } else { "" }
    );
    let output = if title.is_empty() {
        text.clone()
    } else {
        format!("# {title}\n\n{text}")
    };
    Ok((
        json!({
            "output": output,
            "summary": summary,
            "url": res.final_url,
            "status": res.status,
            "title": title,
            "text": text,
            "content_type": res.content_type,
            "truncated": cut || res.truncated,
        }),
        summary,
        0,
        0,
    ))
}

async fn execute_http_request_node(config: &Value) -> NodeResult {
    let url = cfg_str(config, "url").ok_or_else(|| AppError::BadRequest("http_request step requires config.url".into()))?;
    let method = cfg_str(config, "method").unwrap_or_else(|| "GET".into()).to_uppercase();
    let timeout_secs = cfg_u64(config, "timeout_seconds").unwrap_or(30).clamp(1, 300);
    let body = config.get("body").filter(|b| !b.is_null());
    let res = perform_http_call(
        &method,
        &url,
        config.get("headers"),
        if matches!(method.as_str(), "GET" | "HEAD") { None } else { body },
        config.get("query"),
        timeout_secs,
        WORKFLOW_USER_AGENT,
        MAX_HTTP_BODY_BYTES,
    )
    .await?;
    let ok = res.status < 400;
    if !ok && cfg_bool(config, "fail_on_error", true) {
        return Err(AppError::BadGateway(format!(
            "HTTP {} {} returned {}: {}",
            method,
            res.final_url,
            res.status,
            truncate_str(res.text.trim(), 500)
        )));
    }
    let output = match &res.json {
        Some(j) => serde_json::to_string_pretty(j).unwrap_or_default(),
        None => truncate_str(&res.text, MAX_OUTPUT_BYTES),
    };
    let summary = format!("{method} {} → HTTP {}", res.final_url, res.status);
    Ok((
        json!({
            "output": output,
            "summary": summary,
            "status": res.status,
            "ok": ok,
            "json": res.json,
            "text": truncate_str(&res.text, MAX_OUTPUT_BYTES),
            "headers": res.headers,
            "url": res.final_url,
            "content_type": res.content_type,
            "truncated": res.truncated,
        }),
        summary,
        0,
        0,
    ))
}

// =============================================================================
// mcp_tool: JSON-RPC 2.0 tools/call over MCP Streamable HTTP (JSON or SSE replies)
// =============================================================================

fn parse_jsonrpc_reply(body: &str, want_id: i64) -> Option<Value> {
    let t = body.trim();
    let pick = |v: Value| -> Option<Value> {
        match v {
            Value::Array(arr) => arr
                .into_iter()
                .find(|x| x.get("id").and_then(|i| i.as_i64()) == Some(want_id))
                .or(None),
            other => Some(other),
        }
    };
    if t.starts_with('{') || t.starts_with('[') {
        if let Ok(v) = serde_json::from_str::<Value>(t) {
            return pick(v);
        }
    }
    // SSE: events separated by blank lines; join `data:` lines per event
    let mut candidates: Vec<Value> = Vec::new();
    let mut data = String::new();
    let flush = |data: &mut String, candidates: &mut Vec<Value>| {
        if !data.trim().is_empty() {
            if let Ok(v) = serde_json::from_str::<Value>(data.trim()) {
                candidates.push(v);
            }
        }
        data.clear();
    };
    for line in t.lines() {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            flush(&mut data, &mut candidates);
        } else if let Some(d) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(d.strip_prefix(' ').unwrap_or(d));
        }
    }
    flush(&mut data, &mut candidates);
    candidates
        .iter()
        .find(|v| v.get("id").and_then(|i| i.as_i64()) == Some(want_id))
        .cloned()
        .or_else(|| {
            candidates
                .into_iter()
                .find(|v| v.get("result").is_some() || v.get("error").is_some())
        })
}

async fn mcp_post(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
    session: Option<&str>,
    protocol: Option<&str>,
    payload: &Value,
) -> AppResult<(u16, Option<String>, String)> {
    let mut rb = client
        .post(url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .json(payload);
    if let Some(t) = token {
        rb = rb.bearer_auth(t);
    }
    if let Some(s) = session {
        rb = rb.header("mcp-session-id", s);
    }
    if let Some(p) = protocol {
        rb = rb.header("mcp-protocol-version", p);
    }
    let resp = rb
        .send()
        .await
        .map_err(|e| AppError::BadGateway(format!("MCP request to {url} failed: {e}")))?;
    let status = resp.status().as_u16();
    let sid = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let (text, _) = read_body_capped(resp, MAX_HTTP_BODY_BYTES).await;
    Ok((status, sid, text))
}

async fn execute_mcp_tool_node(ctx: &NodeRunCtx<'_>, config: &Value) -> NodeResult {
    let tool_name = cfg_str_any(config, &["tool_name", "tool"])
        .ok_or_else(|| AppError::BadRequest("mcp_tool step requires config.tool_name".into()))?;
    let target = cfg_str(config, "mcp_target").unwrap_or_default().to_lowercase();
    let explicit_url = cfg_str_any(config, &["mcp_url", "url"]).filter(|_| target != "local");
    let is_local = explicit_url.is_none();
    let mcp_url = explicit_url.unwrap_or_else(|| format!("http://127.0.0.1:{}/mcp", ctx.state.config.port));
    let token = cfg_str_any(config, &["bearer_token", "token", "api_key"]).or_else(|| {
        if is_local {
            ctx.state
                .config
                .brain_api_key
                .clone()
                .filter(|k| !k.trim().is_empty())
                .or_else(|| env_nonempty("BRAIN_API_KEY"))
        } else {
            None
        }
    });
    let arguments = match config.get("arguments") {
        Some(Value::Object(o)) => Value::Object(o.clone()),
        Some(Value::String(s)) if !s.trim().is_empty() => serde_json::from_str::<Value>(s)
            .map_err(|e| AppError::BadRequest(format!("mcp_tool arguments is not valid JSON: {e}")))?,
        _ => json!({}),
    };
    let timeout_secs = cfg_u64(config, "timeout_seconds").unwrap_or(60).clamp(1, 600);
    let parsed_url = ensure_safe_fetch_url(&mcp_url).await?;
    let client = safe_http_client(timeout_secs, WORKFLOW_USER_AGENT)?;

    // 1. Best-effort initialize handshake (servers that don't require sessions ignore it)
    let mut session: Option<String> = None;
    let mut protocol: Option<String> = None;
    if !cfg_bool(config, "skip_initialize", false) {
        let init = json!({
            "jsonrpc": "2.0",
            "id": 0,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "brain-workflow", "version": "1.0.0" }
            }
        });
        if let Ok((status, sid, body)) = mcp_post(&client, parsed_url.as_str(), token.as_deref(), None, None, &init).await {
            if status < 400 {
                session = sid;
                protocol = parse_jsonrpc_reply(&body, 0)
                    .and_then(|v| v.pointer("/result/protocolVersion").and_then(|p| p.as_str()).map(str::to_string));
                let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
                let _ = mcp_post(&client, parsed_url.as_str(), token.as_deref(), session.as_deref(), protocol.as_deref(), &note).await;
            }
        }
    }

    // 2. tools/call
    let call = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": tool_name, "arguments": arguments }
    });
    let (status, _sid, body) = mcp_post(
        &client,
        parsed_url.as_str(),
        token.as_deref(),
        session.as_deref(),
        protocol.as_deref(),
        &call,
    )
    .await?;
    if status >= 400 && parse_jsonrpc_reply(&body, 1).is_none() {
        return Err(AppError::BadGateway(format!(
            "MCP server returned HTTP {status}: {}",
            truncate_str(body.trim(), 500)
        )));
    }
    let reply = parse_jsonrpc_reply(&body, 1).ok_or_else(|| {
        AppError::BadGateway(format!(
            "Could not parse JSON-RPC reply from MCP server: {}",
            truncate_str(body.trim(), 300)
        ))
    })?;
    if let Some(err) = reply.get("error") {
        return Err(AppError::BadGateway(format!(
            "MCP tool '{tool_name}' error: {}",
            err.get("message").and_then(|m| m.as_str()).map(str::to_string).unwrap_or_else(|| err.to_string())
        )));
    }
    let result = reply.get("result").cloned().unwrap_or(Value::Null);
    let texts: Vec<String> = result
        .get("content")
        .and_then(|c| c.as_array())
        .map(|arr| {
            arr.iter()
                .map(|item| match item.get("type").and_then(|t| t.as_str()) {
                    Some("text") => item.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string(),
                    Some(other) => format!("[{other} content]"),
                    None => value_to_plain_string(item),
                })
                .collect()
        })
        .unwrap_or_default();
    let text = texts.join("\n\n");
    if result.get("isError").and_then(|b| b.as_bool()).unwrap_or(false) {
        return Err(AppError::BadGateway(format!(
            "MCP tool '{tool_name}' reported an error: {}",
            truncate_str(&text, 1000)
        )));
    }
    let json_val = result
        .get("structuredContent")
        .cloned()
        .filter(|v| !v.is_null())
        .or_else(|| extract_json_from_text(&text));
    let output = if text.trim().is_empty() {
        serde_json::to_string_pretty(&result).unwrap_or_default()
    } else {
        text.clone()
    };
    let summary = format!(
        "MCP tool '{tool_name}' returned {} content item(s){}",
        texts.len(),
        if is_local { " (local Brain MCP)" } else { "" }
    );
    Ok((
        json!({
            "output": output,
            "summary": summary,
            "tool_name": tool_name,
            "mcp_url": mcp_url,
            "result": result,
            "json": json_val,
        }),
        summary,
        0,
        0,
    ))
}

// =============================================================================
// Control-Flow & Transform Steps: condition_router, parallel_map, transform_json
// =============================================================================

fn value_is_empty(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::String(s) => {
            let t = s.trim();
            t.is_empty() || t == "[]" || t == "{}" || t.eq_ignore_ascii_case("null")
        }
        Value::Array(a) => a.is_empty(),
        Value::Object(o) => o.is_empty(),
        _ => false,
    }
}

fn value_is_truthy(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Value::String(s) => matches!(
            s.trim().trim_matches(|c: char| c == '"' || c == '.' || c == '!').to_lowercase().as_str(),
            "true" | "yes" | "y" | "1" | "on" | "pass" | "passed" | "approve" | "approved" | "ok" | "success"
        ),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
        Value::Null => false,
    }
}

fn value_as_number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().trim_end_matches('%').trim().replace(',', "").parse().ok(),
        Value::Array(a) => Some(a.len() as f64),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Object(o) => o.get("row_count").or_else(|| o.get("count")).and_then(value_as_number),
        Value::Null => None,
    }
}

async fn evaluate_condition(left: &Value, operator: &str, right: &Value, case_sensitive: bool) -> AppResult<bool> {
    let left_str = match left {
        Value::Object(_) => primary_text(left),
        other => value_to_plain_string(other),
    };
    let right_str = value_to_plain_string(right);
    let norm = |s: &str| if case_sensitive { s.trim().to_string() } else { s.trim().to_lowercase() };
    let (l, r) = (norm(&left_str), norm(&right_str));
    let op = operator.trim().to_lowercase().replace(['-', ' '], "_");
    let contains = || match left {
        Value::Array(a) => a.iter().any(|x| norm(&value_to_plain_string(x)) == r) || l.contains(&r),
        _ => l.contains(&r),
    };
    let equals = || {
        let left_num = value_as_number(left).filter(|_| !matches!(left, Value::Array(_) | Value::Object(_)));
        match (left_num, value_as_number(right)) {
            (Some(a), Some(b)) if !l.is_empty() && !r.is_empty() => (a - b).abs() < f64::EPSILON,
            _ => l == r,
        }
    };
    Ok(match op.as_str() {
        "contains" => contains(),
        "not_contains" => !contains(),
        "equals" | "eq" | "==" | "=" => equals(),
        "not_equals" | "neq" | "!=" => !equals(),
        "not_empty" | "exists" => !value_is_empty(left),
        "is_empty" | "empty" => value_is_empty(left),
        "gt" | ">" | "gte" | ">=" | "lt" | "<" | "lte" | "<=" => {
            let a = value_as_number(left);
            let b = value_as_number(right);
            match (a, b) {
                (Some(a), Some(b)) => match op.as_str() {
                    "gt" | ">" => a > b,
                    "gte" | ">=" => a >= b,
                    "lt" | "<" => a < b,
                    _ => a <= b,
                },
                _ => false,
            }
        }
        "regex" | "matches" => regex_is_match(&right_str, &left_str, !case_sensitive).await?,
        "is_true" | "truthy" => value_is_truthy(left),
        "is_false" | "falsy" => !value_is_truthy(left),
        "starts_with" => l.starts_with(&r),
        "ends_with" => l.ends_with(&r),
        other => {
            return Err(AppError::BadRequest(format!(
                "Unsupported condition operator '{other}' (use contains, not_contains, equals, not_equals, not_empty, is_empty, gt, lt, regex, is_true)"
            )))
        }
    })
}

async fn execute_condition_router_node(ctx: &NodeRunCtx<'_>, config: &Value, input_data: &Value) -> NodeResult {
    let upstream = upstream_map_of(input_data);
    let workflow_input = input_data.get("input").cloned().unwrap_or_else(|| json!({}));
    let prompt = input_data.get("prompt").and_then(|v| v.as_str()).unwrap_or(&ctx.run.prompt);
    let previous = upstream.keys().next().cloned();
    let ictx = InterpCtx {
        prompt,
        input: &workflow_input,
        steps: ctx.steps,
        previous: previous.as_deref(),
        extras: None,
    };

    let left: Value = if let Some(v) = config.get("left").filter(|v| !v.is_null()) {
        v.clone()
    } else if let Some(path) = cfg_str_any(config, &["left_path", "source", "value_path"]) {
        ictx.resolve(path.trim_start_matches("{{").trim_end_matches("}}")).unwrap_or(Value::Null)
    } else {
        upstream.values().next().map(|v| Value::String(primary_text(v))).unwrap_or(Value::Null)
    };
    let right = config.get("right").cloned().unwrap_or(Value::Null);
    let operator = cfg_str(config, "operator").unwrap_or_else(|| {
        if right.is_null() || value_to_plain_string(&right).trim().is_empty() {
            "not_empty".to_string()
        } else {
            "contains".to_string()
        }
    });
    let case_sensitive = cfg_bool(config, "case_sensitive", false);
    let mut matched = evaluate_condition(&left, &operator, &right, case_sensitive).await?;
    if cfg_bool(config, "negate", false) {
        matched = !matched;
    }
    let branch = if matched { "true" } else { "false" };
    let left_preview = one_line(
        &match &left {
            Value::Object(_) => primary_text(&left),
            other => value_to_plain_string(other),
        },
        120,
    );
    let right_preview = one_line(&value_to_plain_string(&right), 120);
    let summary = format!(
        "Condition `{}` {} `{}` → {}",
        left_preview, operator, right_preview, branch
    );
    Ok((
        json!({
            "output": summary,
            "summary": summary,
            "matched": matched,
            "branch": branch,
            "left": left_preview,
            "operator": operator,
            "right": right_preview,
        }),
        summary,
        0,
        0,
    ))
}

fn coerce_items(v: &Value) -> Option<Vec<Value>> {
    match v {
        Value::Array(a) => Some(a.clone()),
        Value::Object(o) => ["rows", "results", "items", "json"]
            .iter()
            .find_map(|k| o.get(*k).and_then(coerce_items)),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return Some(Vec::new());
            }
            if let Some(Value::Array(a)) = extract_json_from_text(t) {
                return Some(a);
            }
            None
        }
        _ => None,
    }
}

async fn execute_parallel_map_node(ctx: &NodeRunCtx<'_>, config: &Value, input_data: &Value) -> NodeResult {
    let upstream = upstream_map_of(input_data);
    let workflow_input = input_data.get("input").cloned().unwrap_or_else(|| json!({}));
    let prompt = input_data
        .get("prompt")
        .and_then(|v| v.as_str())
        .unwrap_or(&ctx.run.prompt)
        .to_string();
    let previous = upstream.keys().next().cloned();
    let base_ctx = InterpCtx {
        prompt: &prompt,
        input: &workflow_input,
        steps: ctx.steps,
        previous: previous.as_deref(),
        extras: None,
    };

    let items: Vec<Value> = match config.get("items_source").or_else(|| config.get("items")) {
        Some(Value::String(s)) if !s.trim().is_empty() => {
            let t = s.trim();
            if let Some(a) = coerce_items(&Value::String(t.to_string())) {
                a
            } else if !t.contains(char::is_whitespace) {
                let path = t.trim_start_matches("{{").trim_end_matches("}}");
                match base_ctx.resolve(path) {
                    Some(v) => coerce_items(&v).unwrap_or_else(|| {
                        value_to_plain_string(&v)
                            .lines()
                            .map(str::trim)
                            .filter(|l| !l.is_empty())
                            .map(|l| Value::String(l.to_string()))
                            .collect()
                    }),
                    None => vec![Value::String(t.to_string())],
                }
            } else {
                t.lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .map(|l| Value::String(l.to_string()))
                    .collect()
            }
        }
        Some(v) if !v.is_null() && !value_is_empty(v) => coerce_items(v).unwrap_or_else(|| vec![v.clone()]),
        _ => upstream
            .values()
            .find_map(coerce_items)
            .unwrap_or_default(),
    };

    let max_items = cfg_u64(config, "max_items").unwrap_or(25).clamp(1, 200) as usize;
    let total_available = items.len();
    let items: Vec<Value> = items.into_iter().take(max_items).collect();
    let concurrency = cfg_u64(config, "concurrency").unwrap_or(4).clamp(1, 8) as usize;
    let has_prompt = cfg_str_any(config, &["prompt", "task"]).is_some();
    let mode = cfg_str(config, "mode")
        .unwrap_or_else(|| {
            if has_prompt {
                "llm".into()
            } else if cfg_str(config, "url").is_some() {
                "http".into()
            } else {
                "template".into()
            }
        })
        .to_lowercase();
    let timeout_secs = cfg_u64(config, "timeout_seconds").unwrap_or(120).clamp(1, 1800);
    let expected_output = cfg_str(config, "expected_output")
        .unwrap_or_else(|| "markdown".to_string())
        .to_lowercase();

    let run_item = |index: usize, item: Value| {
        let prompt = prompt.clone();
        let workflow_input = workflow_input.clone();
        let previous = previous.clone();
        let mode = mode.clone();
        let expected_output = expected_output.clone();
        async move {
            let mut extras = serde_json::Map::new();
            extras.insert("item".into(), item.clone());
            extras.insert("index".into(), Value::from(index));
            let ictx = InterpCtx {
                prompt: &prompt,
                input: &workflow_input,
                steps: ctx.steps,
                previous: previous.as_deref(),
                extras: Some(&extras),
            };
            let mut unresolved = Vec::new();
            let item_cfg = interpolate_value(config, &ictx, &mut unresolved);
            let res: AppResult<(String, Option<Value>)> = match mode.as_str() {
                "http" => {
                    let url = cfg_str(&item_cfg, "url").unwrap_or_default();
                    let method = cfg_str(&item_cfg, "method").unwrap_or_else(|| "GET".into());
                    match perform_http_call(
                        &method,
                        &url,
                        item_cfg.get("headers"),
                        item_cfg.get("body").filter(|b| !b.is_null()),
                        None,
                        timeout_secs.min(120),
                        WORKFLOW_USER_AGENT,
                        MAX_HTTP_BODY_BYTES,
                    )
                    .await
                    {
                        Ok(r) if r.status < 400 || !cfg_bool(&item_cfg, "fail_on_error", true) => Ok((
                            r.json
                                .as_ref()
                                .map(|j| serde_json::to_string_pretty(j).unwrap_or_default())
                                .unwrap_or_else(|| truncate_str(&r.text, 8000)),
                            r.json,
                        )),
                        Ok(r) => Err(AppError::BadGateway(format!("HTTP {}", r.status))),
                        Err(e) => Err(e),
                    }
                }
                "llm" => {
                    let role = cfg_str(&item_cfg, "role").unwrap_or_default();
                    let sys = cfg_str(&item_cfg, "system_prompt").unwrap_or_default();
                    let system_prompt = compose_system_prompt(&role, &sys, &expected_output, item_cfg.get("json_schema"));
                    let user = cfg_str_any(&item_cfg, &["prompt", "task", "template"]).unwrap_or_else(|| value_to_plain_string(&item));
                    let llm_in = build_llm_input(&item_cfg, ctx.defaults, system_prompt, user, expected_output == "json", timeout_secs);
                    call_llm_bounded(ctx.state, llm_in).await.map(|o| {
                        let parsed = o.parsed_json.clone().or_else(|| {
                            if expected_output == "json" { extract_json_from_text(&o.text) } else { None }
                        });
                        (o.text.trim().to_string(), parsed)
                    })
                }
                _ => {
                    let text = match item_cfg.get("template") {
                        Some(v) if !v.is_null() => value_to_plain_string(v),
                        _ => value_to_plain_string(&item),
                    };
                    let parsed = extract_json_from_text(&text);
                    Ok((text, parsed))
                }
            };
            match res {
                Ok((output, parsed)) => json!({
                    "index": index,
                    "item": item,
                    "ok": true,
                    "output": output,
                    "json": parsed,
                }),
                Err(e) => json!({
                    "index": index,
                    "item": item,
                    "ok": false,
                    "output": "",
                    "error": e.to_string(),
                }),
            }
        }
    };

    let results: Vec<Value> = futures_util::stream::iter(items.into_iter().enumerate())
        .map(|(i, item)| run_item(i, item))
        .buffered(concurrency)
        .collect()
        .await;

    let failed = results.iter().filter(|r| r.get("ok") == Some(&json!(false))).count();
    if !results.is_empty() && failed == results.len() {
        let first_err = results
            .first()
            .and_then(|r| r.get("error"))
            .map(value_to_plain_string)
            .unwrap_or_default();
        return Err(AppError::BadGateway(format!(
            "parallel_map: all {} item(s) failed (first error: {first_err})",
            results.len()
        )));
    }
    let mut md = String::new();
    for r in &results {
        let idx = r.get("index").and_then(|i| i.as_u64()).unwrap_or(0);
        if r.get("ok") == Some(&json!(true)) {
            md.push_str(&format!(
                "### Item {}\n{}\n\n",
                idx + 1,
                r.get("output").and_then(|o| o.as_str()).unwrap_or("")
            ));
        } else {
            md.push_str(&format!(
                "### Item {} (failed)\n{}\n\n",
                idx + 1,
                r.get("error").and_then(|o| o.as_str()).unwrap_or("")
            ));
        }
    }
    if results.is_empty() {
        md.push_str("_No items to map._");
    }
    let summary = format!(
        "Mapped {} item(s) via {mode}{}{}",
        results.len(),
        if failed > 0 { format!(" ({failed} failed)") } else { String::new() },
        if total_available > results.len() { format!(" (capped from {total_available})") } else { String::new() }
    );
    let jsons: Vec<Value> = results.iter().map(|r| r.get("json").cloned().unwrap_or(Value::Null)).collect();
    Ok((
        json!({
            "output": md.trim_end(),
            "summary": summary,
            "count": results.len(),
            "failed": failed,
            "mode": mode,
            "results": results,
            "outputs": results.iter().map(|r| r.get("output").cloned().unwrap_or(Value::Null)).collect::<Vec<_>>(),
            "json": jsons,
        }),
        summary,
        0,
        0,
    ))
}

async fn execute_transform_json_node(ctx: &NodeRunCtx<'_>, config: &Value, input_data: &Value) -> NodeResult {
    let upstream = upstream_map_of(input_data);
    let workflow_input = input_data.get("input").cloned().unwrap_or_else(|| json!({}));
    let prompt = input_data.get("prompt").and_then(|v| v.as_str()).unwrap_or(&ctx.run.prompt);
    let previous = upstream.keys().next().cloned();
    let ictx = InterpCtx {
        prompt,
        input: &workflow_input,
        steps: ctx.steps,
        previous: previous.as_deref(),
        extras: None,
    };
    let mode = cfg_str(config, "mode")
        .unwrap_or_else(|| {
            if config.get("template").map(|t| !t.is_null()).unwrap_or(false) {
                "template".into()
            } else if cfg_str(config, "path").is_some() {
                "extract_path".into()
            } else {
                "parse_json".into()
            }
        })
        .to_lowercase();

    let source: Value = if let Some(v) = config.get("source").filter(|v| !v.is_null() && !value_is_empty(v)) {
        match v {
            Value::String(s) if !s.contains(char::is_whitespace) && extract_json_from_text(s).is_none() && ictx.resolve(s).is_some() => {
                ictx.resolve(s).unwrap_or(Value::Null)
            }
            other => other.clone(),
        }
    } else if let Some(p) = cfg_str(config, "source_path") {
        ictx.resolve(p.trim_start_matches("{{").trim_end_matches("}}")).unwrap_or(Value::Null)
    } else {
        upstream.values().next().cloned().unwrap_or(Value::Null)
    };

    match mode.as_str() {
        "template" => {
            let text = config.get("template").map(value_to_plain_string).unwrap_or_default();
            let as_json = cfg_str(config, "output_format").map(|f| f.eq_ignore_ascii_case("json")).unwrap_or(false);
            let parsed = extract_json_from_text(&text);
            if as_json && parsed.is_none() {
                return Err(AppError::BadRequest("transform_json template did not render valid JSON".into()));
            }
            let summary = format!("Rendered template ({} chars)", text.chars().count());
            Ok((json!({ "output": text, "summary": summary, "json": parsed, "mode": mode }), summary, 0, 0))
        }
        "extract_path" => {
            let path = cfg_str(config, "path").ok_or_else(|| AppError::BadRequest("transform_json extract_path requires config.path".into()))?;
            let base = match &source {
                Value::String(s) => extract_json_from_text(s).unwrap_or_else(|| source.clone()),
                other => other.clone(),
            };
            let segs = split_path(&path);
            let found = lookup_path(&base, &segs)
                .or_else(|| base.get("json").and_then(|j| lookup_path(j, &segs)));
            match found {
                Some(v) => {
                    let text = value_to_plain_string(&v);
                    let summary = format!("Extracted `{path}` ({})", one_line(&text, 100));
                    Ok((json!({ "output": text, "summary": summary, "json": v, "path": path, "mode": mode }), summary, 0, 0))
                }
                None if cfg_bool(config, "fail_on_missing", false) => {
                    Err(AppError::BadRequest(format!("Path `{path}` not found in source")))
                }
                None => {
                    let summary = format!("Path `{path}` not found (null)");
                    Ok((json!({ "output": "", "summary": summary, "json": Value::Null, "path": path, "mode": mode }), summary, 0, 0))
                }
            }
        }
        "parse_json" => {
            let parsed = match &source {
                Value::String(s) => extract_json_from_text(s),
                Value::Object(o) => {
                    let text = primary_text(&Value::Object(o.clone()));
                    o.get("json").filter(|j| !j.is_null()).cloned().or_else(|| extract_json_from_text(&text))
                }
                Value::Array(_) => Some(source.clone()),
                _ => None,
            };
            match parsed {
                Some(v) => {
                    let text = serde_json::to_string_pretty(&v).unwrap_or_default();
                    let kind = if v.is_array() {
                        format!("array[{}]", v.as_array().map(|a| a.len()).unwrap_or(0))
                    } else if v.is_object() {
                        format!("object{{{} keys}}", v.as_object().map(|o| o.len()).unwrap_or(0))
                    } else {
                        "scalar".to_string()
                    };
                    let summary = format!("Parsed JSON {kind}");
                    Ok((json!({ "output": text, "summary": summary, "json": v, "mode": mode }), summary, 0, 0))
                }
                None => Err(AppError::BadRequest(
                    "transform_json parse_json: could not find valid JSON in the source text".into(),
                )),
            }
        }
        other => Err(AppError::BadRequest(format!(
            "Unsupported transform_json mode '{other}' (use template, extract_path, parse_json)"
        ))),
    }
}

// =============================================================================
// Step Dispatch (shared by the DAG engine and the single-step test endpoint)
// =============================================================================

async fn dispatch_node(ctx: &NodeRunCtx<'_>, node_type: &str, config: &Value, input_data: &Value) -> NodeResult {
    match node_type {
        "graph_query" => execute_graph_query_node(ctx.state, ctx.run, config, input_data).await,
        "agent_task" | "crew_agent" => execute_agent_node(ctx, node_type, config, input_data).await,
        "cli_agent" => execute_cli_agent_node(ctx, config, input_data).await,
        "crew_synthesizer" => execute_crew_synthesizer_node(ctx, config, input_data).await,
        "shell_cmd" => execute_shell_cmd_node(&ctx.state.pool, ctx.run, config, input_data, ctx.wdir).await,
        "store_memory" => execute_store_memory_node(ctx.state, ctx.run, ctx.node_key, config, input_data).await,
        "db_query" => execute_db_query_node(ctx, config).await,
        "connector_fetch" => execute_connector_fetch_node(ctx, config).await,
        "web_search" => execute_web_search_node(ctx, config).await,
        "web_fetch" => execute_web_fetch_node(config).await,
        "http_request" => execute_http_request_node(config).await,
        "mcp_tool" => execute_mcp_tool_node(ctx, config).await,
        "condition_router" => execute_condition_router_node(ctx, config, input_data).await,
        "parallel_map" => execute_parallel_map_node(ctx, config, input_data).await,
        "transform_json" => execute_transform_json_node(ctx, config, input_data).await,
        other => Err(AppError::BadRequest(format!("Unsupported node_type '{other}'"))),
    }
}

/// Interpolate `{{...}}` placeholders across the step config, execute it, and normalize output.
async fn run_node_with_interpolation(
    ctx: &NodeRunCtx<'_>,
    node_type: &str,
    raw_config: &Value,
    input_data: &Value,
) -> (Value, Vec<String>, NodeResult) {
    let workflow_input = input_data.get("input").cloned().unwrap_or_else(|| json!({}));
    let prompt = input_data
        .get("prompt")
        .and_then(|v| v.as_str())
        .unwrap_or(&ctx.run.prompt)
        .to_string();
    let previous = input_data
        .get("upstream")
        .and_then(|u| u.as_object())
        .and_then(|m| m.keys().next().cloned());
    let ictx = InterpCtx {
        prompt: &prompt,
        input: &workflow_input,
        steps: ctx.steps,
        previous: previous.as_deref(),
        extras: None,
    };
    let mut unresolved = Vec::new();
    let config = interpolate_value(raw_config, &ictx, &mut unresolved);
    unresolved.sort();
    unresolved.dedup();
    let res = dispatch_node(ctx, node_type, &config, input_data)
        .await
        .map(|(out, logs, gh, dr)| (finalize_output(out, &logs), logs, gh, dr));
    (config, unresolved, res)
}

// =============================================================================
// DAG Execution Engine (`execute_task_run`) with Conditional Branching
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BranchEdge {
    pub from: String,
    pub to: String,
    pub branch: String,
}

#[derive(Debug)]
struct NodeExecOutcome {
    node_key: String,
    result: NodeResult,
}

/// Legacy failure-only skip propagation (any failed/skipped upstream skips the node).
#[cfg_attr(not(test), allow(dead_code))]
fn propagate_skips_fixed_point(
    statuses: &mut HashMap<String, String>,
    deps_by_key: &HashMap<String, Vec<String>>,
) -> Vec<String> {
    let mut reasons = HashMap::new();
    let inactive = HashSet::new();
    resolve_skips_fixed_point(statuses, deps_by_key, &mut reasons, &inactive)
        .into_iter()
        .map(|(k, _)| k)
        .collect()
}

/// Fixed-point skip resolution with branch awareness:
/// - any upstream `failed` (or skipped because of a failure) => `skipped` / `upstream_failed`
/// - all upstreams resolved but zero *active* incoming edges (branch not taken) => `skipped` / `branch_not_taken`
fn resolve_skips_fixed_point(
    statuses: &mut HashMap<String, String>,
    deps_by_key: &HashMap<String, Vec<String>>,
    skip_reasons: &mut HashMap<String, String>,
    inactive_edges: &HashSet<(String, String)>,
) -> Vec<(String, String)> {
    let mut newly_skipped = Vec::new();
    loop {
        let mut changed = false;
        let mut pending_keys: Vec<String> = statuses
            .iter()
            .filter_map(|(k, s)| if s == "pending" { Some(k.clone()) } else { None })
            .collect();
        pending_keys.sort();

        for key in pending_keys {
            let deps = match deps_by_key.get(&key) {
                Some(d) if !d.is_empty() => d,
                _ => continue,
            };
            let mut failed_up = false;
            let mut all_resolved = true;
            let mut active = 0usize;
            for d in deps {
                match statuses.get(d).map(String::as_str) {
                    Some("failed") => failed_up = true,
                    Some("skipped") => {
                        let reason = skip_reasons.get(d).map(String::as_str).unwrap_or("upstream_failed");
                        if reason != "branch_not_taken" {
                            failed_up = true;
                        }
                    }
                    Some("completed") => {
                        if !inactive_edges.contains(&(d.clone(), key.clone())) {
                            active += 1;
                        }
                    }
                    _ => all_resolved = false,
                }
            }
            let reason = if failed_up {
                Some("upstream_failed")
            } else if all_resolved && active == 0 {
                Some("branch_not_taken")
            } else {
                None
            };
            if let Some(r) = reason {
                statuses.insert(key.clone(), "skipped".to_string());
                skip_reasons.insert(key.clone(), r.to_string());
                newly_skipped.push((key, r.to_string()));
                changed = true;
            }
        }

        if !changed {
            break;
        }
    }
    newly_skipped
}

/// A pending node is ready when every upstream is resolved (completed, or skipped because its
/// branch was not taken) and at least one incoming edge is active (or it has no upstreams).
fn node_is_ready(
    key: &str,
    deps: &[String],
    statuses: &HashMap<String, String>,
    skip_reasons: &HashMap<String, String>,
    inactive_edges: &HashSet<(String, String)>,
) -> bool {
    if deps.is_empty() {
        return true;
    }
    let mut active = 0usize;
    for d in deps {
        match statuses.get(d).map(String::as_str) {
            Some("completed") => {
                if !inactive_edges.contains(&(d.clone(), key.to_string())) {
                    active += 1;
                }
            }
            Some("skipped") if skip_reasons.get(d).map(String::as_str) == Some("branch_not_taken") => {}
            _ => return false,
        }
    }
    active > 0
}

async fn load_workflow_defaults(pool: &PgPool, workflow_id: Option<Uuid>) -> WorkflowDefaults {
    let Some(id) = workflow_id else {
        return WorkflowDefaults::default();
    };
    match sqlx::query_as::<_, (Option<Uuid>, String, String)>(
        "SELECT default_provider_id, default_model, default_agent_cli FROM workflows WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    {
        Ok(Some((provider_id, model, agent_cli))) => WorkflowDefaults {
            provider_id,
            model: model.trim().to_string(),
            agent_cli: agent_cli.trim().to_string(),
        },
        Ok(None) => WorkflowDefaults::default(),
        Err(e) => {
            tracing::warn!(error = %e, workflow_id = %id, "Failed loading workflow model defaults");
            WorkflowDefaults::default()
        }
    }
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

    let defaults = Arc::new(load_workflow_defaults(&state.pool, run.workflow_id).await);
    let branch_edges: Vec<BranchEdge> = run
        .output
        .get("edge_branches")
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    let mut inactive_edges: HashSet<(String, String)> = HashSet::new();
    let mut skip_reasons: HashMap<String, String> = HashMap::new();

    let semaphore = Arc::new(Semaphore::new(MAX_PARALLEL_NODES));
    let working_dir_cache = Arc::new(tokio::sync::Mutex::new(None::<WorkingDirGuard>));
    let mut join_set: JoinSet<NodeExecOutcome> = JoinSet::new();

    let mut statuses: HashMap<String, String> = HashMap::with_capacity(nodes.len());
    let mut node_map: HashMap<String, TaskRunNode> = HashMap::with_capacity(nodes.len());
    let mut deps_by_key: HashMap<String, Vec<String>> = HashMap::with_capacity(nodes.len());
    let mut outputs_by_key: BTreeMap<String, Value> = BTreeMap::new();
    let mut logs_by_key: BTreeMap<String, String> = BTreeMap::new();
    let mut last_completed_key: Option<String> = None;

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

        // 1. Transitively skip pending nodes whose upstream failed, or whose every branch was not taken
        let newly_skipped =
            resolve_skips_fixed_point(&mut statuses, &deps_by_key, &mut skip_reasons, &inactive_edges);
        for (key, reason) in &newly_skipped {
            let skipped_out = json!({
                "skipped": true,
                "reason": reason,
                "output": "",
                "summary": if reason == "branch_not_taken" {
                    "Skipped: condition branch not taken".to_string()
                } else {
                    "Skipped: an upstream step failed".to_string()
                },
            });
            let _ = sqlx::query(
                "UPDATE task_run_nodes SET status = 'skipped', error = $3, output_data = $4, finished_at = now() WHERE run_id = $1 AND node_key = $2",
            )
            .bind(run_id)
            .bind(key)
            .bind(reason)
            .bind(&skipped_out)
            .execute(&state.pool)
            .await;

            if reason == "branch_not_taken" {
                record_and_broadcast(
                    &state.pool,
                    &state.ws,
                    "task_run_updated",
                    &run_arc.agent_type,
                    &format!("Node '{}' skipped (branch not taken) in '{}'", key, run_arc.title),
                    json!({
                        "run_id": run_id,
                        "node_key": key,
                        "node_status": "skipped",
                        "reason": reason,
                    }),
                )
                .await;
            }
        }

        // 2. Spawn all pending nodes whose dependencies are resolved with >= 1 active incoming edge
        let mut ready_keys: Vec<String> = statuses
            .iter()
            .filter_map(|(k, s)| if s == "pending" { Some(k.clone()) } else { None })
            .filter(|k| {
                node_is_ready(
                    k,
                    &node_map[k].depends_on,
                    &statuses,
                    &skip_reasons,
                    &inactive_edges,
                )
            })
            .collect();
        ready_keys.sort();

        let steps_snapshot: Option<Arc<serde_json::Map<String, Value>>> = if ready_keys.is_empty() {
            None
        } else {
            Some(Arc::new(
                outputs_by_key
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            ))
        };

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

            record_and_broadcast(
                &state.pool,
                &state.ws,
                "task_run_updated",
                &run_arc.agent_type,
                &format!("Node '{}' running in '{}'", key, run_arc.title),
                json!({
                    "run_id": run_id,
                    "node_key": key,
                    "node_status": "running",
                    "node_type": node.node_type,
                }),
            )
            .await;

            let state_c = state.clone();
            let run_c = run_arc.clone();
            let sem_c = semaphore.clone();
            let wdir_c = working_dir_cache.clone();
            let defaults_c = defaults.clone();
            let steps_c = steps_snapshot.clone().unwrap_or_default();

            join_set.spawn(async move {
                let _permit = sem_c.acquire_owned().await.ok();
                let ctx = NodeRunCtx {
                    state: state_c.as_ref(),
                    run: run_c.as_ref(),
                    node_key: &node.node_key,
                    defaults: defaults_c.as_ref(),
                    steps: steps_c.as_ref(),
                    wdir: wdir_c.as_ref(),
                };
                let (_resolved, unresolved, mut res) =
                    run_node_with_interpolation(&ctx, &node.node_type, &node.config, &input_data).await;
                if !unresolved.is_empty() {
                    if let Ok((_, logs, _, _)) = &mut res {
                        *logs = format!(
                            "[warn] Unresolved placeholders: {}\n{}",
                            unresolved
                                .iter()
                                .map(|u| format!("{{{{{u}}}}}"))
                                .collect::<Vec<_>>()
                                .join(", "),
                            logs
                        );
                    }
                }
                NodeExecOutcome {
                    node_key: node.node_key.clone(),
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
        if join_set.is_empty() {
            // Nothing running and nothing became ready: remaining pending nodes are unreachable.
            let stuck: Vec<String> = statuses
                .iter()
                .filter_map(|(k, s)| if s == "pending" { Some(k.clone()) } else { None })
                .collect();
            for key in stuck {
                statuses.insert(key.clone(), "skipped".to_string());
                skip_reasons.insert(key.clone(), "unreachable".to_string());
                let _ = sqlx::query(
                    "UPDATE task_run_nodes SET status = 'skipped', error = 'unreachable', finished_at = now() WHERE run_id = $1 AND node_key = $2",
                )
                .bind(run_id)
                .bind(&key)
                .execute(&state.pool)
                .await;
            }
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

                                // Conditional routing: deactivate edges whose branch differs from the chosen one
                                if let Some(chosen) = out_val.get("branch").and_then(|b| b.as_str()) {
                                    let chosen = chosen.trim().to_lowercase();
                                    for be in branch_edges.iter().filter(|be| be.from == key) {
                                        if be.branch != chosen {
                                            inactive_edges.insert((be.from.clone(), be.to.clone()));
                                        }
                                    }
                                }

                                outputs_by_key.insert(key.clone(), out_val.clone());
                                last_completed_key = Some(key.clone());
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
                                        "branch": out_val.get("branch"),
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
    } else if let Some(last_out) = last_completed_key
        .as_ref()
        .and_then(|k| outputs_by_key.get(k))
        .or_else(|| outputs_by_key.values().next_back())
    {
        last_out
            .get("summary")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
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
        "final_output": last_completed_key.as_ref().and_then(|k| outputs_by_key.get(k)).and_then(|o| o.get("output")).cloned(),
        "skipped": skip_reasons,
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
    let run_output = json!({
        "input": initial_input,
        "edge_branches": dag.edge_branches,
    });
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
    let default_agent_cli = req
        .default_agent_cli
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    ensure_admin_if(
        &principal,
        dag_requires_admin(&dag) || !default_agent_cli.is_empty(),
    )?;

    let description = req.description.unwrap_or_default();
    let is_active = req.is_active.unwrap_or(true);
    let category = req
        .category
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("general")
        .to_string();
    let tags = req.tags.unwrap_or_default();
    let default_provider_id = req.default_provider_id;
    let default_model = req
        .default_model
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();

    let workflow = sqlx::query_as::<_, Workflow>(
        r#"
        INSERT INTO workflows (
            project_id, workspace_id, name, description, graph_spec, is_active,
            category, tags, default_provider_id, default_model, default_agent_cli
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        RETURNING *
        "#,
    )
    .bind(req.project_id)
    .bind(req.workspace_id)
    .bind(name)
    .bind(&description)
    .bind(&req.graph_spec)
    .bind(is_active)
    .bind(&category)
    .bind(&tags)
    .bind(default_provider_id)
    .bind(&default_model)
    .bind(&default_agent_cli)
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

#[derive(Debug, Clone)]
pub struct PatchedWorkflowFields {
    pub name: String,
    pub description: String,
    pub project_id: Option<Uuid>,
    pub workspace_id: Option<Uuid>,
    pub graph_spec: Value,
    pub is_active: bool,
    pub category: String,
    pub tags: Vec<String>,
    pub default_provider_id: Option<Uuid>,
    pub default_model: String,
    pub default_agent_cli: String,
}

pub fn apply_workflow_patch(
    existing: &Workflow,
    req: UpdateWorkflowRequest,
    principal: &AuthPrincipal,
) -> AppResult<PatchedWorkflowFields> {
    let next_name = match req.name {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(AppError::BadRequest(
                    "Workflow name cannot be empty".into(),
                ));
            }
            trimmed.to_string()
        }
        None => existing.name.clone(),
    };

    let next_description = req.description.unwrap_or_else(|| existing.description.clone());
    let next_project_id = req.project_id.unwrap_or(existing.project_id);
    let next_workspace_id = req.workspace_id.unwrap_or(existing.workspace_id);
    let next_is_active = req.is_active.unwrap_or(existing.is_active);
    let next_category = match req.category {
        Some(raw) => {
            let t = raw.trim();
            if t.is_empty() {
                "general".to_string()
            } else {
                t.to_string()
            }
        }
        None => existing.category.clone(),
    };
    let next_tags = req.tags.unwrap_or_else(|| existing.tags.clone());
    let next_default_provider_id = req
        .default_provider_id
        .unwrap_or(existing.default_provider_id);
    let next_default_model = req
        .default_model
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| existing.default_model.clone());
    let next_default_agent_cli = req
        .default_agent_cli
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| existing.default_agent_cli.clone());

    if !next_default_agent_cli.is_empty() {
        ensure_admin_if(principal, true)?;
    }

    let next_graph_spec = match req.graph_spec {
        Some(spec) => {
            let dag = parse_and_validate_graph_spec(&spec)?;
            ensure_admin_if(principal, dag_requires_admin(&dag))?;
            spec
        }
        None => {
            let dag = parse_and_validate_graph_spec(&existing.graph_spec)?;
            ensure_admin_if(principal, dag_requires_admin(&dag))?;
            existing.graph_spec.clone()
        }
    };

    Ok(PatchedWorkflowFields {
        name: next_name,
        description: next_description,
        project_id: next_project_id,
        workspace_id: next_workspace_id,
        graph_spec: next_graph_spec,
        is_active: next_is_active,
        category: next_category,
        tags: next_tags,
        default_provider_id: next_default_provider_id,
        default_model: next_default_model,
        default_agent_cli: next_default_agent_cli,
    })
}

pub async fn update_workflow_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<UpdateWorkflowRequest>,
) -> AppResult<Json<Workflow>> {
    let principal = require_auth(&state, &headers).await?;
    let existing = sqlx::query_as::<_, Workflow>("SELECT * FROM workflows WHERE id = $1")
        .bind(id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| AppError::NotFound("Workflow not found".into()))?;

    let patched = apply_workflow_patch(&existing, req, &principal)?;

    let updated = sqlx::query_as::<_, Workflow>(
        r#"
        UPDATE workflows
        SET project_id = $2,
            workspace_id = $3,
            name = $4,
            description = $5,
            graph_spec = $6,
            is_active = $7,
            category = $8,
            tags = $9,
            default_provider_id = $10,
            default_model = $11,
            default_agent_cli = $12,
            updated_at = now()
        WHERE id = $1
        RETURNING *
        "#,
    )
    .bind(id)
    .bind(patched.project_id)
    .bind(patched.workspace_id)
    .bind(&patched.name)
    .bind(&patched.description)
    .bind(&patched.graph_spec)
    .bind(patched.is_active)
    .bind(&patched.category)
    .bind(&patched.tags)
    .bind(patched.default_provider_id)
    .bind(&patched.default_model)
    .bind(&patched.default_agent_cli)
    .fetch_one(&state.pool)
    .await?;

    record_and_broadcast(
        &state.pool,
        &state.ws,
        "workflow_updated",
        "system",
        &format!("Updated workflow '{}'", updated.name),
        json!({ "workflow_id": updated.id, "is_active": updated.is_active }),
    )
    .await;

    Ok(Json(updated))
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

pub async fn bulk_delete_workflows_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<Value>,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let ids_arr = req
        .get("ids")
        .and_then(|v| v.as_array())
        .ok_or_else(|| AppError::BadRequest("bulk-delete requires an 'ids' array".into()))?;

    let mut ids: Vec<Uuid> = Vec::with_capacity(ids_arr.len());
    for raw in ids_arr {
        if let Some(s) = raw.as_str() {
            let parsed = Uuid::parse_str(s.trim())
                .map_err(|_| AppError::BadRequest(format!("Invalid workflow UUID: '{s}'")))?;
            ids.push(parsed);
        } else {
            return Err(AppError::BadRequest(
                "All items in 'ids' must be UUID strings".into(),
            ));
        }
    }

    if ids.is_empty() {
        return Ok(Json(json!({ "deleted_count": 0 })));
    }

    let res = sqlx::query("DELETE FROM workflows WHERE id = ANY($1)")
        .bind(&ids)
        .execute(&state.pool)
        .await?;

    Ok(Json(json!({ "deleted_count": res.rows_affected() })))
}

pub async fn test_workflow_step_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<Value>,
) -> AppResult<Json<Value>> {
    let principal = require_auth(&state, &headers).await?;
    let node_obj = req
        .get("node")
        .and_then(|v| v.as_object())
        .ok_or_else(|| AppError::BadRequest("test-step requires a 'node' object".into()))?;

    let node_key = node_obj
        .get("key")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("test_step")
        .to_string();

    let raw_type = node_obj
        .get("node_type")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest("node.node_type is required".into()))?;

    let node_type = normalize_node_type(raw_type)
        .ok_or_else(|| AppError::BadRequest(format!("Unsupported node_type '{raw_type}'")))?;

    let title = node_obj
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&node_key)
        .to_string();

    let raw_config = node_obj
        .get("config")
        .cloned()
        .unwrap_or_else(|| json!({}));

    let mock_upstream = req
        .get("mock_upstream")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let workflow_input = req.get("input").cloned().unwrap_or_else(|| json!({}));
    let prompt = req
        .get("prompt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let project_id = cfg_uuid(&req, "project_id");
    let workspace_id = cfg_uuid(&req, "workspace_id");
    let defaults = WorkflowDefaults {
        provider_id: cfg_uuid(&req, "default_provider_id"),
        model: cfg_str(&req, "default_model").unwrap_or_default(),
        agent_cli: cfg_str(&req, "default_agent_cli").unwrap_or_default(),
    };

    // Pre-interpolate config so SQL access and admin checks inspect the resolved SQL/command
    let previous = node_obj
        .get("depends_on")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .or_else(|| mock_upstream.keys().next().cloned());

    let pre_ctx = InterpCtx {
        prompt: &prompt,
        input: &workflow_input,
        steps: &mock_upstream,
        previous: previous.as_deref(),
        extras: None,
    };
    let mut pre_unresolved = Vec::new();
    let preview_config = interpolate_value(&raw_config, &pre_ctx, &mut pre_unresolved);

    if node_type == "db_query" {
        let sql = cfg_str_any(&preview_config, &["sql", "query"]).unwrap_or_default();
        let connection_id = cfg_uuid(&preview_config, "connection_id");
        let inline_dsn = cfg_str(&preview_config, "inline_dsn");
        let db_kind = cfg_str(&preview_config, "db_kind");
        let read_only = cfg_bool(&preview_config, "read_only", true);
        ensure_sql_access(
            &principal,
            connection_id,
            db_kind.as_deref(),
            inline_dsn.as_deref(),
            &sql,
            read_only,
        )?;
    }

    let needs_admin = node_requires_admin(&node_type, &preview_config)
        || (!defaults.agent_cli.trim().is_empty()
            && matches!(node_type.as_str(), "crew_agent" | "agent_task" | "cli_agent"));
    ensure_admin_if(&principal, needs_admin)?;

    let now = Utc::now();
    let synthetic_run = TaskRun {
        id: Uuid::new_v4(),
        run_kind: "test_step".to_string(),
        workflow_id: None,
        schedule_id: None,
        project_id,
        workspace_id,
        agent_type: cfg_str(&raw_config, "agent_type")
            .unwrap_or_else(|| "brain_graph_agent".to_string()),
        title,
        prompt: prompt.clone(),
        status: "running".to_string(),
        context_source: "test_step".to_string(),
        graph_hits: 0,
        disk_reads: 0,
        result_summary: String::new(),
        logs: String::new(),
        output: json!({ "input": workflow_input }),
        error: None,
        started_at: Some(now),
        finished_at: None,
        created_at: now,
    };

    let input_data = json!({
        "prompt": prompt,
        "input": workflow_input,
        "upstream": Value::Object(mock_upstream.clone()),
    });

    let working_dir_cache = tokio::sync::Mutex::new(None::<WorkingDirGuard>);
    let started = std::time::Instant::now();
    let ctx = NodeRunCtx {
        state: state.as_ref(),
        run: &synthetic_run,
        node_key: &node_key,
        defaults: &defaults,
        steps: &mock_upstream,
        wdir: &working_dir_cache,
    };

    let (resolved_config, unresolved, result) =
        run_node_with_interpolation(&ctx, &node_type, &raw_config, &input_data).await;
    let duration_ms = started.elapsed().as_millis() as u64;
    let redacted_config = redact_secrets(&resolved_config);

    // Drop temp workdir if any was materialized
    {
        let mut guard = working_dir_cache.lock().await;
        *guard = None;
    }

    let warn_prefix = if unresolved.is_empty() {
        String::new()
    } else {
        format!(
            "[warn] Unresolved placeholders: {}\n",
            unresolved
                .iter()
                .map(|u| format!("{{{{{u}}}}}"))
                .collect::<Vec<_>>()
                .join(", ")
        )
    };

    match result {
        Ok((output, logs, _gh, _dr)) => Ok(Json(json!({
            "ok": true,
            "duration_ms": duration_ms,
            "output": output,
            "logs": format!("{warn_prefix}{logs}").trim(),
            "resolved_config": redacted_config,
            "error": Value::Null,
        }))),
        Err(err) => {
            let msg = err.to_string();
            Ok(Json(json!({
                "ok": false,
                "duration_ms": duration_ms,
                "output": json!({}),
                "logs": format!("{warn_prefix}{msg}").trim(),
                "resolved_config": redacted_config,
                "error": msg,
            })))
        }
    }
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
    ensure_admin_if(
        &principal,
        dag_requires_admin(&dag) || !workflow.default_agent_cli.trim().is_empty(),
    )?;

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
            if dag_requires_admin(&dag) || !wf.default_agent_cli.trim().is_empty() {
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

    #[test]
    fn test_apply_workflow_patch_validation_and_privileges() {
        let now = Utc::now();
        let pid = Uuid::new_v4();
        let existing = Workflow {
            id: Uuid::new_v4(),
            project_id: Some(pid),
            workspace_id: None,
            name: "Initial Workflow".to_string(),
            description: "Original".to_string(),
            graph_spec: json!({
                "nodes": [
                    { "key": "q", "title": "Query", "node_type": "graph_query" }
                ]
            }),
            is_active: true,
            category: "general".to_string(),
            tags: vec!["audit".to_string()],
            default_provider_id: None,
            default_model: String::new(),
            default_agent_cli: String::new(),
            created_at: now,
            updated_at: now,
        };

        // 1. Valid partial patch (non-admin allowed for safe graph_spec; null clears project_id)
        let non_admin = AuthPrincipal::OAuthAccess {
            client_id: "c1".into(),
            scopes: vec!["mcp".into()],
        };
        let patch_req: UpdateWorkflowRequest = serde_json::from_value(json!({
            "name": "  Updated Workflow  ",
            "project_id": null,
            "is_active": false,
            "category": "crews",
            "tags": ["crew", "sql"],
            "default_model": "gpt-4o-mini",
            "graph_spec": {
                "nodes": [
                    { "key": "q", "node_type": "graph_query" },
                    { "key": "s", "node_type": "store_memory", "depends_on": ["q"] }
                ]
            }
        }))
        .unwrap();

        let patched =
            apply_workflow_patch(&existing, patch_req, &non_admin).expect("valid patch");
        assert_eq!(patched.name, "Updated Workflow");
        assert_eq!(patched.description, "Original");
        assert_eq!(patched.project_id, None);
        assert!(!patched.is_active);
        assert_eq!(patched.category, "crews");
        assert_eq!(patched.tags, vec!["crew".to_string(), "sql".to_string()]);
        assert_eq!(patched.default_model, "gpt-4o-mini");

        // 2. Reject empty name
        let empty_name: UpdateWorkflowRequest =
            serde_json::from_value(json!({ "name": "   " })).unwrap();
        assert!(apply_workflow_patch(&existing, empty_name, &AuthPrincipal::AdminSession).is_err());

        // 3. Reject cycle in graph_spec
        let cyclic: UpdateWorkflowRequest = serde_json::from_value(json!({
            "graph_spec": {
                "nodes": [
                    { "key": "a", "node_type": "graph_query", "depends_on": ["b"] },
                    { "key": "b", "node_type": "store_memory", "depends_on": ["a"] }
                ]
            }
        }))
        .unwrap();
        assert!(apply_workflow_patch(&existing, cyclic, &AuthPrincipal::AdminSession).is_err());

        // 4. Reject privilege escalation to shell_cmd for non-admin, allow for admin
        let shell_patch: UpdateWorkflowRequest = serde_json::from_value(json!({
            "graph_spec": {
                "nodes": [
                    { "key": "sh", "node_type": "shell_cmd", "config": { "command": "echo ok" } }
                ]
            }
        }))
        .unwrap();
        assert!(apply_workflow_patch(&existing, shell_patch.clone(), &non_admin).is_err());
        assert!(
            apply_workflow_patch(&existing, shell_patch, &AuthPrincipal::AdminSession).is_ok()
        );
    }

    #[test]
    fn test_all_15_node_types_and_conditional_diamond_branching() {
        let spec = json!({
            "viewport": { "x": 10, "y": 20, "zoom": 0.9 },
            "nodes": [
                { "key": "n1", "node_type": "ai_agent", "position": { "x": 60, "y": 60 } },
                { "key": "n2", "node_type": "cli_agent" },
                { "key": "n3", "node_type": "crew_synthesizer", "depends_on": ["n1", "n2"] },
                { "key": "n4", "node_type": "db_query" },
                { "key": "n5", "node_type": "connector_fetch" },
                { "key": "n6", "node_type": "web_search" },
                { "key": "n7", "node_type": "web_fetch" },
                { "key": "n8", "node_type": "http_request" },
                { "key": "n9", "node_type": "mcp_tool" },
                { "key": "n10", "node_type": "condition_router", "depends_on": ["n4"] },
                { "key": "t_branch", "node_type": "transform_json" },
                { "key": "f_branch", "node_type": "parallel_map" },
                { "key": "merge", "node_type": "store_memory", "depends_on": ["t_branch", "f_branch"] }
            ],
            "edges": [
                { "from": "n10", "to": "t_branch", "condition_branch": "true", "source_handle": "true", "label": "TRUE" },
                { "from": "n10", "to": "f_branch", "condition_branch": "false", "source_handle": "false", "label": "FALSE" },
                { "from": "t_branch", "to": "merge" },
                { "from": "f_branch", "to": "merge" }
            ]
        });

        let dag = parse_and_validate_graph_spec(&spec).expect("valid 15-type DAG");
        assert_eq!(dag.edge_branches.len(), 2);

        // Simulate condition_router completing with branch="true":
        // f_branch must be skipped (branch_not_taken), t_branch runs, and diamond merge still runs!
        let mut statuses = HashMap::from([
            ("n10".to_string(), "completed".to_string()),
            ("t_branch".to_string(), "pending".to_string()),
            ("f_branch".to_string(), "pending".to_string()),
            ("merge".to_string(), "pending".to_string()),
        ]);
        let deps = HashMap::from([
            ("n10".to_string(), vec![]),
            ("t_branch".to_string(), vec!["n10".to_string()]),
            ("f_branch".to_string(), vec!["n10".to_string()]),
            ("merge".to_string(), vec!["t_branch".to_string(), "f_branch".to_string()]),
        ]);
        let mut skip_reasons = HashMap::new();
        let mut inactive = HashSet::new();
        inactive.insert(("n10".to_string(), "f_branch".to_string()));

        let skipped = resolve_skips_fixed_point(&mut statuses, &deps, &mut skip_reasons, &inactive);
        assert_eq!(skipped, vec![("f_branch".to_string(), "branch_not_taken".to_string())]);
        assert!(node_is_ready("t_branch", &deps["t_branch"], &statuses, &skip_reasons, &inactive));
        assert!(!node_is_ready("merge", &deps["merge"], &statuses, &skip_reasons, &inactive));

        // Now t_branch completes -> diamond merge becomes ready even though f_branch was skipped!
        statuses.insert("t_branch".to_string(), "completed".to_string());
        let skipped2 = resolve_skips_fixed_point(&mut statuses, &deps, &mut skip_reasons, &inactive);
        assert!(skipped2.is_empty());
        assert!(node_is_ready("merge", &deps["merge"], &statuses, &skip_reasons, &inactive));
    }

    #[test]
    fn test_variable_interpolation_and_previous_alias() {
        let mut steps = serde_json::Map::new();
        steps.insert(
            "db_step".into(),
            json!({
                "output": "| total |\n|---|\n| 42 |",
                "summary": "1 row",
                "rows": [{ "total": 42, "tag": "alpha" }],
            }),
        );
        steps.insert(
            "search".into(),
            json!({
                "output": "1. Rust",
                "results": [{ "url": "https://www.rust-lang.org", "title": "Rust" }]
            }),
        );
        let input = json!({ "env": "prod" });
        let ctx = InterpCtx {
            prompt: "Audit system",
            input: &input,
            steps: &steps,
            previous: Some("db_step"),
            extras: None,
        };
        let cfg = json!({
            "task": "Prompt={{prompt}} env={{input.env}} count={{db_step.rows.0.total}} url={{search.results.0.url}} prev={{previous.summary}}",
            "rows_copy": "{{previous.rows}}"
        });
        let mut unresolved = Vec::new();
        let out = interpolate_value(&cfg, &ctx, &mut unresolved);
        assert!(unresolved.is_empty());
        assert_eq!(
            out["task"],
            "Prompt=Audit system env=prod count=42 url=https://www.rust-lang.org prev=1 row"
        );
        assert!(out["rows_copy"].is_array());
        assert_eq!(out["rows_copy"][0]["total"], 42);
    }

    #[tokio::test]
    async fn test_duckduckgo_html_parser_html_strip_and_condition_eval() {
        let ddg_html = r#"
            <div class="result">
                <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.rust-lang.org%2F&amp;rut=abc"><b>Rust</b> Programming Language</a>
                <a class="result__snippet">Empowering everyone to build reliable and efficient software.</a>
            </div>
        "#;
        let parsed = parse_duckduckgo_html(ddg_html, 5);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["url"], "https://www.rust-lang.org/");
        assert_eq!(parsed[0]["title"], "Rust Programming Language");
        assert!(parsed[0]["snippet"].as_str().unwrap().contains("reliable"));

        let page = "<html><head><title>Test &amp; Demo</title><style>body{color:red}</style></head><body><script>alert(1)</script><h1>Hello</h1><p>World &lt;3</p></body></html>";
        assert_eq!(extract_html_title(page), "Test & Demo");
        let text = html_to_text(page);
        assert!(text.contains("Hello"));
        assert!(text.contains("World <3"));
        assert!(!text.contains("alert(1)"));

        assert!(evaluate_condition(&json!("Status: APPROVED"), "contains", &json!("approved"), false).await.unwrap());
        assert!(evaluate_condition(&json!(42), "gt", &json!(10), false).await.unwrap());
        assert!(evaluate_condition(&json!("err-503"), "regex", &json!(r"err-\d{3}"), false).await.unwrap());
        assert!(is_blocked_ip("169.254.169.254".parse().unwrap()));
    }
}
