//! Pace read-only Plaud MCP history imports across jobs for the same origin.
//! Reserve a slot synchronously and always recheck after sleeping. A later
//! provider cooldown overrides outstanding waits, even on another connector.
use super::{strip_plaud_untrusted_wrapper, Value};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio::time::Instant;

fn delay(ms: u64) -> Duration {
    // The mock HTTP tests use the real retry loop at 1000x speed.
    if cfg!(test) {
        Duration::from_micros(ms)
    } else {
        Duration::from_millis(ms)
    }
}

struct Gate {
    next: Instant,
    slow_until: Instant,
}

impl Gate {
    fn reserve(&mut self, now: Instant) -> Option<Instant> {
        if now < self.next {
            return Some(self.next);
        }
        self.next = now + delay(if now < self.slow_until { 8_000 } else { 2_500 });
        None
    }

    fn throttle(&mut self, now: Instant, secs: u64) {
        self.next = self.next.max(now + delay(secs * 1000));
        self.slow_until = self.next + delay(300_000);
    }
}

static GATES: LazyLock<Mutex<HashMap<String, Gate>>> = LazyLock::new(Default::default);
pub(super) struct Pace {
    origin: String,
    deadline: Instant,
}

impl Pace {
    pub fn new(url: &str) -> Self {
        let origin = reqwest::Url::parse(url)
            .map(|u| u.origin().ascii_serialization())
            .unwrap_or_default();
        Self {
            origin,
            deadline: Instant::now() + delay(300_000),
        }
    }

    fn with_gate<T>(&self, f: impl FnOnce(&mut Gate, Instant) -> T) -> T {
        let mut gates = GATES.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        gates.retain(|_, gate| gate.next > now || gate.slow_until > now);
        f(
            gates.entry(self.origin.clone()).or_insert(Gate {
                next: now,
                slow_until: now,
            }),
            now,
        )
    }

    pub async fn acquire(&self) -> Result<(), u64> {
        while let Some(next) = self.with_gate(|gate, now| gate.reserve(now)) {
            if next > self.deadline {
                let remaining = next.saturating_duration_since(Instant::now());
                return Err(remaining.as_nanos().div_ceil(delay(1000).as_nanos()).max(1) as u64);
            }
            tokio::time::sleep_until(next).await;
        }
        Ok(())
    }

    pub fn throttle(&self, retries: usize, hint: u64) -> u64 {
        let secs = hint.clamp([30, 60, 120, 120][retries.min(3)], 86400);
        self.with_gate(|gate, now| gate.throttle(now, secs));
        secs
    }
}

fn seconds(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse().ok())
}

fn hint(value: &Value) -> u64 {
    [
        "retry_after",
        "retryAfter",
        "retry_after_seconds",
        "retryAfterSeconds",
    ]
    .iter()
    .filter_map(|key| seconds(&value[*key]))
    .max()
    .unwrap_or(0)
    .max(
        seconds(&value["retry_after_ms"])
            .or_else(|| seconds(&value["retryAfterMs"]))
            .unwrap_or(0)
            .div_ceil(1000),
    )
}

fn limited(err: &Value) -> Option<u64> {
    let message = err["message"]
        .as_str()
        .or_else(|| err.as_str())
        .unwrap_or("");
    let code = err["code"].as_str().unwrap_or("");
    let label = format!("{code} {message}")
        .to_ascii_lowercase()
        .replace(['_', '-'], " ");
    if seconds(&err["code"]) == Some(429)
        || seconds(&err["status"]) == Some(429)
        || [
            "429",
            "rate limit",
            "ratelimit",
            "too many requests",
            "throttl",
            "resource exhausted",
        ]
        .iter()
        .any(|s| label.contains(s))
    {
        let text_hint = ["retry after ", "try again in ", "retry in "]
            .iter()
            .filter_map(|key| {
                label
                    .split_once(key)?
                    .1
                    .trim_start_matches([':', ' '])
                    .split(|c: char| !c.is_ascii_digit())
                    .next()?
                    .parse::<u64>()
                    .ok()
            })
            .max()
            .unwrap_or(0);
        Some(
            hint(err)
                .max(hint(&err["data"]))
                .max(hint(&err["details"]))
                .max(text_hint),
        )
    } else {
        None
    }
}

// Only error envelopes carry retry instructions. Never interpret a recording's
// text or summary as a rate-limit response.
pub(super) fn retry_delay(rpc: &Value) -> Option<u64> {
    if let Some(err) = rpc.get("error").filter(|e| !e.is_null()) {
        return limited(err);
    }
    let result = rpc.get("result").unwrap_or(rpc);
    let sc = &result["structuredContent"];
    if let Some(delay) = limited(&sc["error"]) {
        return Some(delay.max(hint(sc)));
    }
    if result["isError"] != true {
        return None;
    }
    if let Some(delay) = limited(sc) {
        return Some(delay);
    }
    result["content"].as_array()?.iter().find_map(|part| {
        let cleaned = strip_plaud_untrusted_wrapper(part["text"].as_str()?);
        let parsed = serde_json::from_str::<Value>(&cleaned).unwrap_or(Value::String(cleaned));
        limited(parsed.get("error").unwrap_or(&parsed)).map(|s| s.max(hint(&parsed)))
    })
}

