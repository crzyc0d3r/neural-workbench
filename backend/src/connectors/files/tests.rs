use super::*;
use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};

const MIME: &str = concat!(
    "Subject: Inspection report\r\n",
    "Message-ID: <inspection@example.invalid>\r\n",
    "From: Person <person@example.invalid>\r\n",
    "MIME-Version: 1.0\r\n",
    "Content-Type: multipart/mixed; boundary=outside\r\n\r\n",
    "--outside\r\n",
    "Content-Type: multipart/related; boundary=inside\r\n\r\n",
    "--inside\r\n",
    "Content-Type: text/plain; charset=utf-8\r\n\r\n",
    "Review the attached notes.\r\n",
    "--inside\r\n",
    "Content-Type: image/png; name=\"photo.png\"\r\n",
    "Content-Disposition: inline\r\n",
    "Content-Transfer-Encoding: base64\r\n\r\n",
    "/wAB\r\nAgM=\r\n",
    "--inside--\r\n",
    "--outside\r\n",
    "Content-Type: text/plain\r\n",
    "Content-Disposition: attachment; filename=\"../../report.txt\"\r\n",
    "Content-Transfer-Encoding: quoted-printable\r\n\r\n",
    "attachment=20contents=00\r\n",
    "--outside--\r\n",
);

#[test]
fn gmail_preserves_originals_only_when_enabled_and_excludes_attached_text() {
    for engine in [URL_SAFE_NO_PAD, URL_SAFE] {
        let encoded = engine.encode(MIME);
        for retain in [false, true] {
            let email = parse_gmail(&encoded, &json!({"retain_attachments":retain})).unwrap();
            assert_eq!(email.body_text, "Review the attached notes.");
            let mut input = parsed_email_to_store_input(email, "mail", None, None, None);
            let attachments = std::mem::take(&mut input.attachments);
            let searchable = serde_json::to_string(&input).unwrap();
            assert!(!searchable.contains("attachment contents"));
            assert!(!searchable.contains("/wAB"));
            if retain {
                let prepared = crate::attachments::prepare(&attachments).unwrap();
                assert_eq!(prepared.len(), 2);
                assert_eq!(prepared[0].0, "photo.png");
                assert_eq!(
                    prepared[0].1.binary.as_deref(),
                    Some([255, 0, 1, 2, 3].as_slice())
                );
                assert_eq!(prepared[1].0, "report.txt");
                assert_eq!(
                    prepared[1].1.binary.as_deref(),
                    Some(b"attachment contents\0".as_slice())
                );
            } else {
                assert!(attachments.is_empty());
            }
        }
    }
    assert!(!enabled(&json!({})));
    assert!(parse_gmail("not valid", &json!({})).is_err());
}

#[test]
fn raw_mbox_and_imap_bytes_retain_binary_without_fallback_to_message_text() {
    let raw = b"Subject: Binary\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"file.dat\"\r\nContent-Transfer-Encoding: binary\r\n\r\n\xff\0\r\nbytes\r\n--b--\r\n";
    let mbox = [
        b"From person@example.invalid Mon Jan 4 08:00:00 2027\n".as_slice(),
        raw,
    ]
    .concat();
    let messages = parse_mail_payload(vec![], Some(&mbox), "mbox", true).unwrap();
    let response = [
        format!("* 1 FETCH (UID 7 RFC822 {{{}}}\r\n", raw.len()).as_bytes(),
        raw,
        b")\r\n",
    ]
    .concat();
    let imap = parse_imap_fetch_literals(&response);
    let literal = parse_email(&imap[0].1, true).unwrap();
    for email in [&messages[0], &literal] {
        assert!(email.body_text.is_empty());
        let files = crate::attachments::prepare(&email.attachments).unwrap();
        assert_eq!(
            files[0].1.binary.as_deref(),
            Some(b"\xff\0\r\nbytes".as_slice())
        );
    }
    assert!(parse_email(raw, false).unwrap().body_text.is_empty());
}

#[test]
fn submitted_records_keep_files_out_of_content_and_metadata() {
    let file = json!({"name":"test.bin","content_base64":"/wAB"});
    let mut json = json!({
        "content":{"message":"hello","blob":"/wAB"},
        "metadata":{"nested":{"attachments":[file]},"keep":"yes"},
        "attachments":[file],
    });
    let files = take_files(&mut json, true).unwrap();
    let item = normalize_mcp_item(&json, "test").unwrap();
    assert_eq!(files[0].content_base64, "/wAB");
    assert!(!item.content.contains("/wAB"));
    assert!(!item.metadata.to_string().contains("/wAB"));
    assert_eq!(item.metadata["keep"], "yes");
    assert!(take_files(&mut json!({"attachments":[{"name":"missing"}]}), true).is_err());
    let email = email_json_to_parsed(json!({"raw_eml":MIME,"attachments":[file]}), true).unwrap();
    assert_eq!(email.attachments.len(), 3);
    let mut plaud = json!({"recording_id":"one","transcript":"hello","attachments":[file]});
    assert_eq!(take_files(&mut plaud, true).unwrap().len(), 1);
    let recording = normalize_plaud_recording(&plaud).unwrap();
    assert!(!recording.raw_metadata.to_string().contains("/wAB"));
}

