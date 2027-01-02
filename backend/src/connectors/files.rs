//! Extract originals before normalizing text. Core validates and commits the
//! resulting attachments with their owning memory, including on connector retries.
use super::*;
use mailparse::{DispositionType, MailHeaderMap, ParsedMail};

pub(super) fn enabled(config: &Value) -> bool {
    config.get("retain_attachments").and_then(Value::as_bool) == Some(true)
}

fn safe_name(raw: Option<&str>, index: usize, mime: &str) -> String {
    let mut name = raw
        .unwrap_or("")
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .replace(char::is_control, "_");
    if name.is_empty() || name == "." || name == ".." {
        let extension = match mime {
            "image/jpeg" => "jpg",
            "image/png" => "png",
            "application/pdf" => "pdf",
            "message/rfc822" => "eml",
            "audio/mpeg" => "mp3",
            "text/plain" => "txt",
            _ => "bin",
        };
        name = format!("attachment-{}.{extension}", index + 1);
    }
    name.truncate(name.floor_char_boundary(255));
    name
}

// Nested MCP content and metadata can be rendered as JSON text. Do not let
// fields containing file payloads bypass the separate attachment store.
pub(super) fn scrub(value: &mut Value) {
    match value {
        Value::Array(values) => values.iter_mut().for_each(scrub),
        Value::Object(obj) => {
            if matches!(
                obj.get("type").and_then(Value::as_str),
                Some("image" | "audio")
            ) {
                obj.remove("data");
            }
            for key in ["attachments", "content_base64", "contentBytes", "blob"] {
                obj.remove(key);
            }
            obj.values_mut().for_each(scrub);
        }
        Value::String(s) if s.starts_with("data:") && s.contains(";base64,") => {
            *value = Value::Null
        }
        _ => {}
    }
}

pub(super) fn take_files(value: &mut Value, retain: bool) -> AppResult<Vec<AttachmentInput>> {
    let attachments = value.as_object_mut().and_then(|o| o.remove("attachments"));
    scrub(value);
    match attachments {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(_) if !retain => Ok(Vec::new()),
        Some(payload) => serde_json::from_value(payload).map_err(|_| {
            AppError::BadRequest(
                "Expected attachments as an array of {name, content_base64} objects.".into(),
            )
        }),
    }
}

// Keep MIME boundaries and binary bodies as bytes. MBOX escapes a leading
// "From " in message bodies with '>'. Standalone EML does not.
pub(super) fn mail_chunks(raw: &[u8]) -> Vec<Vec<u8>> {
    let envelope = |line: &[u8]| {
        line.starts_with(b"From ") && std::str::from_utf8(line).is_ok_and(is_mbox_from_line)
    };
    let mut lines = raw
        .split_inclusive(|b| *b == b'\n')
        .skip_while(|l| l.trim_ascii().is_empty())
        .peekable();
    if !lines.peek().is_some_and(|line| envelope(line)) {
        return vec![raw.to_vec()];
    }
    let mut chunks = Vec::new();
    let mut current = Vec::new();
    for line in lines {
        if envelope(line) {
            if !current.is_empty() {
                chunks.push(std::mem::take(&mut current));
            }
        } else {
            current.extend_from_slice(if line.starts_with(b">From ") {
                &line[1..]
            } else {
                line
            });
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

#[derive(Default)]
struct MailContent {
    plain: Vec<String>,
    html: Vec<String>,
    files: Vec<AttachmentInput>,
    size: usize,
}

impl MailContent {
    fn read(&mut self, part: &ParsedMail<'_>, retain: bool) -> AppResult<()> {
        let disposition = part.get_content_disposition();
        let name = disposition
            .params
            .get("filename")
            .or_else(|| part.ctype.params.get("name"));
        let mime = part.ctype.mimetype.as_str();
        let attached = name.is_some() || disposition.disposition == DispositionType::Attachment;
        if !attached && mime.starts_with("multipart/") {
            for child in &part.subparts {
                self.read(child, retain)?;
            }
        } else if !attached && matches!(mime, "text/plain" | "text/html") {
            let text = part
                .get_body()
                .map_err(|_| AppError::BadRequest("Invalid MIME body.".into()))?;
            let (target, text) = if mime == "text/html" {
                (&mut self.html, strip_html_tags(&text))
            } else {
                (&mut self.plain, text.trim().to_owned())
            };
            if !text.is_empty() && !text.contains('\0') {
                target.push(text);
            }
        } else if retain {
            let data = part
                .get_body_raw()
                .map_err(|_| AppError::BadRequest("Invalid MIME attachment encoding.".into()))?;
            self.size += data.len();
            if self.files.len() >= 16 || self.size > crate::blobs::MAX_FILE_BYTES {
                return Err(AppError::BadRequest(
                    "Email exceeds 16 attachments or 64 MiB of files.".into(),
                ));
            }
            self.files.push(AttachmentInput {
                name: safe_name(name.map(String::as_str), self.files.len(), mime),
                content_base64: base64::engine::general_purpose::STANDARD.encode(data),
            });
        }
        Ok(())
    }
}

pub(super) fn parse_gmail(raw: &str, config: &Value) -> AppResult<ParsedEmail> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(raw))
        .map_err(|_| AppError::BadGateway("Invalid Gmail base64url payload.".into()))?;
    parse_email(&bytes, enabled(config))
}

pub(super) fn parse_email(raw: &[u8], retain: bool) -> AppResult<ParsedEmail> {
    let mail = mailparse::parse_mail(raw)
        .map_err(|_| AppError::BadRequest("Malformed MIME message.".into()))?;
    let header = |key: &str| mail.headers.get_first_value(key);
    let subject = header("Subject")
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "(No Subject)".to_owned());
    let from = parse_participants(header("From").as_deref());
    let (date_iso, date_bucket) = parse_email_date(header("Date").as_deref());
    let mut parts = MailContent::default();
    parts.read(&mail, retain)?;
    // Never use the raw body as a fallback: it may contain only attachments.
    let body_text = if parts.plain.is_empty() {
        parts.html
    } else {
        parts.plain
    }
    .join("\n\n");
    let message_id = clean_message_id(header("Message-ID").as_deref()).unwrap_or_else(|| {
        let from_addr = from.first().map(|p| p.address.as_str()).unwrap_or("");
        let fp = format!(
            "{}|{}|{}|{}",
            from_addr,
            subject,
            date_iso.as_deref().unwrap_or(""),
            body_text.chars().take(512).collect::<String>()
        );
        format!("email-sha256:{}", sha256_hex_bytes(fp.as_bytes()))
    });
    Ok(ParsedEmail {
        message_id,
        in_reply_to: clean_message_id(header("In-Reply-To").as_deref()),
        subject,
        from,
        to: parse_participants(header("To").as_deref()),
        cc: parse_participants(header("Cc").as_deref()),
        date_iso,
        date_bucket,
        body_text,
        attachments: parts.files,
    })
}

