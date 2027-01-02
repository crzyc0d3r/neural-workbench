//! Gmail's history feed is account-wide. A custom search (or a date window)
//! must walk messages.list instead, since history.list cannot apply a query.
use super::history::Page;
use super::*;

struct Gmail<'a> {
    owner: Option<(&'a AppState, &'a IngestionConnector)>,
    cfg: &'a mut Value,
    client: reqwest::Client,
    refreshed: bool,
}

impl Gmail<'_> {
    async fn refresh(&mut self, page: Option<&mut Page>) -> AppResult<()> {
        let (state, connector) = self
            .owner
            .ok_or_else(|| AppError::BadRequest("Missing Gmail OAuth context.".into()))?;
        refresh_gmail_access_token(
            &self.client,
            self.cfg,
            state.config.google_client_id.as_deref(),
            state.config.google_client_secret.as_deref(),
        )
        .await?;
        if let Some(p) = page {
            p.save_credentials(state, connector, self.cfg).await?;
        }
        self.refreshed = true;
        Ok(())
    }

    // Don't include request URLs, OAuth tokens or response bodies in job errors.
    async fn get(
        &mut self,
        url: url::Url,
        mut page: Option<&mut Page>,
        allow_missing: bool,
    ) -> AppResult<Option<Value>> {
        loop {
            let token = self.cfg["access_token"].as_str().unwrap_or("").trim();
            let response = self
                .client
                .get(url.clone())
                .bearer_auth(token)
                .send()
                .await
                .map_err(|_| AppError::BadGateway("Gmail request failed.".into()))?;
            let status = response.status();
            if status == reqwest::StatusCode::UNAUTHORIZED
                && !self.refreshed
                && has_refresh(self.cfg)
            {
                self.refresh(page.as_deref_mut()).await?;
                continue;
            }
            if status == reqwest::StatusCode::NOT_FOUND && allow_missing {
                return Ok(None);
            }
            if !status.is_success() {
                if let Some(p) = page {
                    p.retry_after(&response);
                }
                return Err(AppError::BadGateway(format!(
                    "Gmail request returned {status}."
                )));
            }
            let payload: Value = response.json().await.map_err(|_| malformed())?;
            if !payload.is_object() || payload.get("error").is_some() {
                return Err(malformed());
            }
            return Ok(Some(payload));
        }
    }
}

fn has_refresh(cfg: &Value) -> bool {
    cfg["refresh_token"]
        .as_str()
        .is_some_and(|t| !t.trim().is_empty())
}

fn malformed() -> AppError {
    AppError::BadGateway("Invalid Gmail mailbox response.".into())
}

fn search_query(
    query: &str,
    since: Option<NaiveDate>,
    until: Option<NaiveDate>,
) -> AppResult<String> {
    if since.is_none() && until.is_none() {
        return Ok(query.to_owned());
    }
    let mut parts = Vec::new();
    if !query.is_empty() {
        parts.push(format!("({query})"));
    }
    // Gmail's YYYY/MM/DD search uses Pacific time. Epoch seconds keep both
    // bounds in UTC, and the local check trims the extra second at midnight.
    if let Some(date) = since {
        let start = date.and_time(chrono::NaiveTime::MIN).and_utc().timestamp();
        if start > 0 {
            parts.push(format!("after:{}", start - 1));
        }
    }
    if let Some(date) = until {
        let end = date
            .succ_opt()
            .ok_or_else(|| AppError::BadRequest("Gmail end date out of range.".into()))?
            .and_time(chrono::NaiveTime::MIN)
            .and_utc()
            .timestamp();
        if end > 0 {
            parts.push(format!("before:{end}"));
        }
    }
    Ok(parts.join(" "))
}

fn nonempty(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.trim().is_empty())
}

fn rows<'a>(value: &'a Value, field: &str) -> AppResult<&'a [Value]> {
    match value.get(field) {
        None => Ok(&[]),
        Some(Value::Array(v)) => Ok(v),
        _ => Err(malformed()),
    }
}

