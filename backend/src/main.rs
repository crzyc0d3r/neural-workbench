mod api;
mod attachments;
mod auth;
mod blobs;
mod code_intelligence;
mod code_media;
mod code_parser;
mod code_rename;
mod config;
mod connectors;
mod core;
mod db;
mod embeddings;
mod error;
mod import_export;
mod mcp;
mod models;
mod oauth;
mod operations;
mod taskgraph;
mod worker;
mod workflow_providers;
mod workspaces;
mod ws;

use axum::{
    extract::DefaultBodyLimit,
    http::{header, HeaderValue, Method, Request},
    routing::{delete, get, patch, post},
    Router,
};
use sqlx::PgPool;
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::{watch, Notify, RwLock};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    services::{ServeDir, ServeFile},
    trace::TraceLayer,
};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};
use uuid::Uuid;

use crate::{
    auth::WsTicketStore,
    config::Config,
    embeddings::{EmbeddingService, EnrichmentService},
    ws::WsHub,
};

pub struct AppState {
    pub pool: PgPool,
    pub config: Config,
    pub embeddings: EmbeddingService,
    pub enrichment: EnrichmentService,
    pub worker_notify: Arc<Notify>,
    pub ws: WsHub,
    pub monitor: operations::Monitor,
    pub mcp_streams: mcp::Streams,
    pub ws_tickets: WsTicketStore,
    pub task_cancels: Arc<RwLock<HashMap<Uuid, watch::Sender<bool>>>>,
}

fn allowed_origins(config: &Config) -> Vec<HeaderValue> {
    let mut origin_strings: HashSet<String> = HashSet::new();
    let p = config.port;
    origin_strings.insert(format!("http://localhost:{p}"));
    origin_strings.insert(format!("http://127.0.0.1:{p}"));
    origin_strings.insert("http://localhost:5173".to_string());
    origin_strings.insert("http://127.0.0.1:5173".to_string());

    if let Ok(parsed) = url::Url::parse(&config.public_url) {
        let origin = parsed.origin().ascii_serialization();
        if origin != "null" {
            origin_strings.insert(origin);
        }
    }
    for extra in &config.cors_allow_origins {
        origin_strings.insert(extra.clone());
    }

    origin_strings
        .into_iter()
        .filter_map(|o| HeaderValue::from_str(&o).ok())
        .collect()
}

