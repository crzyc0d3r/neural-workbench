//! Mail pagination is separate from the short "Sync now" preview. A page can be
//! replayed until its writes and its cursor have both been acknowledged.
use super::history::Page;
use super::*;

pub(super) fn uid_validity(select: &[u8]) -> AppResult<u32> {
    let text = String::from_utf8_lossy(select).to_ascii_uppercase();
    text.lines()
        .filter(|line| line.starts_with("* OK ") || line.starts_with("A002 OK "))
        .find_map(|line| {
            line.split_once("[UIDVALIDITY ")?
                .1
                .split_once(']')?
                .0
                .trim()
                .parse()
                .ok()
        })
        .filter(|v| *v != 0)
        .ok_or_else(|| {
            AppError::BadGateway("IMAP SELECT did not return a valid UIDVALIDITY.".into())
        })
}

pub(super) fn imap_checkpoint(
    cfg: &Value,
    scope: &str,
    page: Option<&Page>,
) -> AppResult<(u64, Option<u64>)> {
    let Some(p) = page else {
        // Adopt an existing pre-upgrade checkpoint once. Future changes in
        // mailbox, server, login or UIDVALIDITY invalidate it.
        let matches = cfg.get("last_uid_scope").is_none() || cfg["last_uid_scope"] == scope;
        return Ok((
            if matches {
                cfg["last_uid"].as_u64().unwrap_or(0)
            } else {
                0
            },
            None,
        ));
    };
    if !p.cursor.is_null() {
        if p.cursor["scope"] != scope {
            return Err(AppError::Conflict(
                "IMAP mailbox or UIDVALIDITY changed during import. Restart the mail import."
                    .into(),
            ));
        }
        if let (Some(last), Some(end)) =
            (p.cursor["last_uid"].as_u64(), p.cursor["through"].as_u64())
        {
            if last < end {
                return Ok((last, Some(end)));
            }
        }
        return Err(AppError::Conflict("Invalid IMAP page checkpoint.".into()));
    }
    let last = if p.mode == "incremental" && p.watermark["scope"] == scope {
        p.watermark["last_uid"].as_u64().unwrap_or(0)
    } else {
        0
    };
    Ok((last, None))
}

fn exclusive_end(date: NaiveDate) -> AppResult<NaiveDate> {
    date.succ_opt()
        .ok_or_else(|| AppError::BadRequest("Mail end date is out of range.".into()))
}

// IMAP SINCE and BEFORE use the provider's INTERNALDATE (not a possibly
// malformed or forged Date header). BEFORE is exclusive.
pub(super) fn imap_search(
    last: u64,
    through: Option<u64>,
    since: Option<NaiveDate>,
    until: Option<NaiveDate>,
) -> AppResult<String> {
    let mut terms = vec![];
    if last > 0 || through.is_some() {
        let end = through.map(|v| v.to_string()).unwrap_or_else(|| "*".into());
        terms.push(format!("UID {}:{end}", last.saturating_add(1)));
    }
    if let Some(date) = since {
        terms.push(format!("SINCE {}", date.format("%d-%b-%Y")));
    }
    if let Some(date) = until {
        terms.push(format!(
            "BEFORE {}",
            exclusive_end(date)?.format("%d-%b-%Y")
        ));
    }
    if terms.is_empty() {
        terms.push("ALL".to_owned());
    }
    Ok(format!("UID SEARCH {}", terms.join(" ")))
}

pub(super) fn imap_batch(
    response: &[u8],
    last: u64,
    through: Option<u64>,
    limit: usize,
    preview_newest: bool,
) -> AppResult<(Vec<u64>, usize, u64)> {
    let mut uids = Vec::new();
    let mut listed = false;
    for line in String::from_utf8_lossy(response).lines() {
        let mut fields = line.split_whitespace();
        if fields.next() != Some("*")
            || !fields
                .next()
                .is_some_and(|s| s.eq_ignore_ascii_case("SEARCH"))
        {
            continue;
        }
        listed = true;
        for field in fields {
            let uid = field
                .parse::<u32>()
                .map_err(|_| AppError::BadGateway("Invalid IMAP UID SEARCH response.".into()))?
                as u64;
            // UID n:* can include the last message even when n is beyond it.
            if uid > last && through.is_none_or(|end| uid <= end) {
                uids.push(uid);
            }
        }
    }
    if !listed {
        return Err(AppError::BadGateway(
            "Missing IMAP UID SEARCH response.".into(),
        ));
    }
    uids.sort_unstable();
    uids.dedup();
    let available = uids.len();
    let high = uids.last().copied().unwrap_or(last);
    if preview_newest && available > limit {
        uids.drain(..available - limit);
    }
    uids.truncate(limit);
    Ok((uids, available, high))
}