// Gmail repeats messages in both messages[] and the typed collections. Label
// changes can expose old mail (e.g. moved out of spam). Deleted mail is never
// a request to remove previously imported records from Brain.
fn message_ids(payload: &Value, delta: bool) -> AppResult<Vec<&str>> {
    if !delta {
        return rows(payload, "messages")?
            .iter()
            .map(|msg| nonempty(&msg["id"]).ok_or_else(malformed))
            .collect();
    }
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |id| {
        if seen.insert(id) {
            ids.push(id);
        }
    };
    if nonempty(&payload["historyId"]).is_none() {
        return Err(malformed());
    }
    for event in rows(payload, "history")? {
        let mut typed = event.get("messagesDeleted").is_some();
        for field in ["messagesAdded", "labelsAdded", "labelsRemoved"] {
            typed |= event.get(field).is_some();
            for change in rows(event, field)? {
                add(nonempty(&change["message"]["id"]).ok_or_else(malformed)?);
            }
        }
        if !typed {
            for msg in rows(event, "messages")? {
                add(nonempty(&msg["id"]).ok_or_else(malformed)?);
            }
        }
    }
    Ok(ids)
}

fn next_token<'a>(payload: &'a Value, previous: Option<&str>) -> AppResult<Option<&'a str>> {
    if payload["nextPageToken"].is_null() {
        return Ok(None);
    }
    let token = nonempty(&payload["nextPageToken"]).ok_or_else(malformed)?;
    if Some(token) == previous {
        return Err(malformed());
    }
    Ok(Some(token))
}

