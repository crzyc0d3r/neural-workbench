//! Resumable mailbox reads. Persist the next envelope boundary, never a message
//! body. Check the file version between requests so a new archive cannot inherit
//! the old byte position. A new job rescans and relies on Message-ID dedup.
use super::*;
use std::{io::Cursor, time::UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncSeek, AsyncSeekExt, BufReader};

fn changed() -> AppError {
    AppError::Conflict("Mail archive changed during history sync. Restart the job.".into())
}

fn io_error(_: std::io::Error) -> AppError {
    AppError::BadRequest("Could not read the configured mail archive.".into())
}

async fn stamp(file: &tokio::fs::File) -> AppResult<Value> {
    let meta = file.metadata().await.map_err(io_error)?;
    if !meta.is_file() {
        return Err(AppError::BadRequest(
            "Mail archive must be a regular file.".into(),
        ));
    }
    let modified = meta
        .modified()
        .map_err(io_error)?
        .duration_since(UNIX_EPOCH)
        .map_err(|_| changed())?
        .as_nanos()
        .to_string();
    Ok(json!({"bytes":meta.len(), "mtime":modified}))
}

fn select_email(page: &mut history::Page, parsed: &mut Vec<ParsedEmail>, email: ParsedEmail) {
    page.scanned += 1;
    let date = email
        .date_bucket
        .as_deref()
        .and_then(|d| d.parse::<NaiveDate>().ok());
    if page.matches_date(date) {
        parsed.push(email);
    }
}

async fn read_archive<R: AsyncRead + AsyncSeek + Unpin>(
    input: R,
    format: &str,
    version: Value,
    page: &mut history::Page,
    retain: bool,
    parsed: &mut Vec<ParsedEmail>,
) -> AppResult<()> {
    if let Some(old) = page.cursor.get("version") {
        if old != &version {
            return Err(changed());
        }
    }
    let mut reader = BufReader::new(input);
    if format == "json" {
        // This compatibility format is one JSON document, not a stream of envelopes.
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await.map_err(io_error)?;
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| AppError::BadRequest("Invalid email JSON.".into()))?;
        let items = match value {
            Value::Array(array) => array,
            item => vec![item],
        };
        let offset = page.cursor["json"].as_u64().unwrap_or(0) as usize;
        if offset > items.len() {
            return Err(changed());
        }
        let n = page.batch_size - page.scanned;
        if items.len() > offset + n {
            page.next = Some(json!({"archive":true,"version":version,"json":offset+n}));
        }
        for item in items.into_iter().skip(offset).take(n) {
            select_email(page, parsed, email_json_to_parsed(item, retain)?);
        }
        return Ok(());
    }
    let mut position = page.cursor["byte"].as_u64().unwrap_or(0);
    reader
        .seek(std::io::SeekFrom::Start(position))
        .await
        .map_err(io_error)?;
    let mut line = Vec::new();
    let mut current = Vec::new();
    let mut mbox = false;
    let mut first = true;
    loop {
        line.clear();
        let start = position;
        let n = reader
            .read_until(b'\n', &mut line)
            .await
            .map_err(io_error)?;
        if n == 0 {
            if !current.trim_ascii().is_empty() {
                select_email(page, parsed, files::parse_email(&current, retain)?);
            }
            break;
        }
        position += n as u64;
        if first && line.trim_ascii().is_empty() {
            continue;
        }
        let envelope = format != "eml"
            && line.starts_with(b"From ")
            && std::str::from_utf8(&line).is_ok_and(is_mbox_from_line);
        if first {
            if start != 0 && page.cursor.get("byte").is_some() && !envelope {
                return Err(changed());
            }
            first = false;
            mbox = envelope;
        }
        if mbox && envelope {
            if !current.is_empty() {
                select_email(page, parsed, files::parse_email(&current, retain)?);
                current.clear();
                if page.scanned >= page.batch_size {
                    page.next = Some(json!({"archive":true,"version":version,"byte":start}));
                    break;
                }
            }
        } else if mbox && line.starts_with(b">From ") {
            current.extend_from_slice(&line[1..]);
        } else {
            current.extend_from_slice(&line);
        }
    }
    Ok(())
}

