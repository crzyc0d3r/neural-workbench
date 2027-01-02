//! Process-local MCP counters. No database writes on the request path and no
//! request bodies, session identifiers or response text in the event stream.
use axum::{
    extract::{Request, State},
    http::HeaderMap,
    middleware::Next,
    response::Response,
    Json,
};
use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use uuid::Uuid;

use crate::{auth::require_auth, error::AppResult, models::ActivityEvent, AppState};

const MINUTES: i64 = 60;
const HISTORY: usize = 120;

#[derive(Clone)]
pub struct RpcOutcome {
    pub operation: &'static str,
    pub failed: bool,
    pub client: Option<&'static str>,
}

#[derive(Default, Clone, Serialize)]
struct Counts {
    requests: u64,
    errors: u64,
    elapsed_ms: f64,
}

#[derive(Default, Clone, Serialize)]
struct Bucket {
    minute: i64,
    #[serde(flatten)]
    counts: Counts,
}

#[derive(Default, Clone, Serialize)]
struct Traffic {
    sequence: i64,
    minutes: VecDeque<Bucket>,
    recent: VecDeque<ActivityEvent>,
    operations: BTreeMap<&'static str, Counts>,
}

impl Traffic {
    fn trim(&mut self, now: i64) {
        while self
            .minutes
            .front()
            .is_some_and(|b| b.minute <= now - MINUTES)
        {
            self.minutes.pop_front();
        }
    }

    fn record(
        &mut self,
        outcome: RpcOutcome,
        status: u16,
        ms: f64,
        instance: Uuid,
    ) -> ActivityEvent {
        let created_at = Utc::now();
        let minute = created_at.timestamp() / 60;
        self.trim(minute);
        if self.minutes.back().is_none_or(|b| b.minute != minute) {
            self.minutes.push_back(Bucket {
                minute,
                ..Default::default()
            });
            if self.minutes.len() > MINUTES as usize {
                self.minutes.pop_front();
            }
        }
        self.sequence += 1;
        let operation = outcome.operation;
        let failed = outcome.failed;
        for count in [
            &mut self.minutes.back_mut().unwrap().counts,
            self.operations.entry(operation).or_default(),
        ] {
            count.requests += 1;
            count.errors += u64::from(failed);
            count.elapsed_ms += ms;
        }
        let mut event = ActivityEvent {
            id: -self.sequence, // positive IDs are reserved for persisted activity
            created_at,
            event_type: "mcp_request".into(),
            agent: outcome.client.unwrap_or("mcp").into(),
            summary: operation.into(),
            payload: json!({ "instance": instance, "sequence": self.sequence,
                "failed": failed, "duration_ms": ms, "status": status }),
        };
        self.recent.push_front(event.clone());
        self.recent.truncate(HISTORY);
        // A single live frame can repair dropped earlier frames, even when
        // requests exceed the length of the dashboard's bounded activity feed.
        event.payload["minute_counts"] = json!(self.minutes.back());
        event.payload["operation_counts"] = json!(self.operations[operation]);
        event
    }
}

pub struct Monitor {
    instance: Uuid,
    started: Instant,
    active: AtomicUsize,
    traffic: Mutex<Traffic>,
    clients: Mutex<VecDeque<(String, &'static str)>>,
}

impl Default for Monitor {
    fn default() -> Self {
        Self {
            instance: Uuid::new_v4(),
            started: Instant::now(),
            active: AtomicUsize::new(0),
            traffic: Mutex::default(),
            clients: Mutex::default(),
        }
    }
}

impl Monitor {
    // Display labels are self-reported by initialize, never an identity check.
    // Only recognize known client families. No session IDs or raw client strings
    // are published or stored, and stale entries are bounded.
    pub fn client(&self, session: &str, initialize: Option<&str>) -> Option<&'static str> {
        let key = crate::auth::sha256_hex(session);
        let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        let Some(raw) = initialize else {
            return clients
                .iter()
                .find(|(id, _)| id == &key)
                .map(|(_, name)| *name);
        };
        clients.retain(|(id, _)| id != &key);
        let name = raw.get(..raw.len().min(100))?.to_ascii_lowercase();
        let family = [
            "antigravity",
            "claude",
            "chatgpt",
            "codex",
            "gemini",
            "grok",
            "cursor",
            "windsurf",
            "opencode",
            "copilot",
            "cline",
            "vscode",
            "brain",
        ]
        .into_iter()
        .find(|family| name.contains(family))?;
        clients.push_front((key, family));
        clients.truncate(1024);
        Some(family)
    }
}

// Drop on cancellation as well as on a normal HTTP response.
struct Active<'a>(&'a AtomicUsize);

impl Drop for Active<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

pub async fn track_mcp(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    let monitor = &state.monitor;
    let start = Instant::now();
    monitor.active.fetch_add(1, Ordering::Relaxed);
    let _active = Active(&monitor.active);
    let fallback = match req.method().as_str() {
        "DELETE" => "session/delete",
        "GET" => "GET",
        "HEAD" => "HEAD",
        _ => "POST",
    };
    let mut response = next.run(req).await;
    let status = response.status();
    let outcome = response
        .extensions_mut()
        .remove::<RpcOutcome>()
        .unwrap_or(RpcOutcome {
            operation: fallback,
            client: None,
            failed: !status.is_success(),
        });
    let event = monitor
        .traffic
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .record(
            outcome,
            status.as_u16(),
            start.elapsed().as_secs_f64() * 1000.,
            monitor.instance,
        );
    state.ws.broadcast(event);
    response
}

