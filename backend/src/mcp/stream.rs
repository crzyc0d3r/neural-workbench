//! Optional Streamable HTTP listener. Brain advertises no subscriptions or
//! server notifications. SSE comments keep the transport alive without sending
//! JSON-RPC responses, activity events, or any data from other sessions.
use super::session_id;
use crate::{
    auth::{require_mcp_auth, sha256_hex},
    error::AppError,
    operations::RpcOutcome,
    AppState,
};
use axum::{
    extract::State,
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    Json,
};
use futures_util::{stream, StreamExt};
use serde_json::json;
use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::oneshot;
use uuid::Uuid;

const MAX_STREAMS: usize = 512;

struct Listener {
    session: Option<String>,
    // Removing the listener drops this sender, ending the HTTP response.
    _close: oneshot::Sender<()>,
}

#[derive(Default, Clone)]
pub struct Streams(Arc<Mutex<HashMap<Uuid, Listener>>>);

struct Lease {
    streams: Streams,
    id: Uuid,
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.streams
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id);
    }
}

impl Streams {
    pub(super) fn close(&self, session: &str) {
        let key = sha256_hex(session);
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|_, listener| listener.session.as_ref() != Some(&key));
    }

    fn open(&self, session: Option<&str>) -> Response {
        let id = Uuid::new_v4();
        let (close, closed) = oneshot::channel();
        {
            let mut listeners = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if listeners.len() >= MAX_STREAMS {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    [(header::RETRY_AFTER, "15")],
                    Json(json!({"error":"MCP stream capacity reached"})),
                )
                    .into_response();
            }
            listeners.insert(
                id,
                Listener {
                    session: session.map(sha256_hex),
                    _close: close,
                },
            );
        }

        // The body owns the lease. Even a disconnect before the first poll
        // frees the slot. No per-stream task, event bus or database connection.
        let lease = Lease {
            streams: self.clone(),
            id,
        };
        let events =
            stream::once(async { Ok::<_, Infallible>(Event::default().comment("connected")) })
                .chain(stream::pending())
                .take_until(async move {
                    let _ = closed.await;
                    drop(lease);
                });
        let mut response = Sse::new(events)
            .keep_alive(
                KeepAlive::new()
                    .interval(Duration::from_secs(15))
                    .text("keep-alive"),
            )
            .into_response();
        response
            .headers_mut()
            .insert("x-accel-buffering", HeaderValue::from_static("no"));
        response
    }
}

// Only explicit SSE requests should open a long-lived socket. In particular,
// ordinary browsers and curl send */* and should get a finite response.
fn wants_stream(headers: &HeaderMap) -> bool {
    headers
        .get_all(header::ACCEPT)
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|list| list.split(','))
        .any(|item| {
            let mut fields = item.split(';');
            fields
                .next()
                .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/event-stream"))
                && fields
                    .filter_map(|p| p.split_once('='))
                    .all(|(key, value)| {
                        !key.trim().eq_ignore_ascii_case("q")
                            || value.trim().parse::<f32>().is_ok_and(|q| q > 0. && q <= 1.)
                    })
        })
}

pub async fn mcp_get(
    State(state): State<Arc<AppState>>,
    method: Method,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    if let Some(origin) = headers.get(header::ORIGIN) {
        if headers.get_all(header::ORIGIN).iter().count() != 1
            || !crate::allowed_origins(&state.config).contains(origin)
        {
            return Err(AppError::Forbidden("Untrusted MCP origin".into()));
        }
    }
    require_mcp_auth(&state, &headers).await?;
    let session = session_id(&headers);
    let (operation, mut response) = if method == Method::GET && wants_stream(&headers) {
        ("stream/open", state.mcp_streams.open(session))
    } else {
        ("endpoint/info", Json(json!({
            "transport": "Streamable HTTP",
            "usage": "POST /mcp for JSON-RPC requests. GET /mcp with Accept: text/event-stream for an SSE listener."
        })).into_response())
    };
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store, no-transform"),
    );
    response
        .headers_mut()
        .append(header::VARY, HeaderValue::from_static("Accept"));
    let failed = !response.status().is_success();
    response.extensions_mut().insert(RpcOutcome {
        operation,
        failed,
        client: session.and_then(|s| state.monitor.client(s, None)),
    });
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_positive_explicit_sse_accepts_stream() {
        let mut headers = HeaderMap::new();
        assert!(!wants_stream(&headers));
        for value in [
            "*/*",
            "text/event-streaming",
            "application/json, text/event-stream;q=0.0",
            "text/event-stream;q=bad",
        ] {
            headers.append(header::ACCEPT, HeaderValue::from_static(value));
            assert!(!wants_stream(&headers));
        }
        headers.append(
            header::ACCEPT,
            HeaderValue::from_static("application/json, TEXT/Event-Stream; Q=0.4"),
        );
        assert!(wants_stream(&headers));
    }

    #[tokio::test]
    async fn stream_limit_is_released_even_if_body_is_never_polled() {
        let streams = Streams::default();
        let mut held: Vec<_> = (0..MAX_STREAMS).map(|_| streams.open(None)).collect();
        assert!(held.iter().all(|r| r.status() == StatusCode::OK));
        assert_eq!(streams.open(None).status(), StatusCode::SERVICE_UNAVAILABLE);
        held.pop();
        assert_eq!(streams.open(None).status(), StatusCode::OK);
        drop(held);
        assert!(streams.0.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn delete_releases_all_matching_listeners_only() {
        let streams = Streams::default();
        let held = [Some("a"), Some("a"), Some("b"), None].map(|s| streams.open(s));
        streams.close("a");
        streams.close("a");
        assert_eq!(streams.0.lock().unwrap().len(), 2);
        streams.close("b");
        assert_eq!(streams.0.lock().unwrap().len(), 1);
        drop(held);
        assert!(streams.0.lock().unwrap().is_empty());
    }
}