#[test]
fn live_tool_binary_and_structured_attachments_follow_opt_in() {
    let structured =
        json!({"title":"report","attachments":[{"name":"test.bin","content_base64":"/wAB"}]});
    for retain in [true, false] {
        let result = json!({
            "content":[
                {"type":"text","text":structured.to_string()},
                {"type":"image","mimeType":"image/png","data":"AgME"}
            ],
            "structuredContent":structured
        });
        let mut record = mcp_tool_item(result, retain, "source", "export")
            .unwrap()
            .unwrap();
        let files = take_files(&mut record, true).unwrap();
        assert_eq!(files.len(), if retain { 2 } else { 0 });
        assert!(!record.to_string().contains("/wAB"));
        assert!(!record.to_string().contains("AgME"));
        assert!(record["content"].as_str().unwrap().contains("report"));
    }
}

#[tokio::test]
async fn graph_fetches_file_attachments_only_and_rejects_cross_host_pagination() {
    use axum::{routing::get, Router};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new().route("/graph/v1.0/me/messages/{id}/attachments", get(
        |Path(id): Path<String>, headers: HeaderMap| async move {
            assert_eq!(headers["authorization"],"Bearer test-token");
            if id=="second" {
                return Json(json!({"value":[],"@odata.nextLink":"https://outside.invalid/attachments"}));
            }
            assert_eq!(id, "first+id=");
            Json(json!({"value":[
                {"@odata.type":"#microsoft.graph.fileAttachment","name":"folder/test.dat","contentBytes":"/wAB"},
                {"@odata.type":"#microsoft.graph.referenceAttachment","sourceUrl":"https://outside.invalid/"},
                {"@odata.type":"#microsoft.graph.itemAttachment","name":"contact"}
            ]}))
        }
    ));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut message = json!({"id":"first+id=","hasAttachments":true});
    let endpoint = format!("{base}/graph");
    let files = graph_attachments(&endpoint, "test-token", &mut message)
        .await
        .unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].name, "test.dat");
    assert_eq!(files[0].content_base64, "/wAB");
    let mut message = json!({"id":"second","body":{"content":"<img src=\"cid:logo\">"}});
    let err = graph_attachments(&endpoint, "test-token", &mut message)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("pagination"));
    server.abort();
}

#[tokio::test]
async fn mcp_sync_extracts_native_resources_and_tool_content_before_normalization() {
    use axum::{routing::post, Router};

    async fn mock(Json(req): Json<Value>) -> Json<Value> {
        let result = match req["method"].as_str().unwrap() {
            "initialize" => {
                json!({"protocolVersion":"2025-03-26","capabilities":{"resources":{}, "tools":{}}})
            }
            "notifications/initialized" => json!({}),
            "resources/list" => {
                json!({"resources":[{"name":"file.dat","uri":"test://files/file.dat"}]})
            }
            "resources/read" => json!({"contents":[
                {"uri":"test://files/file.dat","mimeType":"application/octet-stream","blob":"/wAB"}
            ]}),
            "tools/call" => json!({"content":[
                {"type":"audio","mimeType":"audio/mpeg","data":"AQID"},
                {"type":"image","mimeType":"image/png","data":"BAUG"},
                {"type":"resource","resource":{"uri":"test://files/plan.pdf","mimeType":"application/pdf","blob":"BwgJ"}}
            ]}),
            _ => panic!("Unexpected mock call"),
        };
        Json(json!({"jsonrpc":"2.0","id":req["id"],"result":result}))
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/mcp", listener.local_addr().unwrap());
    let app = Router::new().route("/mcp", post(mock));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    for retain in [true, false] {
        let mut items =
            fetch_mcp_items_live(&endpoint, None, "test", Some("files"), None, 10, retain)
                .await
                .unwrap();
        if !retain {
            assert!(items.is_empty());
            continue;
        }
        assert_eq!(items.len(), 2);
        let mut saved = Vec::new();
        for item in &mut items {
            for file in take_files(item, true).unwrap() {
                saved.push((file.name, file.content_base64));
            }
            let normalized = normalize_mcp_item(item, "test").unwrap();
            for (_, bytes) in &saved {
                assert!(!normalized.content.contains(bytes));
                assert!(!normalized.metadata.to_string().contains(bytes));
            }
        }
        assert_eq!(
            saved,
            vec![
                ("attachment-1.mp3".to_owned(), "AQID".to_owned()),
                ("attachment-1.png".to_owned(), "BAUG".to_owned()),
                ("plan.pdf".to_owned(), "BwgJ".to_owned()),
                ("file.dat".to_owned(), "/wAB".to_owned()),
            ]
        );
    }
    server.abort();
}