pub(super) fn missing_content(tool: &str, code: &str, msg: &str) -> bool {
    if !matches!(
        tool,
        "get_recording"
            | "read_content"
            | "get_recording_transcript"
            | "get_note"
            | "get_transcript"
    ) {
        return false;
    }
    matches!(
        code.to_ascii_uppercase().as_str(),
        "CONTENT_NOT_FOUND" | "NO_CONTENT" | "EMPTY_CONTENT" | "CONTENT_UNAVAILABLE"
    ) || [
        "missing field content",
        "missing content field",
        "returned no content",
        "no content available",
    ]
    .iter()
    .any(|s| {
        msg.to_ascii_lowercase()
            .replace(['\u{60}', '\'', '"'], "")
            .contains(s)
    })
}

#[cfg(test)]
mod tests {
    use super::super::{fetch_plaud_v2_recordings, history::Page, page_source};
    use super::*;
    use axum::{http::StatusCode, routing::post, Json, Router};
    use serde_json::json;
    use std::sync::Arc;

    #[test]
    fn plaud_pace_and_backoff_share_an_origin_but_never_a_token() {
        let first = Pace::new("https://user:secret@example.org/mcp?token=private");
        let other = Pace::new("https://example.org/other");
        assert_eq!(first.origin, "https://example.org");
        assert_eq!(first.origin, other.origin);
        let now = Instant::now();
        let mut gate = Gate {
            next: now,
            slow_until: now,
        };
        assert!(gate.reserve(now).is_none());
        assert_eq!(gate.reserve(now), Some(now + delay(2500)));
        gate.throttle(now, 47);
        assert_eq!(gate.reserve(now + delay(2500)), Some(now + delay(47000)));
        assert!(gate.reserve(now + delay(47000)).is_none());
        assert_eq!(gate.reserve(now + delay(47000)), Some(now + delay(55000)));
        assert!(gate.reserve(now + delay(347000)).is_none());
        assert_eq!(gate.reserve(now + delay(347000)), Some(now + delay(349500)));
    }

    #[test]
    fn plaud_limits_only_in_error_envelopes() {
        assert_eq!(
            retry_delay(&json!({"error":{"code":429,"data":{"retryAfter": "199"}}})),
            Some(199)
        );
        assert_eq!(
            retry_delay(
                &json!({"result":{"structuredContent":{"error":{"code":"TOO_MANY_REQUESTS","retryAfterMs":4001}}}})
            ),
            Some(5)
        );
        assert_eq!(
            retry_delay(
                &json!({"result":{"isError":true,"content":[{"text":"Rate limit exceeded. Try again in 83 seconds."}]}})
            ),
            Some(83)
        );
        assert_eq!(
            retry_delay(
                &json!({"result":{"isError":true,"content":[{"text":"{\"error\":{\"code\":\"RATE_LIMITED\",\"retry_after\":91}}"}]}})
            ),
            Some(91)
        );
        assert_eq!(
            retry_delay(
                &json!({"result":{"content":[{"text":"Rate limit exceeded. Try again in 83 seconds."}]}})
            ),
            None
        );
        assert_eq!(
            retry_delay(&json!({"result":{"structuredContent":{"summary":"HTTP 429"}}})),
            None
        );
        assert!(!missing_content("list_recordings", "CONTENT_NOT_FOUND", ""));
        assert!(!missing_content(
            "read_content",
            "UNAUTHORIZED",
            "Forbidden"
        ));
    }

    #[tokio::test]
    async fn plaud_retries_only_the_throttled_read_in_place_and_keeps_summary() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = calls.clone();
        let app = Router::new().route("/", post(move |Json(rpc): Json<Value>| {
            let seen = seen.clone();
            async move {
                let n = {
                    let mut rows = seen.lock().unwrap();
                    rows.push(rpc);
                    rows.len()
                };
                let result = match n {
                    1 => json!({"structuredContent":{"recordings":[{"file_id":"A"}]}}),
                    2 => json!({"structuredContent":{"summary":"Ready","contents":[{"content_id":"t","content_type":"TRANSCRIPT"}]}}),
                    3 => return (StatusCode::TOO_MANY_REQUESTS,[("Retry-After","42")],Json(json!({}))),
                    4 => json!({"isError":true,"structuredContent":{"error":{"code":"RATE_LIMITED","retry_after":63}}}),
                    _ => json!({"isError":true,"content":[{"text":"missing field 'content'"}]}),
                };
                (StatusCode::OK,[("Retry-After","0")],Json(json!({"result":result})))
            }
        }));
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", socket.local_addr().unwrap());
        let handle = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
        let mut page = Page {
            batch_size: 10,
            ..Page::default()
        };
        let mut id = 1;
        let rows = fetch_plaud_v2_recordings(
            &reqwest::Client::new(),
            &url,
            None,
            &mut None,
            &mut id,
            &Default::default(),
            50,
            Some(&mut page),
        )
        .await
        .unwrap();
        handle.abort();
        assert_eq!(page.retry_secs, 0);
        assert_eq!(page.scanned, 1);
        let rows = page_source::ready(&mut page, rows);
        assert_eq!(rows[0]["summary"], "Ready");
        assert_eq!(page.deferred, 0);
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 5);
        assert_eq!(calls[2]["params"]["name"], "read_content");
        assert_eq!(calls[2], calls[3]);
        assert_eq!(calls[3], calls[4]);
    }
}