fn build_cors_layer(config: &Config) -> CorsLayer {
    CorsLayer::new()
        .allow_origin(AllowOrigin::list(allowed_origins(config)))
        .allow_methods([
            Method::GET,
            Method::HEAD,
            Method::POST,
            Method::PATCH,
            Method::PUT,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::ACCEPT,
            header::RANGE,
            header::IF_RANGE,
            header::HeaderName::from_static("mcp-session-id"),
            header::HeaderName::from_static("mcp-protocol-version"),
        ])
        .expose_headers([
            header::HeaderName::from_static("mcp-session-id"),
            header::HeaderName::from_static("x-blob-hash"),
            header::CONTENT_DISPOSITION,
            header::CONTENT_RANGE,
            header::ACCEPT_RANGES,
            header::ETAG,
        ])
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,brain_server=debug,tower_http=info".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    let config = Config::from_env();
    config.validate()?;

    tracing::info!(
        port = config.port,
        auth_mode = config.auth_mode.as_str(),
        embedding_provider = %config.embedding_provider,
        embedding_model = %config.embedding_model,
        embedding_device = %config.embedding_device,
        enrichment_provider = %config.enrichment_provider,
        import_max_body_mb = config.import_max_body_mb,
        "Starting brain-server..."
    );

    let (pool, has_vectorscale) = db::init_db(&config).await?;
    tracing::info!(
        pgvectorscale = has_vectorscale,
        "Database initialized and schema ready"
    );

    let state = Arc::new(AppState {
        pool,
        embeddings: EmbeddingService::new(&config),
        enrichment: EnrichmentService::new(&config),
        worker_notify: Arc::new(Notify::new()),
        ws: WsHub::new(256),
        monitor: operations::Monitor::default(),
        mcp_streams: mcp::Streams::default(),
        ws_tickets: WsTicketStore::default(),
        task_cancels: Arc::new(RwLock::new(HashMap::new())),
        config: config.clone(),
    });

    state.embeddings.probe_startup_device().await;
    worker::spawn_background_worker(state.clone());
    taskgraph::spawn_scheduler(state.clone());

    let cors = build_cors_layer(&config);
    let import_limit_bytes = config.import_max_body_mb.saturating_mul(1024 * 1024);

    let trace_layer = TraceLayer::new_for_http().make_span_with(|req: &Request<_>| {
        // Log path only — never log query strings (tickets/codes/tokens)
        tracing::info_span!(
            "http_request",
            method = %req.method(),
            path = %req.uri().path()
        )
    });

    let import_routes = Router::new()
        .route("/api/import", post(import_export::import_handler))
        .route("/api/restore", post(import_export::restore_handler))
        .route(
            "/api/workspaces/{id}/push",
            post(workspaces::push_workspace_handler),
        )
        .route("/api/ingest/email", post(connectors::ingest_email_handler))
        .route("/api/ingest/plaud", post(connectors::ingest_plaud_handler))
        .route("/api/ingest/mcp", post(connectors::ingest_mcp_handler))
        .route(
            "/api/connectors/{id}/ingest",
            post(connectors::ingest_custom_handler),
        )
        .layer(DefaultBodyLimit::max(import_limit_bytes));

    let mut app = Router::new()
        // MCP Streamable HTTP
        .route(
            "/mcp",
            post(mcp::mcp_post).get(mcp::mcp_get).delete(mcp::mcp_delete)
                .layer(axum::middleware::from_fn_with_state(state.clone(), operations::track_mcp)),
        )
        // OAuth 2.1 Discovery & Endpoints
        .route(
            "/.well-known/oauth-protected-resource",
            get(oauth::protected_resource_metadata),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(oauth::authorization_server_metadata),
        )
        .route("/oauth/register", post(oauth::register_client))
        .route(
            "/oauth/authorize",
            get(oauth::authorize_get).post(oauth::authorize_post),
        )
        .route("/oauth/token", post(oauth::token_endpoint))
        // WebSocket live event stream
        .route("/ws", get(ws::ws_handler))
        // Health, Dashboard & Auth
        .route("/api/health", get(api::health_handler))
        .route("/api/status", get(api::status_handler))
        .route("/api/dashboard", get(api::dashboard_handler))
        .route("/api/auth/login", post(auth::login_handler))
        .route("/api/auth/me", get(auth::me_handler))
        .route("/api/auth/ws-ticket", post(auth::ws_ticket_handler))
        .route(
            "/api/auth/keys",
            get(auth::list_keys_handler).post(auth::create_key_handler),
        )
        .route("/api/auth/keys/{id}", delete(auth::delete_key_handler))
        // Knowledge Graph
        .route("/api/graph", get(api::get_graph_handler))
        .route("/api/graph/node/{id}", get(api::get_graph_node_handler))
        // Timeline & Topics
        .route("/api/timeline", get(api::get_timeline_handler))
        .route(
            "/api/topics",
            get(api::list_topics_handler).post(api::create_topic_handler),
        )
        // Threads & Handoffs
        .route(
            "/api/threads/{id}/attachments",
            get(attachments::thread_files).post(attachments::upload_thread),
        )
        .route(
            "/api/memories/{id}/attachments",
            get(attachments::memory_files).post(attachments::upload_memory),
        )
        .route(
            "/api/attachments/{id}",
            get(attachments::download).delete(attachments::delete),
        )
        .route("/api/threads", get(api::list_threads_handler))
        .route("/api/threads/merge", post(api::merge_threads_handler))
        .route(
            "/api/threads/{id}",
            get(api::get_thread_handler)
                .patch(api::patch_thread_handler)
                .delete(api::delete_thread_handler),
        )
        .route(
            "/api/threads/{id}/handoff-prompt",
            post(api::handoff_prompt_handler),
        )
        // Memories
        .route("/api/memories", post(api::create_memory_handler))
        .route(
            "/api/memories/{id}",
            patch(api::patch_memory_handler).delete(api::delete_memory_handler),
        )
        // Search & Analytics
        .route("/api/search", post(api::search_handler))
        .route("/api/analytics", get(api::analytics_handler))
        .route("/api/analytics/operations", get(operations::snapshot_handler))
        // R1: Projects, Workspaces, Uncommitted Code Sync & Code Graph
        .route(
            "/api/projects",
            get(workspaces::list_projects_handler).post(workspaces::create_project_handler),
        )
        .route(
            "/api/projects/{id}",
            get(workspaces::get_project_handler)
                .patch(workspaces::patch_project_handler)
                .delete(workspaces::delete_project_handler),
        )
        .route(
            "/api/projects/{id}/workspaces",
            post(workspaces::create_workspace_handler),
        )
        .route("/api/workspaces", get(workspaces::list_workspaces_handler))
        .route(
            "/api/workspaces/{id}",
            get(workspaces::get_workspace_handler).delete(workspaces::delete_workspace_handler),
        )
        .route(
            "/api/workspaces/{id}/pull",
            get(workspaces::pull_workspace_handler),
        )
        .route(
            "/api/workspaces/{id}/sync-from/{source_id}",
            post(workspaces::sync_workspace_from_handler),
        )
        .route(
            "/api/workspaces/{id}/snapshots",
            get(workspaces::list_workspace_snapshots_handler),
        )
        .route(
            "/api/workspaces/{id}/blob",
            get(blobs::get_handler).put(blobs::put_handler),
        )
        .route(
            "/api/workspaces/{id}/files",
            get(workspaces::list_workspace_files_handler),
        )
        .route(
            "/api/workspaces/{id}/snapshots/{snapshot}",
            get(workspaces::compare_snapshot_handler),
        )
        .route(
            "/api/workspaces/{id}/intelligence",
            get(code_intelligence::intelligence_handler),
        )
        .route(
            "/api/workspaces/{id}/rename",
            post(code_rename::rename_handler),
        )
        .route(
            "/api/workspaces/{id}/media",
            get(code_media::list_handler)
                .post(code_media::ingest_handler)
                .delete(code_media::delete_handler)
                .layer(DefaultBodyLimit::max(import_limit_bytes.min(36 * 1024 * 1024))),
        )
        .route("/api/code/file", get(workspaces::get_code_file_handler))
        .route("/api/code/search", get(workspaces::search_code_handler))
        // R3: Workflows, Remote Agents & Scheduled Tasks
        .route(
            "/api/workflows",
            get(taskgraph::list_workflows_handler).post(taskgraph::create_workflow_handler),
        )
        .route(
            "/api/workflows/test-step",
            post(taskgraph::test_workflow_step_handler),
        )
        .route(
            "/api/workflows/bulk-delete",
            post(taskgraph::bulk_delete_workflows_handler),
        )
        // R6: Workflow model providers, DB connections & templates
        .route(
            "/api/workflow-providers",
            get(workflow_providers::list_providers_handler)
                .post(workflow_providers::create_provider_handler),
        )
        .route(
            "/api/workflow-providers/discover",
            post(workflow_providers::discover_models_handler),
        )
        .route(
            "/api/workflow-providers/{id}",
            patch(workflow_providers::patch_provider_handler)
                .delete(workflow_providers::delete_provider_handler),
        )
        .route(
            "/api/workflow-db-connections",
            get(workflow_providers::list_db_connections_handler)
                .post(workflow_providers::create_db_connection_handler),
        )
        .route(
            "/api/workflow-db-connections/test",
            post(workflow_providers::test_db_connection_handler),
        )
        .route(
            "/api/workflow-db-connections/{id}",
            patch(workflow_providers::patch_db_connection_handler)
                .delete(workflow_providers::delete_db_connection_handler),
        )
        .route(
            "/api/workflow-templates",
            get(workflow_providers::list_templates_handler)
                .post(workflow_providers::create_template_handler),
        )
        .route(
            "/api/workflow-templates/{id}",
            delete(workflow_providers::delete_template_handler),
        )
        .route(
            "/api/workflows/{id}",
            get(taskgraph::get_workflow_handler)
                .patch(taskgraph::update_workflow_handler)
                .put(taskgraph::update_workflow_handler)
                .delete(taskgraph::delete_workflow_handler),
        )
        .route(
            "/api/workflows/{id}/run",
            post(taskgraph::run_workflow_handler),
        )
        .route("/api/agents/run", post(taskgraph::run_agent_handler))
        .route("/api/runs", get(taskgraph::list_runs_handler))
        .route("/api/runs/{id}", get(taskgraph::get_run_handler))
        .route("/api/runs/{id}/cancel", post(taskgraph::cancel_run_handler))
        .route(
            "/api/schedules",
            get(taskgraph::list_schedules_handler).post(taskgraph::create_schedule_handler),
        )
        .route(
            "/api/schedules/{id}",
            patch(taskgraph::patch_schedule_handler).delete(taskgraph::delete_schedule_handler),
        )
        .route(
            "/api/schedules/{id}/trigger",
            post(taskgraph::trigger_schedule_handler),
        )
        // R4: Ingestion Connectors & Typed Memory Ingestion
        .route(
            "/api/connectors",
            get(connectors::list_connectors_handler).post(connectors::create_connector_handler),
        )
        .route(
            "/api/connectors/{id}",
            patch(connectors::patch_connector_handler).delete(connectors::delete_connector_handler),
        )
        .route("/api/connectors/{id}/history", post(connectors::history::control))
        .route(
            "/api/connectors/{id}/sync",
            post(connectors::sync_connector_handler),
        )
        .route(
            "/api/connectors/{id}/runs",
            get(connectors::list_connector_runs_handler),
        )
        .route(
            "/api/connectors/m365/oauth/start",
            post(connectors::m365_oauth_start_handler),
        )
        .route(
            "/api/connectors/m365/oauth/callback",
            get(connectors::m365_oauth_callback_handler),
        )
        .route(
            "/api/connectors/m365/device/start",
            post(connectors::m365_device_start_handler),
        )
        .route(
            "/api/connectors/m365/device/poll",
            post(connectors::m365_device_poll_handler),
        )
        .route(
            "/api/connectors/gmail/oauth/start",
            post(connectors::gmail_oauth_start_handler),
        )
        .route(
            "/api/connectors/gmail/oauth/callback",
            get(connectors::gmail_oauth_callback_handler),
        )
        .route(
            "/api/connectors/gmail/oauth/exchange",
            post(connectors::gmail_oauth_exchange_handler),
        )
        .route(
            "/api/connectors/plaud/oauth/start",
            post(connectors::plaud_oauth_start_handler),
        )
        .route(
            "/api/connectors/plaud/oauth/callback",
            get(connectors::plaud_oauth_callback_handler),
        )
        .route(
            "/api/connectors/plaud/oauth/exchange",
            post(connectors::plaud_oauth_exchange_handler),
        )
        // Export + Large-Body Import/Restore/Push/Ingest
        .route("/api/export", get(import_export::export_handler))
        .merge(import_routes)
        // Setup Hub configs
        .route("/api/setup/configs", get(api::setup_configs_handler))
        .layer(cors)
        .layer(trace_layer)
        .with_state(state.clone());

    let static_path = Path::new(&config.static_dir);
    if static_path.exists() {
        let index_file = static_path.join("index.html");
        tracing::info!(static_dir = %config.static_dir, "Serving static frontend SPA");
        let serve_dir = ServeDir::new(static_path).fallback(ServeFile::new(index_file));
        app = app.fallback_service(serve_dir);
    } else {
        tracing::info!(
            static_dir = %config.static_dir,
            "STATIC_DIR not found; running API/MCP server only"
        );
    }

    let addr = SocketAddr::from(([0, 0, 0, 0], config.port));
    tracing::info!(%addr, "brain-server listening");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("Shutdown signal received, draining connections...");
}