pub(super) fn check_literal_size(size: usize, durable: bool) -> AppResult<()> {
    // A 64 MiB file can occupy ~88 MiB after MIME encoding and folding.
    let max_mib = if durable { 96 } else { 32 };
    if size > max_mib * 1024 * 1024 {
        return Err(AppError::BadRequest(format!(
            "IMAP literal size {size} exceeds {max_mib} MiB. Mail checkpoint retained."
        )));
    }
    Ok(())
}

pub(super) fn new_conversation(id: Option<String>, skipped: bool) -> Option<String> {
    id.filter(|_| !skipped)
}

// Do not cross a hole if a server returned OK but omitted a requested body.
// A retry starts by searching again, so an expunged message no longer blocks.
pub(super) fn imap_bodies<'a>(raw: &'a [u8], requested: &[u64]) -> AppResult<Vec<&'a [u8]>> {
    let mut messages = imap_fetch_slices(raw);
    messages.sort_unstable_by_key(|(uid, _)| *uid);
    if !messages
        .iter()
        .map(|(uid, _)| *uid)
        .eq(requested.iter().copied().map(Some))
    {
        return Err(AppError::BadGateway(
            "Incomplete IMAP UID FETCH response. Mail checkpoint retained.".into(),
        ));
    }
    Ok(messages.into_iter().map(|(_, body)| body).collect())
}

fn invalid_link() -> AppError {
    AppError::BadGateway("Unexpected Microsoft Graph mail continuation link.".into())
}

// Graph can return the same collection in OData key syntax even if the
// original request used path segments. Accept only that exact folder and
// path prefix. We still issue requests against our configured path below.
fn same_graph_collection(expected: &str, candidate: &str) -> bool {
    if expected == candidate {
        return true;
    }
    let Some((base, suffix)) = expected.rsplit_once("/mailFolders/") else {
        return false;
    };
    let Some(folder) = suffix.strip_suffix("/messages") else {
        return false;
    };
    if folder.is_empty() || folder.contains('/') {
        return false;
    }
    let key = folder.replace('\'', "''");
    candidate == format!("{base}/mailFolders('{key}')/messages")
        || candidate == format!("{base}/mailFolders(%27{key}%27)/messages")
}

// Graph continuation URLs are opaque. Check them both on receipt and again
// on resume, and only ever put the query on our configured collection URL.
fn graph_link(collection: &url::Url, link: &str) -> AppResult<url::Url> {
    let parsed = url::Url::parse(link).map_err(|_| invalid_link())?;
    if parsed.origin() != collection.origin()
        || !same_graph_collection(collection.path(), parsed.path())
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
        || parsed.query().is_none_or(str::is_empty)
    {
        return Err(invalid_link());
    }
    let mut next = collection.clone();
    next.set_query(parsed.query());
    Ok(next)
}

pub(super) struct GraphPage {
    url: url::Url,
    without_count: Option<url::Url>,
    started: String,
    scope: String,
}