fn graph_files(items: Vec<Value>, output: &mut Vec<AttachmentInput>) -> AppResult<()> {
    for mut item in items {
        if item
            .get("@odata.type")
            .and_then(Value::as_str)
            .is_some_and(|kind| kind != "#microsoft.graph.fileAttachment")
        {
            continue; // Never dereference attached items or links to external providers.
        }
        let Some(Value::String(content_base64)) =
            item.as_object_mut().and_then(|m| m.remove("contentBytes"))
        else {
            return Err(AppError::BadGateway(
                "Microsoft Graph file attachment is missing contentBytes.".into(),
            ));
        };
        let name = safe_name(
            item["name"].as_str(),
            output.len(),
            item["contentType"].as_str().unwrap_or(""),
        );
        output.push(AttachmentInput {
            name,
            content_base64,
        });
    }
    Ok(())
}

// Fetch only the authenticated attachments collection on the configured Graph
// host. Do not follow redirects, links to external storage or a changed path.
pub(super) async fn graph_attachments(
    graph_base: &str,
    token: &str,
    msg: &mut Value,
) -> AppResult<Vec<AttachmentInput>> {
    let mut files = Vec::new();
    if let Some(Value::Array(items)) = msg.as_object_mut().and_then(|m| m.remove("attachments")) {
        graph_files(items, &mut files)?;
        return Ok(files);
    }
    // Graph's hasAttachments excludes messages with only inline images.
    if msg["hasAttachments"] != true
        && !msg["body"]["content"]
            .as_str()
            .is_some_and(|body| body.contains("cid:"))
    {
        return Ok(files);
    }
    let id = msg["id"]
        .as_str()
        .filter(|s| !matches!(*s, "" | "." | ".."))
        .ok_or_else(|| AppError::BadGateway("Microsoft Graph message missing ID.".into()))?;
    let mut url = validate_http_url(graph_base, "graph_base_url")?;
    url.path_segments_mut()
        .map_err(|_| AppError::BadRequest("Invalid Graph base URL.".into()))?
        .pop_if_empty()
        .extend(["v1.0", "me", "messages", id, "attachments"]);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(45))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| AppError::Internal("Unable to create Graph attachment client.".into()))?;
    let mut budget = 92 * 1024 * 1024usize; // 64 MiB encoded in base64 plus collection metadata
    for _ in 0..16 {
        let mut response = client
            .get(url.clone())
            .bearer_auth(token)
            .send()
            .await
            .map_err(|_| {
                AppError::BadGateway("Microsoft Graph attachment request failed.".into())
            })?;
        if !response.status().is_success() {
            return Err(AppError::BadGateway(format!(
                "Microsoft Graph attachments returned {}.",
                response.status()
            )));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| {
            AppError::BadGateway("Incomplete Microsoft Graph attachment response.".into())
        })? {
            budget = budget.checked_sub(chunk.len()).ok_or_else(|| {
                AppError::BadGateway(
                    "Microsoft Graph attachment response exceeds size limit.".into(),
                )
            })?;
            body.extend_from_slice(&chunk);
        }
        let mut page: Value = serde_json::from_slice(&body).map_err(|_| {
            AppError::BadGateway("Invalid Microsoft Graph attachment response.".into())
        })?;
        let Some(Value::Array(items)) = page.as_object_mut().and_then(|m| m.remove("value")) else {
            return Err(AppError::BadGateway(
                "Missing Microsoft Graph attachments collection.".into(),
            ));
        };
        graph_files(items, &mut files)?;
        let Some(next) = page["@odata.nextLink"].as_str() else {
            return Ok(files);
        };
        let next = url::Url::parse(next)
            .ok()
            .filter(|n| n.origin() == url.origin() && n.path() == url.path())
            .ok_or_else(|| {
                AppError::BadGateway("Unexpected Graph attachment pagination link.".into())
            })?;
        url.set_query(next.query());
    }
    Err(AppError::BadGateway(
        "Too many Graph attachment pages.".into(),
    ))
}

