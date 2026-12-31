mod api;
mod auth;
mod config;
mod core;
mod db;
mod embeddings;
mod error;
mod import_export;
mod mcp;
mod models;
mod oauth;
mod worker;
mod ws;

use axum::{
    extract::DefaultBodyLimit,
    http::{header, HeaderValue, Method, Request},
    routing::{delete, get, patch, post},
    Router,
};
use sqlx::PgPool;
use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::Notify;
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    services::{ServeDir, ServeFile},
    trace::TraceLayer,
};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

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
    pub ws_tickets: WsTicketStore,
}

fn build_cors_layer(config: &Config) -> CorsLayer {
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

    let allowed: Vec<HeaderValue> = origin_strings
        .into_iter()
        .filter_map(|o| HeaderValue::from_str(&o).ok())
        .collect();

    CorsLayer::new()
        .allow_origin(AllowOrigin::list(allowed))
        .allow_methods([
            Method::GET,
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
            header::HeaderName::from_static("mcp-session-id"),
            header::HeaderName::from_static("mcp-protocol-version"),
        ])
        .expose_headers([header::HeaderName::from_static("mcp-session-id")])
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
        ws_tickets: WsTicketStore::default(),
        config: config.clone(),
    });

    state.embeddings.probe_startup_device().await;
    worker::spawn_background_worker(state.clone());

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
        .layer(DefaultBodyLimit::max(import_limit_bytes));

    let mut app = Router::new()
        // MCP Streamable HTTP
        .route(
            "/mcp",
            post(mcp::mcp_post).get(mcp::mcp_get).delete(mcp::mcp_delete),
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
        // Health & Auth
        .route("/api/health", get(api::health_handler))
        .route("/api/status", get(api::status_handler))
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
        // Export + Large-Body Import/Restore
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