pub(super) async fn read(cfg: &Value, page: &mut history::Page) -> AppResult<Vec<ParsedEmail>> {
    let inline = cfg
        .get("content")
        .or_else(|| cfg.get("mbox"))
        .or_else(|| cfg.get("eml"))
        .and_then(Value::as_str)
        .map(str::as_bytes);
    let path = cfg
        .get("path")
        .or_else(|| cfg.get("file_path"))
        .or_else(|| cfg.get("mbox_path"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let items = cfg
        .get("messages")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let format = cfg
        .get("format")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let retain = files::enabled(cfg);
    let mut parsed = Vec::new();
    if page.cursor.get("archive").is_none() {
        let offset = page.cursor["messages"].as_u64().unwrap_or(0) as usize;
        if offset > items.len() {
            return Err(changed());
        }
        for value in items.iter().skip(offset).take(page.batch_size) {
            select_email(
                page,
                &mut parsed,
                email_json_to_parsed(value.clone(), retain)?,
            );
        }
        if inline.is_none() && path.is_none() {
            page.available = Some(items.len());
        }
        if offset + page.scanned < items.len() {
            page.next = Some(json!({"messages":offset+page.scanned}));
            return Ok(parsed);
        }
        if page.scanned == page.batch_size {
            if inline.is_some_and(|b| !b.trim_ascii().is_empty())
                || (inline.is_none() && path.is_some())
            {
                page.next = Some(json!({"archive":true}));
            }
            return Ok(parsed);
        }
    }
    if let Some(bytes) = inline {
        // Connector configuration is pinned for the job.
        read_archive(
            Cursor::new(bytes),
            &format,
            json!({"bytes":bytes.len()}),
            page,
            retain,
            &mut parsed,
        )
        .await?;
    } else if let Some(file_path) = path {
        let mut file = tokio::fs::File::open(file_path).await.map_err(io_error)?;
        let version = stamp(&file).await?;
        read_archive(
            &mut file,
            &format,
            version.clone(),
            page,
            retain,
            &mut parsed,
        )
        .await?;
        if stamp(&file).await? != version {
            return Err(changed());
        }
    } else if items.is_empty() {
        return Err(AppError::BadRequest("No messages in mail archive.".into()));
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::history::Page;
    use super::*;

    fn msg(id: &str, date: &str, text: &str) -> String {
        format!("From sender@example.test Mon Jan 1 00:00:00 2024\nMessage-ID: <{id}>\nDate: {date}\nSubject: {id}\n\n{text}\n")
    }

    #[tokio::test]
    async fn resumes_by_byte_boundary_even_after_empty_filtered_page() {
        let first = msg("old", "2023-12-30", "outside");
        let second = msg(
            "inside",
            "Mon, 1 Jan 2024 01:00:00 +0200",
            ">From sender archive",
        );
        let third = msg("later", "2024-01-01", "outside");
        let cfg = json!({"mbox":format!("{first}{second}{third}")});
        let day = Some("2023-12-31".parse::<NaiveDate>().unwrap());
        let mut cursor = Value::Null;
        let mut ids = Vec::new();
        for index in 0..3 {
            let mut page = Page {
                batch_size: 1,
                since: day,
                until: day,
                cursor,
                ..Page::default()
            };
            let parsed = read(&cfg, &mut page).await.unwrap();
            assert_eq!(page.scanned, 1);
            if index == 0 {
                assert_eq!(page.next.as_ref().unwrap()["byte"], first.len());
            }
            for x in parsed {
                assert_eq!(x.body_text.trim(), "From sender archive");
                ids.push(x.message_id);
            }
            cursor = page.next.unwrap_or_default();
        }
        assert!(cursor.is_null());
        assert_eq!(ids, ["inside"]);
    }

    #[tokio::test]
    async fn file_replacement_invalidates_the_saved_position() {
        let temp = tempfile::NamedTempFile::new().unwrap();
        let original = msg("one", "2024-01-01", "one") + &msg("two", "2024-01-02", "two");
        std::fs::write(temp.path(), &original).unwrap();
        let cfg = json!({"path":temp.path()});
        let mut page = Page {
            batch_size: 1,
            ..Page::default()
        };
        assert_eq!(read(&cfg, &mut page).await.unwrap()[0].message_id, "one");
        let mut resume = Page {
            batch_size: 1,
            cursor: page.next.unwrap(),
            ..Page::default()
        };
        std::fs::write(temp.path(), original + &msg("new", "2024-01-03", "new")).unwrap();
        assert!(matches!(
            read(&cfg, &mut resume).await,
            Err(AppError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn eml_stays_whole_despite_body_envelopes() {
        let cfg = json!({"format":"eml","content":"Message-ID: <first>\r\nSubject: test\r\n\r\nFrom sender archive\r\n>From line\r\n"});
        let mut p = Page {
            batch_size: 1,
            ..Page::default()
        };
        let mail = read(&cfg, &mut p).await.unwrap();
        assert_eq!(mail.len(), 1);
        assert!(mail[0].body_text.contains(">From line"));
        assert!(p.next.is_none());
    }
}