// The probe and optional statistics are separate. Missing permissions to a
// statistics view do not look like an outage. Pool wait is part of probe time.
async fn probe(state: &AppState) -> Value {
    let start = Instant::now();
    let ping = tokio::time::timeout(
        Duration::from_secs(3),
        sqlx::query_scalar::<_, i32>("SELECT 1").fetch_one(&state.pool),
    )
    .await;
    let latency = start.elapsed().as_secs_f64() * 1000.;
    if !matches!(ping, Ok(Ok(1))) {
        return json!({"connected":false,"latency_ms":latency});
    }
    let stats = tokio::time::timeout(Duration::from_secs(3), sqlx::query_scalar::<_, Value>(
        r#"
        SELECT json_build_object(
            'version', split_part(current_setting('server_version'), ' ', 1),
            'bytes', pg_database_size(datname),
            'blob_storage_bytes', pg_total_relation_size('code_blobs') + pg_total_relation_size('file_attachments'),
            'sessions', numbackends,
            'server_connections', (SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend'),
            'max_connections', current_setting('max_connections')::int,
            'blocked', (SELECT count(*) FROM pg_stat_activity WHERE datid=d.datid AND wait_event_type='Lock'),
            'cache_pct', round(blks_hit::numeric * 100 / NULLIF(blks_hit::numeric + blks_read, 0), 2),
            'commits', xact_commit, 'rollbacks', xact_rollback, 'deadlocks', deadlocks,
            'temp_bytes', temp_bytes, 'stats_reset', stats_reset,
            'uptime', extract(epoch FROM now()-pg_postmaster_start_time())::bigint,
            'vector', (SELECT extversion FROM pg_extension WHERE extname='vector'),
            'vectorscale', (SELECT extversion FROM pg_extension WHERE extname='vectorscale'),
            'indexes', (SELECT json_agg(t.relname || ' · ' || a.amname ORDER BY t.relname)
                FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid
                JOIN pg_am a ON a.oid=c.relam WHERE i.indisvalid AND a.amname IN ('diskann','hnsw','ivfflat')
                AND t.oid IN ('memories'::regclass,'graph_nodes'::regclass))
        )::jsonb FROM pg_stat_database d WHERE datname=current_database()
        "#).fetch_one(&state.pool)).await;
    let stats = match stats {
        Ok(Ok(value)) => Some(value),
        _ => None,
    };
    json!({"connected":true,"latency_ms":latency,"stats":stats})
}

pub async fn snapshot_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> AppResult<Json<Value>> {
    require_auth(&state, &headers).await?;
    let database = probe(&state).await;
    let process = tokio::fs::read_to_string("/proc/self/status")
        .await
        .unwrap_or_default();
    let proc_stat = |field: &str| {
        process.lines().find_map(|line| {
            line.strip_prefix(field)?
                .split_whitespace()
                .next()?
                .parse::<u64>()
                .ok()
        })
    };
    let monitor = &state.monitor;
    let (now, traffic) = {
        let mut data = monitor.traffic.lock().unwrap_or_else(|e| e.into_inner());
        let now = Utc::now();
        data.trim(now.timestamp() / 60);
        (now, data.clone())
    };
    Ok(Json(json!({
        "sampled_at": now, "instance": monitor.instance,
        "uptime":monitor.started.elapsed().as_secs(), "version":env!("CARGO_PKG_VERSION"),
        "resident_bytes": proc_stat("VmRSS:").map(|n| n * 1024),
        "threads": proc_stat("Threads:"), "parallelism": std::thread::available_parallelism().ok(),
        "listeners": state.ws.listeners(), "active": monitor.active.load(Ordering::Relaxed),
        "database": database, "traffic": traffic,
        "pool": { "size": state.pool.size(), "idle": state.pool.num_idle(), "max": state.config.db_max_connections }
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_family_is_allowlisted_and_bound_to_its_session() {
        let monitor = Monitor::default();
        assert_eq!(monitor.client("session1", Some("codex-cli")), Some("codex"));
        assert_eq!(monitor.client("session1", None), Some("codex"));
        assert_eq!(monitor.client("session2", None), None);
        assert_eq!(monitor.client("session1", Some("private text")), None);
        assert_eq!(monitor.client("session1", None), None);
    }

    #[test]
    fn bounded_history_keeps_accurate_counts_and_expires_inactive_minutes() {
        let mut t = Traffic::default();
        let instance = Uuid::new_v4();
        for i in 0..250 {
            t.record(
                RpcOutcome {
                    operation: "ping",
                    client: None,
                    failed: i % 2 == 0,
                },
                200,
                1.5,
                instance,
            );
        }
        assert_eq!(t.recent.len(), HISTORY);
        assert_eq!(t.recent[0].payload["sequence"], 250);
        assert_eq!(t.operations["ping"].errors, 125);
        assert_eq!(t.operations["ping"].elapsed_ms, 375.);
        assert_eq!(
            t.minutes.iter().map(|b| b.counts.requests).sum::<u64>(),
            250
        );
        t.trim(t.minutes.back().unwrap().minute + MINUTES);
        assert!(t.minutes.is_empty());
        assert_eq!(t.sequence, 250);
    }
}
