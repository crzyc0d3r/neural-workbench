//! Durable provider listing cursors. A provider can return more than the requested
//! batch, so retain a position *within* its page as well as the opaque cursor.
//! Only stable identifiers are hashed. No transcripts or resource bodies are saved.
//! None of these sources promises a change feed, so a later incremental job starts
//! at the beginning and relies on the normal store's external-ID deduplication.
use super::*;

pub(super) fn empty() -> IngestResponse {
    IngestResponse {
        items_processed: 0,
        memories_created: 0,
        memories_skipped: 0,
        nodes_created: 0,
        edges_created: 0,
        memory_ids: Vec::new(),
    }
}

pub(super) fn date(value: &Value) -> Option<NaiveDate> {
    if let Some(s) = value.as_str().map(str::trim) {
        if let Ok(time) = DateTime::parse_from_rfc3339(s) {
            return Some(time.with_timezone(&Utc).date_naive());
        }
        if let Ok(date) = s.get(..10).unwrap_or(s).parse::<NaiveDate>() {
            return Some(date);
        }
    }
    epoch(value, false)
}

fn epoch(value: &Value, millis: bool) -> Option<NaiveDate> {
    let n = value
        .as_i64()
        .or_else(|| value.as_str()?.parse::<i64>().ok())?;
    if millis || n.unsigned_abs() >= 100_000_000_000 {
        DateTime::<Utc>::from_timestamp_millis(n)
    } else {
        DateTime::<Utc>::from_timestamp(n, 0)
    }
    .map(|t| t.date_naive())
}

pub(super) fn recording_date(row: &Value) -> Option<NaiveDate> {
    [
        "recorded_at",
        "start_at",
        "start_at_ms",
        "created_at",
        "created_at_ms",
        "date",
    ]
    .iter()
    .find_map(|&k| {
        if k.ends_with("_ms") {
            epoch(&row[k], true)
        } else {
            date(&row[k])
        }
    })
}

pub(super) fn resource_date(row: &Value) -> Option<NaiveDate> {
    [&row["annotations"], row, &row["metadata"], &row["_meta"]]
        .iter()
        .find_map(|item| {
            [
                "lastModified",
                "last_modified",
                "updatedAt",
                "modifiedAt",
                "createdAt",
                "updated_at",
                "modified_at",
                "created_at",
                "date",
            ]
            .iter()
            .find_map(|&k| date(&item[k]))
        })
}

pub(super) fn ready(page: &mut history::Page, recordings: Vec<Value>) -> Vec<Value> {
    recordings
        .into_iter()
        .filter(|recording| {
            if !page.matches_date(recording_date(recording)) {
                return false;
            }
            if normalize_plaud_recording(recording).is_err() {
                page.deferred += 1;
                return false;
            }
            true
        })
        .collect()
}

pub(super) fn cursor(value: &Value) -> Option<&str> {
    [
        &value["next_cursor"],
        &value["nextCursor"],
        &value["next"]["cursor"],
    ]
    .iter()
    .find_map(|v| v.as_str().filter(|s| !s.trim().is_empty()))
}

pub(super) fn has_more(value: &Value) -> Option<bool> {
    value["has_more"]
        .as_bool()
        .or_else(|| value["hasMore"].as_bool())
        .or_else(|| value["complete"].as_bool().map(|complete| !complete))
}

fn total(value: &Value) -> Option<usize> {
    ["total", "total_count", "totalCount"]
        .iter()
        .find_map(|&k| value[k].as_u64().and_then(|v| usize::try_from(v).ok()))
}

pub(super) fn list_rows(response: &Value) -> AppResult<&[Value]> {
    response
        .as_array()
        .or_else(|| {
            ["recordings", "files", "items", "data"]
                .iter()
                .find_map(|&k| response[k].as_array())
        })
        .map(Vec::as_slice)
        .ok_or_else(|| AppError::BadGateway("Plaud returned an invalid recording list.".into()))
}

