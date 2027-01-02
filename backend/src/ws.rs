use axum::{
    extract::{
        ws::{Message, WebSocket},
        Query, State, WebSocketUpgrade,
    },
    http::HeaderMap,
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::Value;
use sqlx::PgPool;
use std::sync::Arc;
use tokio::sync::broadcast;

use crate::{
    auth::{extract_bearer_token, verify_token},
    config::AuthMode,
    error::AppError,
    models::ActivityEvent,
    AppState,
};

#[derive(Clone)]
pub struct WsHub {
    tx: broadcast::Sender<ActivityEvent>,
}

impl WsHub {
    pub fn new(capacity: usize) -> Self {
        let (tx, _) = broadcast::channel(capacity);
        Self { tx }
    }

    pub fn broadcast(&self, event: ActivityEvent) {
        let _ = self.tx.send(event);
    }

    pub fn listeners(&self) -> usize {
        self.tx.receiver_count()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<ActivityEvent> {
        self.tx.subscribe()
    }
}

pub async fn record_and_broadcast(
    pool: &PgPool,
    ws: &WsHub,
    event_type: &str,
    agent: &str,
    summary: &str,
    payload: Value,
) -> Option<ActivityEvent> {
    let row = sqlx::query_as::<_, ActivityEvent>(
        r#"
        INSERT INTO activity_events (event_type, agent, summary, payload)
        VALUES ($1, $2, $3, $4)
        RETURNING id, event_type, agent, summary, payload, created_at
        "#,
    )
    .bind(event_type)
    .bind(agent)
    .bind(summary)
    .bind(payload)
    .fetch_one(pool)
    .await;

    match row {
        Ok(ev) => {
            ws.broadcast(ev.clone());
            Some(ev)
        }
        Err(e) => {
            tracing::warn!(error = %e, "Failed to insert activity_event");
            None
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct WsQuery {
    pub ticket: Option<String>,
    pub token: Option<String>,
}

pub async fn ws_handler(
    ws_upgrade: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<WsQuery>,
) -> Result<Response, AppError> {
    if state.config.auth_mode == AuthMode::Secured {
        let authed = if let Some(ref ticket) = query.ticket {
            state.ws_tickets.consume(ticket)
        } else if let Some(tok) = extract_bearer_token(&headers).or(query.token) {
            verify_token(&state, &tok).await?
        } else {
            false
        };

        if !authed {
            return Err(AppError::Unauthorized(
                "Valid ticket or Bearer token required for WebSocket".into(),
            ));
        }
    }

    Ok(ws_upgrade.on_upgrade(move |socket| handle_socket(socket, state)))
}

async fn handle_socket(socket: WebSocket, state: Arc<AppState>) {
    let (mut sender, mut receiver) = socket.split();
    let mut rx = state.ws.subscribe();

    let hello = serde_json::json!({
        "type": "connected",
        "event_type": "ws_connected",
        "agent": "system",
        "summary": "Connected to Brain live event stream",
        "payload": {},
        "created_at": chrono::Utc::now(),
    });
    if sender
        .send(Message::Text(hello.to_string().into()))
        .await
        .is_err()
    {
        return;
    }

    let mut send_task = tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(event) => {
                    if let Ok(json_str) = serde_json::to_string(&event) {
                        if sender.send(Message::Text(json_str.into())).await.is_err() {
                            break;
                        }
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = receiver.next().await {
            if matches!(msg, Message::Close(_)) {
                break;
            }
        }
    });

    tokio::select! {
        _ = &mut send_task => {
            recv_task.abort();
        },
        _ = &mut recv_task => {
            send_task.abort();
        },
    }
}