pub(super) async fn read(
    cfg: &mut Value,
    owner: Option<(&AppState, &IngestionConnector)>,
    mut page: Option<&mut Page>,
) -> AppResult<(Vec<ParsedEmail>, bool)> {
    let api = cfg
        .get("api_base_url")
        .or_else(|| cfg.get("api_base"))
        .and_then(nonempty)
        .unwrap_or(DEFAULT_GMAIL_API_BASE)
        .trim_end_matches('/');
    let base = validate_http_url(&format!("{api}/gmail/v1/users/me/"), "api_base")?;
    if base.query().is_some()
        || base.fragment().is_some()
        || !base.username().is_empty()
        || base.password().is_some()
    {
        return Err(AppError::BadRequest("Invalid Gmail base URL.".into()));
    }
    let query = cfg["query"].as_str().unwrap_or("").trim();
    let scope = sha256_hex_bytes(
        json!([api, cfg["account_email"], query])
            .to_string()
            .as_bytes(),
    );
    let cursor = page
        .as_ref()
        .map(|p| p.cursor.clone())
        .unwrap_or(Value::Null);
    if !cursor.is_null() && cursor["scope"] != scope {
        return Err(AppError::Conflict(
            "Gmail mailbox changed during import. Restart the job.".into(),
        ));
    }
    let since = page.as_ref().and_then(|p| p.since);
    let until = page.as_ref().and_then(|p| p.until);
    let track = page.is_some() && query.is_empty() && since.is_none() && until.is_none();
    let query = search_query(query, since, until)?;
    let batch = page.as_ref().map_or_else(
        || cfg["max_messages"].as_u64().unwrap_or(50).clamp(1, 200) as usize,
        |p| p.batch_size,
    );
    let mut start = if !cursor.is_null() {
        nonempty(&cursor["start"]).map(str::to_owned)
    } else {
        page.as_ref()
            .filter(|p| track && p.mode == "incremental" && p.watermark["scope"] == scope)
            .and_then(|p| nonempty(&p.watermark["historyId"]))
            .map(str::to_owned)
    };
    let mut token = nonempty(&cursor["token"]);
    let mut offset = cursor["offset"].as_u64().unwrap_or(0) as usize;
    let mut request_size = cursor["limit"]
        .as_u64()
        .map(|n| n as usize)
        .unwrap_or(batch);
    let mut anchor = nonempty(&cursor["anchor"]).map(str::to_owned);

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| AppError::Internal("Could not build Gmail client.".into()))?;
    let mut gmail = Gmail {
        owner,
        cfg,
        client,
        refreshed: false,
    };
    if nonempty(&gmail.cfg["access_token"]).is_none()
        || (has_refresh(gmail.cfg) && m365_token_needs_refresh(gmail.cfg))
    {
        gmail.refresh(page.as_deref_mut()).await?;
    }

    let payload = loop {
        // Capture the baseline BEFORE reading the first page to include changes
        // made while a long-running backfill is in progress. Some compatible
        // providers lack profiles/history. They safely rescan every time.
        if track && start.is_none() && token.is_none() && offset == 0 {
            let profile = gmail
                .get(
                    base.join("profile").map_err(|_| malformed())?,
                    page.as_deref_mut(),
                    true,
                )
                .await?;
            anchor = profile
                .as_ref()
                .and_then(|v| nonempty(&v["historyId"]))
                .map(str::to_owned);
        }
        let mut url = base
            .join(if start.is_some() {
                "history"
            } else {
                "messages"
            })
            .map_err(|_| malformed())?;
        url.query_pairs_mut()
            .append_pair("maxResults", &request_size.to_string());
        if let Some(id) = &start {
            url.query_pairs_mut().append_pair("startHistoryId", id);
        } else if !query.is_empty() {
            url.query_pairs_mut().append_pair("q", &query);
        }
        if let Some(token) = token {
            url.query_pairs_mut().append_pair("pageToken", token);
        }
        match gmail.get(url, page.as_deref_mut(), start.is_some()).await? {
            Some(value) => break value,
            None => {
                // Gmail returns 404 when a history checkpoint has aged out.
                // Restart messages.list instead of advancing past missing data.
                start = None;
                token = None;
                offset = 0;
                request_size = batch;
            }
        }
    };
    let delta = start.is_some();
    let ids = message_ids(&payload, delta)?;
    if offset > ids.len() {
        return Err(malformed());
    }
    let end = (offset + batch).min(ids.len());
    if let Some(p) = page.as_deref_mut() {
        p.scanned = end - offset;
        // One history record can contain many messages. Split the response
        // without putting raw messages or large ID lists in the cursor.
        if end < ids.len() {
            p.next = Some(
                json!({"scope":scope,"start":start,"anchor":anchor,"token":token,"offset":end,"limit":request_size}),
            );
        } else if let Some(next) = next_token(&payload, token)? {
            p.next = Some(json!({"scope":scope,"start":start,"anchor":anchor,"token":next}));
        } else if track {
            let watermark = if delta {
                nonempty(&payload["historyId"])
            } else {
                anchor.as_deref()
            };
            p.next_watermark = Some(json!({"scope":scope,"historyId":watermark}));
        }
    }

    let mut parsed = Vec::new();
    for &id in &ids[offset..end] {
        if matches!(id, "." | "..") {
            return Err(malformed());
        }
        let mut url = base.join("messages/").map_err(|_| malformed())?;
        url.path_segments_mut()
            .map_err(|_| malformed())?
            .pop_if_empty()
            .push(id);
        url.query_pairs_mut().append_pair("format", "raw");
        // An expunged message can vanish between list and get.
        let Some(msg) = gmail.get(url, page.as_deref_mut(), true).await? else {
            continue;
        };
        if delta
            && rows(&msg, "labelIds")?
                .iter()
                .any(|label| label == "TRASH" || label == "SPAM")
        {
            continue;
        }
        let raw = nonempty(&msg["raw"]).ok_or_else(malformed)?;
        let email = files::parse_gmail(raw, gmail.cfg)?;
        let date = msg["internalDate"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .and_then(DateTime::<Utc>::from_timestamp_millis)
            .map(|ts| ts.date_naive())
            .or_else(|| email.date_bucket.as_deref().and_then(|s| s.parse().ok()));
        if page.as_ref().is_none_or(|p| p.matches_date(date)) {
            parsed.push(email);
        }
    }
    Ok((parsed, gmail.refreshed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};
    use std::collections::HashMap;

    #[test]
    fn gmail_query_includes_midnight_and_keeps_user_search_grouped() {
        let day = NaiveDate::from_ymd_opt(2024, 1, 1);
        assert_eq!(
            search_query("from:a OR from:b", day, day).unwrap(),
            "(from:a OR from:b) after:1704067199 before:1704153600"
        );
        assert_eq!(search_query("in:inbox", None, None).unwrap(), "in:inbox");
        assert!(next_token(&json!({"nextPageToken":"x"}), Some("x")).is_err());
        assert!(message_ids(&json!({"messages":[{}]}), false).is_err());
        assert!(message_ids(&json!({"history":[]}), true).is_err());
    }

    #[tokio::test]
    async fn gmail_history_replays_expired_tokens_and_splits_changes_without_deletions() {
        async fn mock(
            Path(endpoint): Path<String>,
            headers: HeaderMap,
            Query(q): Query<HashMap<String, String>>,
        ) -> (StatusCode, Json<Value>) {
            assert_eq!(headers["authorization"], "Bearer test");
            let response = match endpoint.as_str() {
                "profile" => json!({"historyId":"100"}),
                "messages" if q.get("pageToken").is_none() => {
                    assert_eq!(q["maxResults"], "1");
                    json!({"messages":[{"id":"a"}],"nextPageToken":"other+/="})
                }
                "messages" => {
                    assert_eq!(q["pageToken"], "other+/=");
                    json!({"messages":[{"id":"b"}]})
                }
                "history" if q["startHistoryId"] == "expired" => {
                    return (StatusCode::NOT_FOUND, Json(json!({})))
                }
                "history" => {
                    assert_eq!(q["startHistoryId"], "100");
                    json!({"historyId":"130","history":[{
                        "messages":[{"id":"a"},{"id":"b"},{"id":"gone"}],
                        "messagesAdded":[{"message":{"id":"a"}}],
                        "labelsAdded":[{"message":{"id":"a"}}],
                        "labelsRemoved":[{"message":{"id":"b"}}],
                        "messagesDeleted":[{"message":{"id":"gone"}}]
                    }]})
                }
                "messages/a" | "messages/b" => {
                    let id = endpoint.strip_prefix("messages/").unwrap();
                    assert_eq!(q["format"], "raw");
                    let raw = format!(
                        "Message-ID: <{id}@example.invalid>\r\nSubject: {id}\r\n\r\nbody\r\n"
                    );
                    json!({"raw":base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw)})
                }
                _ => panic!("Unexpected Gmail request"),
            };
            (StatusCode::OK, Json(response))
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route("/gmail/v1/users/me/{*endpoint}", get(mock));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut cfg = json!({"api_base_url":base,"access_token":"test"});
        let mut watermark = Value::Null;
        for mode in ["full", "incremental", "expired"] {
            if mode == "expired" {
                watermark["historyId"] = json!("expired");
            }
            let mut p = Page {
                mode: if mode == "full" {
                    "full".into()
                } else {
                    "incremental".into()
                },
                batch_size: 1,
                watermark,
                ..Default::default()
            };
            for id in ["a", "b"] {
                let (emails, refreshed) = read(&mut cfg, None, Some(&mut p)).await.unwrap();
                assert!(!refreshed);
                assert_eq!(p.scanned, 1);
                assert_eq!(emails.len(), 1);
                assert_eq!(emails[0].subject, id);
                if id == "a" {
                    assert!(p.next_watermark.is_none());
                    p.cursor = p.next.take().unwrap();
                }
            }
            assert!(p.next.is_none());
            watermark = p.next_watermark.unwrap();
            assert_eq!(
                watermark["historyId"],
                if mode == "incremental" { "130" } else { "100" }
            );
        }
        server.abort();
    }

    #[tokio::test]
    async fn gmail_records_retry_after_and_excludes_response_secrets() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route(
            "/gmail/v1/users/me/messages",
            get(|| async {
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    [("Retry-After", "42")],
                    "private response",
                )
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut cfg = json!({"api_base_url":base,"access_token":"test","query":"private query"});
        let mut p = Page {
            mode: "full".into(),
            batch_size: 1,
            ..Default::default()
        };
        let error = read(&mut cfg, None, Some(&mut p)).await.unwrap_err();
        assert_eq!(p.retry_secs, 42);
        assert!(!error.to_string().contains("private"));
        assert!(p.next.is_none());
        server.abort();
    }
}