// Hold the wire page size steady when a max-items cap shrinks the last batch.
pub(super) fn limit(page: &history::Page, minimum: usize) -> usize {
    page.cursor["limit"]
        .as_u64()
        .map_or(page.batch_size, |v| v as usize)
        .clamp(minimum, 50)
}

pub(super) fn number(page: &history::Page) -> usize {
    page.cursor["page"].as_u64().unwrap_or(1) as usize
}

pub(super) fn token(page: &history::Page) -> Option<&str> {
    page.cursor["token"].as_str()
}

fn changed() -> AppError {
    AppError::Conflict("Provider listing changed during sync. Restart the history job.".into())
}

fn invalid() -> AppError {
    AppError::BadGateway("Provider pagination did not advance. Check the source and resume.".into())
}

fn signature(rows: &[Value]) -> String {
    let mut hash = Sha256::new();
    for row in rows {
        let id = ["uri", "file_id", "recording_id", "id", "external_id"]
            .iter()
            .find_map(|&k| row[k].as_str())
            .map(str::as_bytes);
        let fallback;
        let bytes = match id {
            Some(bytes) => bytes,
            None => {
                fallback = row.to_string();
                fallback.as_bytes()
            }
        };
        hash.update(bytes.len().to_be_bytes());
        hash.update(bytes);
    }
    hex::encode(hash.finalize())
}

// Only advance to the next remote page when the last row of this one was
// consumed. A resumption within a page must see the same ordered identities.
pub(super) fn window(
    page: &mut history::Page,
    source: &str,
    rows: &[Value],
    response: &Value,
    page_size: Option<usize>,
) -> AppResult<Vec<Value>> {
    if !page.cursor.is_null() && page.cursor["source"] != source {
        return Err(changed());
    }
    let offset = page.cursor["offset"].as_u64().unwrap_or(0) as usize;
    let base = page.cursor["base"].as_u64().unwrap_or(0) as usize;
    let signature = signature(rows);
    if offset > rows.len() || (offset > 0 && page.cursor["signature"] != signature) {
        return Err(changed());
    }
    let n = number(page);
    let limit = limit(page, if source == "plaud_legacy" { 10 } else { 1 });
    let next = cursor(response);
    let end = (offset + page.batch_size).min(rows.len());
    let count = total(response);
    page.available = count.or(page.available);
    let more = has_more(response);
    let next_page = if let Some(size) = page_size {
        more.unwrap_or_else(|| {
            count
                .map(|c| base + rows.len() < c)
                .unwrap_or(rows.len() >= size)
        })
    } else {
        if next.is_none() && (more == Some(true) || count.is_some_and(|c| base + rows.len() < c)) {
            return Err(invalid());
        }
        next.is_some()
    };
    if !rows.is_empty() && page.cursor["previous"] == signature {
        return Err(invalid());
    }
    if !next_page {
        page.available.get_or_insert(base + rows.len());
    }
    if end < rows.len() {
        page.next = Some(json!({"source":source,"limit":limit,"base":base,"page":n,
            "token":token(page),"offset":end,"signature":signature,
            "previous":page.cursor["previous"],"anchor":page.cursor["anchor"],"last":page.cursor["last"]}));
    } else if next_page {
        if page_size.is_some() && rows.is_empty() {
            return Err(invalid());
        }
        // One checkpoint at powers of two catches cursor cycles of arbitrary
        // length without storing every upstream token in the job.
        let anchor = if n.is_power_of_two() {
            token(page)
        } else {
            page.cursor["anchor"].as_str()
        };
        if page_size.is_none()
            && (next == token(page) || next == page.cursor["last"].as_str() || next == anchor)
        {
            return Err(invalid());
        }
        page.next = Some(
            json!({"source":source,"limit":limit,"base":base+rows.len(),"page":n+1,
            "token":next,"last":token(page),"anchor":anchor,"previous":signature}),
        );
    } else {
        page.next = None;
    }
    page.scanned = end - offset;
    Ok(rows[offset..end].to_vec())
}