// Binary MCP content blocks carry base64 already. Retain those bytes only when
// opted in. In particular, never convert arbitrary blobs to lossy "text".
pub(super) fn mcp_file(part: &mut Value, fallback: &str) -> Option<AttachmentInput> {
    let part = if part["resource"].is_object() {
        &mut part["resource"]
    } else {
        part
    };
    let key = if matches!(part["type"].as_str(), Some("audio" | "image")) {
        "data"
    } else {
        "blob"
    };
    let Value::String(content_base64) = part.as_object_mut()?.remove(key)? else {
        return None;
    };
    let mime = part["mimeType"].as_str().unwrap_or("");
    let name = safe_name(
        part["name"]
            .as_str()
            .or_else(|| part["uri"].as_str())
            .or(Some(fallback)),
        0,
        mime,
    );
    Some(AttachmentInput {
        name,
        content_base64,
    })
}

pub(super) fn mcp_tool_item(
    mut result: Value,
    retain: bool,
    source: &str,
    tool: &str,
) -> AppResult<Option<Value>> {
    let mut files = Vec::new();
    let mut text = Vec::new();
    if let Some(parts) = result.get_mut("content").and_then(Value::as_array_mut) {
        for part in parts {
            if let Some(file) = mcp_file(part, "") {
                if retain {
                    files.push(file);
                }
            }
            if let Some(raw) = part["text"].as_str().filter(|s| !s.trim().is_empty()) {
                // Many tools duplicate structuredContent in a JSON text block.
                if let Ok(mut json @ (Value::Object(_) | Value::Array(_))) =
                    serde_json::from_str(raw)
                {
                    if result_has_files(&json) {
                        let extracted = take_files(&mut json, retain)?;
                        files.extend(extracted);
                        text.push(json.to_string());
                        continue;
                    }
                }
                text.push(raw.to_owned());
            }
        }
    }
    if let Some(structured) = result.get_mut("structuredContent") {
        let extracted = take_files(structured, retain)?;
        for file in extracted {
            if !files
                .iter()
                .any(|f| f.name == file.name && f.content_base64 == file.content_base64)
            {
                files.push(file);
            }
        }
        if text.is_empty() {
            text.push(serde_json::to_string_pretty(structured).unwrap_or_default());
        }
    }
    if text.is_empty() && files.is_empty() {
        return Ok(None);
    }
    let content = if text.is_empty() {
        format!("Files returned by {tool}")
    } else {
        text.join("\n")
    };
    Ok(Some(json!({
        "external_id": format!("mcp-tool:{source}:{tool}:{}", sha256_hex_bytes(content.as_bytes())),
        "source_name": source,
        "uri": format!("mcp://tool/{tool}"),
        "title": format!("Tool {tool} output"),
        "content": content,
        "mime_type": "text/plain",
        "attachments": files,
    })))
}

fn result_has_files(value: &Value) -> bool {
    match value {
        Value::Array(elements) => elements.iter().any(result_has_files),
        Value::Object(obj) => obj.iter().any(|(key, value)| {
            matches!(
                key.as_str(),
                "content_base64" | "contentBytes" | "blob" | "attachments"
            ) || result_has_files(value)
        }),
        _ => false,
    }
}

#[cfg(test)]
mod tests;