impl GraphPage {
    pub fn start(
        base: &str,
        folder: &str,
        account: &str,
        keep_files: bool,
        limit: usize,
        page: Option<&Page>,
    ) -> AppResult<Self> {
        let mut url = validate_http_url(base, "graph_base_url")?;
        if matches!(folder, "." | "..")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(AppError::BadRequest(
                "Invalid Graph base URL or folder.".into(),
            ));
        }
        url.path_segments_mut()
            .map_err(|_| invalid_link())?
            .pop_if_empty()
            .extend(["v1.0", "me", "mailFolders", folder, "messages"]);
        let scope = sha256_hex_bytes(json!([url.as_str(), account]).to_string().as_bytes());
        let started = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let mut filter = vec![];
        let mut order = Some("receivedDateTime desc");
        if let Some(p) = page {
            if !p.cursor.is_null() {
                if p.cursor["scope"] != scope {
                    return Err(invalid_link());
                }
                let next = graph_link(&url, p.cursor["link"].as_str().ok_or_else(invalid_link)?)?;
                let started = p.cursor["started"]
                    .as_str()
                    .ok_or_else(invalid_link)?
                    .to_owned();
                return Ok(Self {
                    url: next,
                    without_count: None,
                    started,
                    scope,
                });
            }
            order = Some("receivedDateTime asc");
            if let Some(date) = p.since {
                filter.push(format!("receivedDateTime ge {date}T00:00:00Z"));
            }
            if let Some(date) = p.until {
                filter.push(format!(
                    "receivedDateTime lt {}T00:00:00Z",
                    exclusive_end(date)?
                ));
            }
            if p.mode == "incremental" && p.watermark["scope"] == scope {
                if let Some(prev) = p.watermark["started"]
                    .as_str()
                    .and_then(|d| DateTime::parse_from_rfc3339(d).ok())
                {
                    // Anchor to the first request, not completion. An overlap
                    // catches delayed updates to mail received long ago.
                    let lower = prev.with_timezone(&Utc) - chrono::Duration::days(1);
                    filter.push(format!(
                        "lastModifiedDateTime ge {}",
                        lower.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
                    ));
                    // Avoid Graph's InefficientFilter constraint and do not
                    // sort on a mutable field while traversing skip tokens.
                    order = None;
                }
            }
        }
        let files = if keep_files { ",hasAttachments" } else { "" };
        let fields = format!("id,internetMessageId,conversationId,subject,bodyPreview,body,from,toRecipients,receivedDateTime,lastModifiedDateTime,webLink{files}");
        {
            let mut query = url.query_pairs_mut();
            query
                .append_pair("$top", &page.map_or(limit, |p| p.batch_size).to_string())
                .append_pair("$select", &fields);
            if let Some(order) = order {
                query.append_pair("$orderby", order);
            }
            if !filter.is_empty() {
                query.append_pair("$filter", &filter.join(" and "));
            }
        }
        let without_count = page.map(|_| {
            let plain = url.clone();
            url.query_pairs_mut().append_pair("$count", "true");
            plain
        });
        Ok(Self {
            url,
            without_count,
            started,
            scope,
        })
    }

    pub async fn fetch(
        &mut self,
        client: &reqwest::Client,
        token: &str,
    ) -> AppResult<reqwest::Response> {
        loop {
            let response = client
                .get(self.url.clone())
                .bearer_auth(token)
                .send()
                .await
                .map_err(|_| AppError::BadGateway("Microsoft Graph mail fetch failed.".into()))?;
            // An optional source count must not prevent an otherwise valid
            // import. Only retry the original list, never rewrite a nextLink.
            if response.status() == reqwest::StatusCode::BAD_REQUEST {
                if let Some(plain) = self.without_count.take() {
                    self.url = plain;
                    continue;
                }
            }
            return Ok(response);
        }
    }

    pub async fn response(
        &self,
        resp: reqwest::Response,
        page: Option<&mut Page>,
    ) -> AppResult<Vec<Value>> {
        if !resp.status().is_success() {
            if let Some(p) = page {
                p.retry_after(&resp);
            }
            return Err(AppError::BadGateway(format!(
                "Microsoft Graph mail fetch returned {}.",
                resp.status()
            )));
        }
        let payload: Value = resp
            .json()
            .await
            .map_err(|_| AppError::BadGateway("Invalid Microsoft Graph messages JSON.".into()))?;
        self.read(payload, page)
    }

    fn read(&self, mut payload: Value, page: Option<&mut Page>) -> AppResult<Vec<Value>> {
        let Some(Value::Array(mut rows)) = payload.as_object_mut().and_then(|v| v.remove("value"))
        else {
            return Err(AppError::BadGateway(
                "Missing Graph message collection.".into(),
            ));
        };
        let Some(p) = page else {
            rows.reverse();
            return Ok(rows);
        };
        if let Some(total) = payload["@odata.count"].as_u64() {
            p.available = Some(total as usize);
        }
        // A nextLink can pin the original $top even if only a few records
        // remain under the user's total cap. Do not rewrite the opaque query.
        let offset = p.cursor["offset"].as_u64().unwrap_or(0) as usize;
        if offset > rows.len() {
            return Err(invalid_link());
        }
        rows.drain(..offset);
        if rows.len() > p.batch_size {
            rows.truncate(p.batch_size);
            p.next = Some(
                json!({"link":self.url.as_str(),"started":self.started,"scope":self.scope,"offset":offset+p.batch_size}),
            );
        } else if !payload["@odata.nextLink"].is_null() {
            let link = graph_link(
                &self.url,
                payload["@odata.nextLink"]
                    .as_str()
                    .ok_or_else(invalid_link)?,
            )?;
            if link == self.url {
                return Err(invalid_link());
            }
            p.next = Some(json!({"link":link.as_str(),"started":self.started,"scope":self.scope}));
        } else {
            p.next_watermark = Some(json!({"started":self.started,"scope":self.scope}));
        }
        p.scanned = rows.len();
        rows.retain(|msg| {
            let date = msg["receivedDateTime"]
                .as_str()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .map(|d| d.with_timezone(&Utc).date_naive());
            p.matches_date(date)
        });
        Ok(rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imap_overflow_advances_oldest_first_without_crossing_snapshot() {
        assert!(imap_batch(b"A003 OK\r\n", 0, None, 2, false).is_err());
        assert_eq!(
            imap_batch(b"* SEARCH\r\nA003 OK\r\n", 0, None, 2, false)
                .unwrap()
                .1,
            0
        );
        let data = b"* SEARCH 120 105 101 105 109 100\r\nA003 OK\r\n";
        assert_eq!(
            imap_batch(data, 100, None, 2, false).unwrap(),
            (vec![101, 105], 4, 120)
        );
        let next = b"* SEARCH 105 109 120 121\r\nA003 OK\r\n";
        assert_eq!(
            imap_batch(next, 105, Some(120), 2, false).unwrap(),
            (vec![109, 120], 2, 120)
        );
        assert_eq!(
            imap_batch(data, 0, None, 2, true).unwrap().0,
            vec![109, 120]
        );
        let raw = b"* 1 FETCH (UID 101 BODY[] {3}\r\nabc)\r\nA004 OK\r\n";
        assert!(imap_bodies(raw, &[101, 105]).is_err());
        assert_eq!(imap_bodies(raw, &[101]).unwrap(), vec![b"abc".as_slice()]);
    }

    #[test]
    fn imap_cursors_are_separate_and_invalidated_by_uidvalidity_change() {
        assert_eq!(
            uid_validity(b"* OK [UIDVALIDITY 444] valid\r\n").unwrap(),
            444
        );
        assert!(uid_validity(b"* OK [UIDNEXT 123]").is_err());
        let cfg = json!({"last_uid":70,"last_uid_scope":"old"});
        assert_eq!(imap_checkpoint(&cfg, "old", None).unwrap(), (70, None));
        assert_eq!(imap_checkpoint(&cfg, "new", None).unwrap(), (0, None));
        let mut page = Page {
            mode: "full".into(),
            watermark: json!({"scope":"old","last_uid":34}),
            ..Default::default()
        };
        assert_eq!(
            imap_checkpoint(&cfg, "old", Some(&page)).unwrap(),
            (0, None)
        );
        page.mode = "incremental".into();
        assert_eq!(
            imap_checkpoint(&cfg, "old", Some(&page)).unwrap(),
            (34, None)
        );
        page.cursor = json!({"scope":"old","last_uid":38,"through":51});
        assert_eq!(
            imap_checkpoint(&cfg, "old", Some(&page)).unwrap(),
            (38, Some(51))
        );
        assert!(imap_checkpoint(&cfg, "new", Some(&page)).is_err());
        let day = NaiveDate::from_ymd_opt(2024, 2, 29);
        assert_eq!(
            imap_search(38, Some(51), day, day).unwrap(),
            "UID SEARCH UID 39:51 SINCE 29-Feb-2024 BEFORE 01-Mar-2024"
        );
    }

    #[test]
    fn graph_accepts_same_folder_odata_keys_but_pins_the_request_destination() {
        let url = url::Url::parse("https://graph.microsoft.com/v1.0/me/mailFolders/Inbox/messages")
            .unwrap();
        for folder in ["mailFolders('Inbox')", "mailFolders(%27Inbox%27)"] {
            let link = format!("https://graph.microsoft.com/v1.0/me/{folder}/messages?$skip=50&$skiptoken=a%2Bb%2F%3D");
            let next = graph_link(&url, &link).unwrap();
            assert_eq!(next.path(), url.path());
            assert_eq!(next.query(), Some("$skip=50&$skiptoken=a%2Bb%2F%3D"));
        }
        for path in [
            "/v1.0/me/mailFolders('Other')/messages",
            "/v1.0/users/another/mailFolders('Inbox')/messages",
            "/v1.0/me/mailFolders('Inbox')/contacts",
        ] {
            assert!(graph_link(&url, &format!("https://graph.microsoft.com{path}?x")).is_err());
        }
    }

    #[test]
    fn graph_rejects_untrusted_or_repeated_continuations() {
        let req = GraphPage::start("https://graph.example", "Inbox", "", false, 3, None).unwrap();
        let mut p = Page {
            batch_size: 3,
            ..Default::default()
        };
        for link in [
            "https://evil.example/v1.0/me/mailFolders/Inbox/messages?x",
            "https://graph.example:444/v1.0/me/mailFolders/Inbox/messages?x",
            "http://graph.example/v1.0/me/mailFolders/Inbox/messages?x",
            "https://user:secret@graph.example/v1.0/me/mailFolders/Inbox/messages?x",
            "https://graph.example/v1.0/me/mailFolders/Other/messages?x",
            "https://graph.example/v1.0/me/mailFolders/Inbox/messages?x#fragment",
            req.url.as_str(),
        ] {
            let e = req
                .read(json!({"value":[],"@odata.nextLink":link}), Some(&mut p))
                .unwrap_err();
            assert!(!e.to_string().contains("secret"));
        }
        assert!(req.read(json!({}), Some(&mut p)).is_err());
        p.cursor = json!({"scope":req.scope,"link":"https://evil.example/?cursor","started":"2026-01-02T00:00:00Z"});
        assert!(
            GraphPage::start("https://graph.example", "Inbox", "", false, 3, Some(&p)).is_err()
        );
    }

    #[tokio::test]
    async fn graph_follows_opaque_token_and_incurs_no_date_or_batch_overflow() {
        use axum::{routing::get, Router};
        use std::collections::HashMap;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let path = "/v1.0/me/mailFolders/Inbox/messages";
        let next = format!("{base}{path}?$skiptoken=a%2Bb%2F%3D");
        let app=Router::new().route(path,get(move |headers:HeaderMap,Query(q):Query<HashMap<String,String>>| async move{
            assert_eq!(&headers["authorization"],"Bearer test");
            if let Some(token)=q.get("$skiptoken") {
                assert_eq!(token,"a+b/=");
                return Json(json!({"value":[
                    {"id":"b","receivedDateTime":"2024-02-29T23:59:59.999Z"},
                    {"id":"c","receivedDateTime":"2024-03-01T00:00:00Z"}
                ]}));
            }
            assert_eq!(q["$top"],"2");
            assert_eq!(q["$filter"],"receivedDateTime ge 2024-02-29T00:00:00Z and receivedDateTime lt 2024-03-01T00:00:00Z");
            Json(json!({"value":[{"id":"a","receivedDateTime":"2024-02-29T00:00:00Z"}],"@odata.nextLink":next,"@odata.count":3}))
        }));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let day = NaiveDate::from_ymd_opt(2024, 2, 29);
        let mut p = Page {
            mode: "full".into(),
            batch_size: 2,
            since: day,
            until: day,
            ..Default::default()
        };
        let client = reqwest::Client::new();
        for expected in [Some("a"), Some("b"), None] {
            let mut req = GraphPage::start(&base, "Inbox", "", false, 50, Some(&p)).unwrap();
            let resp = req.fetch(&client, "test").await.unwrap();
            let rows = req.response(resp, Some(&mut p)).await.unwrap();
            assert_eq!(p.available, Some(3));
            assert_eq!(p.scanned, 1);
            assert_eq!(rows.first().and_then(|v| v["id"].as_str()), expected);
            if expected.is_some() {
                assert!(p.next_watermark.is_none());
                p.cursor = p.next.take().unwrap();
                p.batch_size = 1;
            }
        }
        assert!(p.next.is_none());
        assert!(p.next_watermark.is_some());
        server.abort();
    }

    #[test]
    fn graph_incremental_overlaps_modifications_and_resets_on_folder_change() {
        let first =
            GraphPage::start("https://graph.example", "Inbox", "", false, 50, None).unwrap();
        let p = Page {
            mode: "incremental".into(),
            batch_size: 20,
            watermark: json!({"scope":first.scope,"started":"2026-01-02T03:04:05Z"}),
            ..Default::default()
        };
        let request =
            GraphPage::start("https://graph.example", "Inbox", "", false, 50, Some(&p)).unwrap();
        assert!(request
            .url
            .query_pairs()
            .any(|(key, value)| key == "$filter"
                && value == "lastModifiedDateTime ge 2026-01-01T03:04:05Z"));
        let other =
            GraphPage::start("https://graph.example", "Archive", "", false, 50, Some(&p)).unwrap();
        assert!(!other.url.query_pairs().any(|(key, _)| key == "$filter"));
    }
    #[test]
    fn imap_limits_allow_encoded_64_mib_files_only_in_history() {
        let mib = 1024 * 1024;
        assert!(check_literal_size(88 * mib, true).is_ok());
        assert!(check_literal_size(32 * mib + 1, false).is_err());
        assert!(check_literal_size(96 * mib + 1, true).is_err());
    }

    #[tokio::test]
    async fn imap_transport_keeps_binary_data_and_following_lines_across_split_reads() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 256];
            let n = socket.read(&mut request).await.unwrap();
            assert!(n > 0);
            socket
                .write_all(b"* 1 FETCH (BODY[] {5}\r\na\0")
                .await
                .unwrap();
            tokio::task::yield_now().await;
            socket
                .write_all(
                    b"\r\nb UID 21)\r\n* 2 FETCH (UID 22 BODY[] {3}\r\nabc)\r\nA004 OK done\r\n",
                )
                .await
                .unwrap();
        });
        let mut stream = ImapTransport::Plain(TcpStream::connect(addr).await.unwrap());
        let response = send_imap_cmd(
            &mut stream,
            &mut Vec::new(),
            "A004",
            "UID FETCH 21,22 (UID BODY.PEEK[])",
        )
        .await
        .unwrap();
        assert!(response.status_ok);
        assert!(response.literals.is_empty());
        let messages = imap_bodies(&response.raw_bytes, &[21, 22]).unwrap();
        assert_eq!(messages, vec![b"a\0\r\nb".as_slice(), b"abc".as_slice()]);
        server.await.unwrap();
    }

    #[test]
    fn skipped_message_never_claims_a_conversation_thread() {
        assert_eq!(new_conversation(Some("other".into()), true), None);
        assert_eq!(
            new_conversation(Some("ours".into()), false).as_deref(),
            Some("ours")
        );
    }

    #[tokio::test]
    async fn graph_retries_optional_count_but_never_changes_continuation_parameters() {
        use axum::{routing::get, Router};
        use std::collections::HashMap;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let path = "/v1.0/me/mailFolders/Inbox/messages";
        let app = Router::new().route(
            path,
            get(|Query(q): Query<HashMap<String, String>>| async move {
                if q.contains_key("$count") {
                    StatusCode::BAD_REQUEST
                } else {
                    StatusCode::OK
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut p = Page {
            batch_size: 2,
            ..Default::default()
        };
        let mut req = GraphPage::start(&base, "Inbox", "", false, 50, Some(&p)).unwrap();
        let client = reqwest::Client::new();
        assert!(req
            .fetch(&client, "test")
            .await
            .unwrap()
            .status()
            .is_success());
        p.cursor = json!({"scope":req.scope,"started":req.started,"link":format!("{base}{path}?$count=true&$skiptoken=old")});
        let mut next = GraphPage::start(&base, "Inbox", "", false, 50, Some(&p)).unwrap();
        assert_eq!(
            next.fetch(&client, "test").await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
        server.abort();
    }
}