pub(super) fn inline(page: &mut history::Page, rows: &[Value]) -> AppResult<Vec<Value>> {
    let start = page.cursor["offset"].as_u64().unwrap_or(0) as usize;
    if start > rows.len() {
        return Err(changed());
    }
    let end = (start + page.batch_size).min(rows.len());
    page.available = Some(rows.len());
    page.scanned = end - start;
    page.next = (end < rows.len()).then(|| json!({"offset":end}));
    Ok(ready(page, rows[start..end].to_vec()))
}

#[cfg(test)]
mod tests {
    use super::history::Page;
    use super::*;
    use axum::{routing::post, Router};
    use std::sync::{Arc, Mutex};

    fn page(batch: usize, cursor: Value) -> Page {
        Page {
            batch_size: batch,
            cursor,
            ..Page::default()
        }
    }

    #[test]
    fn plaud_empty_details_are_deferred_and_transport_errors_retry() {
        assert!(plaud_result("get_recording", None, true).unwrap().is_null());
        assert!(plaud_result("list_recordings", None, true).is_err());
        let error =
            |code: &str| Some(json!({"isError":true,"structuredContent":{"error":{"code":code}}}));
        assert!(
            plaud_result("get_transcript", error("TRANSCRIPT_NOT_READY"), true)
                .unwrap()
                .is_null()
        );
        assert!(plaud_result("read_content", error("RATE_LIMITED"), true).is_err());
    }

    #[test]
    fn plaud_uses_raw_window_and_retains_unready_for_future_rescans() {
        let rows = vec![
            json!({"id":"old","start_at_ms":1703980800000_i64,"summary":"old"}),
            json!({"id":"pending","created_at":"2024-01-01"}),
            json!({"id":"ok","start_at":"2023-12-31T23:00:00-03:00","transcript":"arrived"}),
            json!({"id":"undated","summary":"unknown"}),
        ];
        let day = Some("2024-01-01".parse::<NaiveDate>().unwrap());
        let mut p = Page {
            since: day,
            until: day,
            ..page(2, Value::Null)
        };
        assert!(inline(&mut p, &rows).unwrap().is_empty());
        assert_eq!((p.scanned, p.deferred, p.available), (2, 1, Some(4)));
        let mut p = Page {
            since: day,
            until: day,
            ..page(2, p.next.unwrap())
        };
        assert_eq!(inline(&mut p, &rows).unwrap(), [rows[2].clone()]);
        assert_eq!(p.scanned, 2);
        assert!(p.next.is_none());
    }

    #[test]
    fn portal_continues_beyond_ten_pages_and_rejects_changed_lists() {
        let mut p = page(15, Value::Null);
        for n in 1..=11 {
            assert_eq!(number(&p), n);
            let rows: Vec<_> = (0..15).map(|i| json!({"id": format!("{n}-{i}")})).collect();
            let size = limit(&p, 10);
            let batch = window(&mut p, "plaud_legacy", &rows, &json!({}), Some(size)).unwrap();
            assert_eq!(batch.len(), p.batch_size);
            p = page(if n == 10 { 1 } else { 15 }, p.next.unwrap());
            assert_eq!(limit(&p, 10), 15);
        }
        assert!(matches!(
            window(
                &mut p,
                "plaud_legacy",
                &[json!({"id":"changed"})],
                &json!({}),
                Some(15)
            ),
            Err(AppError::Conflict(_))
        ));
    }

    #[test]
    fn rejects_broken_cursor_chains() {
        let mut p = page(10, Value::Null);
        window(&mut p, "mcp", &[], &json!({"nextCursor":"A"}), None).unwrap();
        let mut next = page(10, p.next.unwrap());
        assert!(window(&mut next, "mcp", &[], &json!({"nextCursor":"A"}), None).is_err());
        assert!(window(&mut next, "mcp", &[], &json!({"has_more":true}), None).is_err());
    }

    #[test]
    fn catches_long_provider_cursor_cycles() {
        let mut p = page(1, Value::Null);
        for c in ["a", "b", "c", "a", "b", "c", "a", "b", "c", "a"] {
            if window(&mut p, "mcp", &[], &json!({"nextCursor":c}), None).is_err() {
                return;
            }
            p = page(1, p.next.unwrap());
        }
        panic!("A three-cursor loop escaped detection");
    }

    #[tokio::test]
    async fn mcp_reads_overflow_then_opaque_cursor_without_dispatching_a_tool() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let calls_clone = calls.clone();
        let server = Router::new().route(
            "/",
            post(move |Json(rpc): Json<Value>| {
                let log = calls_clone.clone();
                async move {
                    let method = rpc["method"].as_str().unwrap();
                    log.lock().unwrap().push(method.to_owned());
                    let payload = match method {
                        "resources/list" if rpc["params"]["cursor"] == "opaque" => json!({
                            "resources":[{"uri":"three","metadata":{"date":"2024-01-01"}}]
                        }),
                        "resources/list" => json!({
                            "resources":[
                                {"uri":"one","annotations":{"lastModified":"2024-01-01T01:00:00Z"}},
                                {"uri":"two","annotations":{"lastModified":"2023-12-30T01:00:00Z"}},
                                {"uri":"undated"}
                            ],
                            "nextCursor":"opaque"
                        }),
                        "resources/read" => json!({"contents":[{"text":rpc["params"]["uri"]}]}),
                        _ => json!({}),
                    };
                    Json(json!({"jsonrpc":"2.0","id":rpc["id"],"result":payload}))
                }
            }),
        );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", socket.local_addr().unwrap());
        let handle = tokio::spawn(async move { axum::serve(socket, server).await.unwrap() });
        let mut cursor = Value::Null;
        let mut ids = vec![];
        for n in [2, 1, 1] {
            let mut p = Page {
                since: Some("2024-01-01".parse().unwrap()),
                ..page(2, cursor)
            };
            let rows = fetch_mcp_items_page(
                &url,
                None,
                "demo",
                Some("write_tool"),
                None,
                1,
                false,
                Some(&mut p),
            )
            .await
            .unwrap();
            for row in rows {
                ids.push(row["uri"].as_str().unwrap().to_string());
            }
            assert_eq!(p.scanned, n);
            cursor = p.next.unwrap_or_default();
        }
        handle.abort();
        assert!(cursor.is_null());
        assert_eq!(ids, ["one", "three"]);
        let calls = calls.lock().unwrap();
        assert!(!calls.iter().any(|c| c == "tools/call"));
        assert_eq!(calls.iter().filter(|c| *c == "resources/read").count(), 2);
    }

    #[tokio::test]
    async fn plaud_retries_incomplete_content_instead_of_importing_partial_text() {
        let app = Router::new().route(
            "/",
            post(|Json(rpc): Json<Value>| async move {
                let args = &rpc["params"]["arguments"];
                if args["cursor"] == "tail" {
                    return (
                        StatusCode::TOO_MANY_REQUESTS,
                        [("Retry-After", "71")],
                        Json(json!({})),
                    );
                }
                let data = match rpc["params"]["name"].as_str().unwrap_or("") {
                    "list_recordings" => {
                        json!({"recordings":[{"file_id":"A"}],"next_cursor":"next"})
                    }
                    "get_recording" => {
                        json!({"contents":[{"content_id":"t","content_type":"TRANSCRIPT"}]})
                    }
                    "read_content" => {
                        json!({"text":"partial","complete":false,"next_cursor":"tail"})
                    }
                    _ => json!({}),
                };
                (
                    StatusCode::OK,
                    [("Retry-After", "0")],
                    Json(json!({"result":{"structuredContent":data}})),
                )
            }),
        );
        let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", socket.local_addr().unwrap());
        let handle = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
        let mut p = page(2, Value::Null);
        let mut rpc_id = 1;
        let result = fetch_plaud_v2_recordings(
            &reqwest::Client::new(),
            &url,
            None,
            &mut None,
            &mut rpc_id,
            &HashSet::new(),
            50,
            Some(&mut p),
        )
        .await;
        handle.abort();
        assert!(result.is_err());
        assert_eq!(p.retry_secs, 71);
        assert!(p.cursor.is_null());
    }
}
